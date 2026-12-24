mod android_update;
mod live;
mod models;
mod p2p;
mod peer_files;
#[cfg(desktop)]
mod shell;
mod wallpaper;

use std::sync::Arc;

use tauri::{Manager, State};
use tokio::sync::RwLock;

use models::{
    AppSnapshot, PairRequest, PairResponse, PairedPeerRecord, WallpaperItem, WallpaperProgress,
    WallpaperRegistry, current_platform, now_ms,
};
use p2p::{
    AppRuntime, DEFAULT_PORT, RuntimeInner, generate_totp, load_persisted, spawn_p2p_services,
};

#[tauri::command]
async fn get_app_snapshot(rt: State<'_, AppRuntime>) -> Result<AppSnapshot, String> {
    Ok(rt.snapshot().await)
}

#[tauri::command]
async fn fetch_registry(
    app: tauri::AppHandle,
    rt: State<'_, AppRuntime>,
    url: String,
) -> Result<WallpaperRegistry, String> {
    let cleaned = wallpaper::strip_quotes(&url);
    if let Some(local_path) = wallpaper::resolve_local_file_path(cleaned) {
        let bytes = wallpaper::read_local_file_limited(&local_path, 5 * 1024 * 1024).await?;
        let mut registry = serde_json::from_slice::<WallpaperRegistry>(&bytes)
            .map_err(|e| format!("Invalid registry JSON schema: {e}"))?;
        let scope = app.asset_protocol_scope();
        if let Some(parent) = local_path.parent() {
            let _ = scope.allow_directory(parent, true);
        }
        let allow_item_path = |raw: &str| {
            if let Some(p) = wallpaper::resolve_local_file_path(raw) {
                let _ = scope.allow_file(p);
            }
        };
        for item in &mut registry.items {
            item.url = wallpaper::resolve_registry_item_url(&local_path, &item.url);
            allow_item_path(&item.url);
            if let Some(variants) = &mut item.variants {
                if let Some(l) = &mut variants.landscape {
                    *l = wallpaper::resolve_registry_item_url(&local_path, l);
                    allow_item_path(l);
                }
                if let Some(p) = &mut variants.portrait {
                    *p = wallpaper::resolve_registry_item_url(&local_path, p);
                    allow_item_path(p);
                }
            }
            for video in [&mut item.video, &mut item.portrait_video]
                .into_iter()
                .flatten()
            {
                *video = wallpaper::resolve_registry_item_url(&local_path, video);
                allow_item_path(video);
            }
        }
        return Ok(registry);
    }

    let trimmed = wallpaper::validate_remote_url(cleaned)?;
    let resp = rt
        .http_client
        .get(trimmed)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Failed to fetch registry: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Registry endpoint returned error: {e}"))?;
    let bytes = wallpaper::read_body_limited(resp, 5 * 1024 * 1024).await?;
    let registry = serde_json::from_slice::<WallpaperRegistry>(&bytes)
        .map_err(|e| format!("Invalid registry JSON schema: {e}"))?;

    Ok(registry)
}

#[tauri::command]
async fn apply_wallpaper(
    rt: State<'_, AppRuntime>,
    item: WallpaperItem,
    target: String,
    sync_to_peers: bool,
) -> Result<String, String> {
    let resolved_url = item
        .resolve_url_for_platform(current_platform())
        .to_string();
    let is_bundled_asset = resolved_url.trim().starts_with("/store/");
    let is_local_item = wallpaper::resolve_local_file_path(&resolved_url).is_some();
    if !is_local_item && !is_bundled_asset {
        wallpaper::validate_remote_url(&resolved_url)?;
    }

    let title = item.title.clone();
    let item_id = item.id.clone();

    // Download and verify locally BEFORE mutating active state or broadcasting to peers.
    let prepared = wallpaper::download_and_prepare(
        &rt.http_client,
        &resolved_url,
        &item.id,
        item.sha256.as_deref(),
        &rt.cache_dir,
        rt.app_handle.as_ref(),
        &title,
    )
    .await?;

    // A video that cannot be played fails the apply before anything has changed.
    if live::SUPPORTED
        && let Some(source) = item.video_for_platform(current_platform())
    {
        rt.emit(
            "wallpaper-progress",
            WallpaperProgress {
                id: Some(item_id.clone()),
                title: title.clone(),
                stage: "Preparing video...".to_string(),
                progress: 70,
            },
        );
        live::prepare(
            &rt.http_client,
            rt.app_handle.as_ref(),
            &rt.cache_dir,
            &item.id,
            source,
            None,
        )
        .await?;
    }

    let active = rt.pick(item, target.clone(), sync_to_peers).await;

    if sync_to_peers {
        let rt_broadcast = rt.inner().clone();
        let active_broadcast = active.clone();
        tauri::async_runtime::spawn(async move {
            rt_broadcast.broadcast_wallpaper(active_broadcast).await;
        });
    }

    let rt_persist = rt.inner().clone();
    tauri::async_runtime::spawn(async move {
        rt_persist.persist().await;
        rt_persist.emit_snapshot().await;
    });

    if let Some(target_ms) = active.apply_at_ms {
        let remaining = (target_ms - now_ms()).min(3000);
        if remaining > 0 {
            rt.emit(
                "wallpaper-progress",
                WallpaperProgress {
                    id: Some(item_id.clone()),
                    title: title.clone(),
                    stage: "Ready · syncing moment...".to_string(),
                    progress: 82,
                },
            );
            tokio::time::sleep(std::time::Duration::from_millis(remaining as u64)).await;
        }
    }

    rt.emit(
        "wallpaper-progress",
        WallpaperProgress {
            id: Some(item_id.clone()),
            title: title.clone(),
            stage: "Applying wallpaper...".to_string(),
            progress: 88,
        },
    );
    let status_msg = rt.show(&active, prepared, &target).await?;
    rt.emit(
        "wallpaper-progress",
        WallpaperProgress {
            id: Some(item_id),
            title,
            stage: if active.apply_at_ms.is_some() {
                "Applied & synced".to_string()
            } else if sync_to_peers {
                "Wallpaper updated · no paired devices".to_string()
            } else {
                "Wallpaper updated".to_string()
            },
            progress: 100,
        },
    );

    Ok(status_msg)
}

#[tauri::command]
async fn pair_device(
    rt: State<'_, AppRuntime>,
    host: String,
    port: u16,
    pin: String,
) -> Result<AppSnapshot, String> {
    let (device_id, device_name, my_port) = {
        let g = rt.inner.read().await;
        (
            g.settings.device_id.clone(),
            g.settings.device_name.clone(),
            rt.port,
        )
    };

    let req = PairRequest {
        pin: pin.trim().to_string(),
        device_id,
        name: device_name,
        platform: current_platform().to_string(),
        port: my_port,
    };

    let host_trimmed = host.trim();
    if host_trimmed.is_empty() || port == 0 {
        return Err("Enter a valid peer host and port.".to_string());
    }

    let url = p2p::format_peer_url(host_trimmed, port, "/pair");
    let raw_resp = rt
        .http_client
        .post(&url)
        .timeout(std::time::Duration::from_secs(6))
        .json(&req)
        .send()
        .await
        .map_err(|e| format!("Could not reach peer at {host}:{port}: {e}"))?;
    let status = raw_resp.status();
    let resp = raw_resp
        .json::<PairResponse>()
        .await
        .map_err(|e| format!("Invalid pairing response ({status}): {e}"))?;

    if !resp.ok {
        return Err(resp.message);
    }

    let token = resp
        .token
        .ok_or_else(|| "Peer accepted pairing without returning a token.".to_string())?;

    {
        let mut guard = rt.inner.write().await;
        guard.paired_peers.retain(|p| p.device_id != resp.device_id);
        guard.paired_peers.push(PairedPeerRecord {
            device_id: resp.device_id,
            name: resp.name,
            platform: resp.platform,
            host: host.trim().to_string(),
            port,
            token,
            paired_at_ms: now_ms(),
        });
    }
    rt.persist().await;
    rt.reconcile_with_peers().await;

    Ok(rt.snapshot().await)
}

#[tauri::command]
async fn unpair_device(
    rt: State<'_, AppRuntime>,
    device_id: String,
) -> Result<AppSnapshot, String> {
    {
        let mut guard = rt.inner.write().await;
        guard.paired_peers.retain(|p| p.device_id != device_id);
    }
    rt.persist().await;
    rt.emit_snapshot().await;
    Ok(rt.snapshot().await)
}

#[tauri::command]
async fn update_settings(
    rt: State<'_, AppRuntime>,
    device_name: String,
    registry_urls: Vec<String>,
    auto_apply: bool,
    default_remote_target: String,
) -> Result<AppSnapshot, String> {
    let mut seen_urls = std::collections::HashSet::new();
    let cleaned_urls: Vec<String> = registry_urls
        .into_iter()
        .map(|u| wallpaper::strip_quotes(&u).to_string())
        .filter(|u| !u.is_empty() && seen_urls.insert(u.clone()))
        .collect();

    for url in &cleaned_urls {
        wallpaper::validate_registry_source(url)?;
    }

    let safe_target = match default_remote_target.as_str() {
        "all" | "primary" | "home" | "lock" | "both" => default_remote_target,
        _ => "both".to_string(),
    };

    let renamed_to = {
        let mut guard = rt.inner.write().await;
        let trimmed_name = device_name.trim();
        let renamed = if !trimmed_name.is_empty() && trimmed_name != guard.settings.device_name {
            guard.settings.device_name = trimmed_name.to_string();
            Some(trimmed_name.to_string())
        } else {
            None
        };
        guard.settings.registry_urls = cleaned_urls;
        guard.settings.auto_apply = auto_apply;
        guard.settings.default_remote_target = safe_target;
        renamed
    };
    if let Some(new_name) = renamed_to {
        let _ = rt.mdns_name_tx.send(new_name);
    }
    rt.persist().await;
    rt.emit_snapshot().await;
    Ok(rt.snapshot().await)
}

#[tauri::command]
async fn regenerate_pairing_pin(rt: State<'_, AppRuntime>) -> Result<AppSnapshot, String> {
    {
        let mut guard = rt.inner.write().await;
        guard.totp = generate_totp();
    }
    rt.emit_snapshot().await;
    Ok(rt.snapshot().await)
}

#[tauri::command]
async fn sync_now(rt: State<'_, AppRuntime>) -> Result<AppSnapshot, String> {
    rt.reconcile_with_peers().await;
    Ok(rt.snapshot().await)
}

#[cfg(desktop)]
fn is_video_playing() -> bool {
    #[cfg(target_os = "windows")]
    return live::is_active();
    #[cfg(not(target_os = "windows"))]
    false
}

fn build_http_client() -> reqwest::Client {
    let builder = reqwest::Client::builder()
        .user_agent("MFrame")
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30));

    // On Android, reqwest's default `rustls-platform-verifier` panics unless its
    // companion Kotlin/AAR helper is initialized. Use Mozilla root certs via webpki-roots.
    #[cfg(target_os = "android")]
    let builder = {
        let mut root_store = rustls::RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let tls_config = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("rustls default protocol versions")
        .with_root_certificates(root_store)
        .with_no_client_auth();
        builder.use_preconfigured_tls(tls_config)
    };

    builder.build().unwrap_or_else(|err| {
        log::error!("Failed to build HTTP client with custom config: {err}");
        reqwest::Client::new()
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg_attr(mobile, allow(unused_mut))]
    let mut builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    // One copy only: the app can be running in the tray. This plugin must come first.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
                shell::show_main(app)
            }))
            .on_window_event(|window, event| {
                // A video wallpaper needs the app running, so closing only hides it.
                if let tauri::WindowEvent::CloseRequested { api, .. } = event
                    && window.label() == "main"
                    && live::SUPPORTED
                    && is_video_playing()
                {
                    api.prevent_close();
                    let _ = window.hide();
                }
            });
    }

    builder
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("mframe"));
            let cache_dir = app
                .path()
                .app_cache_dir()
                .unwrap_or_else(|_| app_data_dir.join("cache"))
                .join("wallpapers");
            let state_file = app_data_dir.join("state.json");
            #[cfg_attr(not(target_os = "android"), allow(unused_mut))]
            let mut persisted = load_persisted(&state_file);

            // Phones set up before they could play videos get the live collection once.
            // Removing it afterwards sticks.
            #[cfg(target_os = "android")]
            let live_added = app_data_dir.join("live-collection-added");
            #[cfg(target_os = "android")]
            if !live_added.exists() {
                let urls = &mut persisted.settings.registry_urls;
                if !urls.iter().any(|url| url == p2p::LIVE_REGISTRY_URL) {
                    urls.push(p2p::LIVE_REGISTRY_URL.to_string());
                }
            }

            let http_client = build_http_client();

            let initial_name = persisted.settings.device_name.clone();
            let (mdns_name_tx, _) = tokio::sync::watch::channel(initial_name);

            let inner = Arc::new(RwLock::new(RuntimeInner {
                settings: persisted.settings,
                paired_peers: persisted.paired_peers,
                discovered: std::collections::HashMap::new(),
                active_wallpaper: persisted.active_wallpaper,
                totp: generate_totp(),
            }));
            let files = peer_files::PeerFiles {
                inner: inner.clone(),
                client: http_client.clone(),
                cache_dir: cache_dir.clone(),
                busy: Default::default(),
            };
            let runtime = AppRuntime {
                inner,
                files,
                failed_sync: Default::default(),
                #[cfg(test)]
                shown: Default::default(),
                http_client,
                state_file,
                cache_dir,
                app_handle: Some(app.handle().clone()),
                port: DEFAULT_PORT,
                pair_limiter: Arc::new(tokio::sync::Mutex::new(p2p::PairRateLimiter::default())),
                mdns_name_tx,
                sync_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                peer_fetch_lock: Arc::new(tokio::sync::Mutex::new(())),
            };

            spawn_p2p_services(runtime.clone());
            #[cfg(target_os = "android")]
            {
                let runtime = runtime.clone();
                tauri::async_runtime::spawn(async move {
                    if !live_added.exists() {
                        runtime.persist().await;
                        let _ = tokio::fs::write(&live_added, "").await;
                    }
                });
            }
            app.manage(runtime);

            #[cfg(desktop)]
            {
                shell::create_tray(app.handle())?;
                if std::env::args().any(|a| a == shell::HIDDEN_ARG)
                    && let Some(window) = app.get_webview_window("main")
                {
                    let _ = window.hide();
                }
            }
            #[cfg(target_os = "windows")]
            {
                // Off the main thread: creating a window there would deadlock.
                let handle = app.handle().clone();
                std::thread::spawn(move || live::restore(&handle));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_app_snapshot,
            fetch_registry,
            apply_wallpaper,
            pair_device,
            unpair_device,
            update_settings,
            regenerate_pairing_pin,
            sync_now,
            android_update::check_android_update,
            android_update::install_android_update,
            #[cfg(desktop)]
            shell::get_startup,
            #[cfg(desktop)]
            shell::set_startup,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
