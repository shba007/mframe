mod models;
mod p2p;
mod wallpaper;

use std::sync::Arc;

use tauri::{Manager, State};
use tokio::sync::RwLock;

use models::{
    current_platform, now_ms, ActiveWallpaperState, AppSnapshot, PairRequest, PairResponse,
    PairedPeerRecord, WallpaperItem, WallpaperProgress, WallpaperRegistry,
};
use tauri::Emitter;
use p2p::{
    generate_totp, load_persisted, spawn_p2p_services, AppRuntime, RuntimeInner, DEFAULT_PORT,
};

#[tauri::command]
async fn get_app_snapshot(rt: State<'_, AppRuntime>) -> Result<AppSnapshot, String> {
    Ok(rt.snapshot().await)
}

#[tauri::command]
async fn fetch_registry(rt: State<'_, AppRuntime>, url: String) -> Result<WallpaperRegistry, String> {
    let cleaned = wallpaper::strip_quotes(&url);
    if let Some(local_path) = wallpaper::resolve_local_file_path(cleaned) {
        let bytes = wallpaper::read_local_file_limited(&local_path, 5 * 1024 * 1024).await?;
        let mut registry = serde_json::from_slice::<WallpaperRegistry>(&bytes)
            .map_err(|e| format!("Invalid registry JSON schema: {e}"))?;
        let scope = rt.app_handle.asset_protocol_scope();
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
    let effective_sync = sync_to_peers && !is_local_item;

    let title = item.title.clone();
    let item_id = item.id.clone();

    // Download and verify locally BEFORE mutating active state or broadcasting to peers.
    let prepared = wallpaper::download_and_prepare(
        &rt.http_client,
        &resolved_url,
        &item.id,
        item.sha256.as_deref(),
        &rt.cache_dir,
        Some(&rt.app_handle),
        &title,
    )
    .await?;

    let (device_id, device_name, has_peers) = {
        let g = rt.inner.read().await;
        (
            g.settings.device_id.clone(),
            g.settings.device_name.clone(),
            !g.paired_peers.is_empty(),
        )
    };

    let now = now_ms();
    // When syncing to paired peers, coordinate a shared moment so all screens flip together.
    let apply_at_ms = if effective_sync && has_peers {
        Some(now + 1800)
    } else {
        None
    };

    let active = ActiveWallpaperState {
        item: item.clone(),
        timestamp: now,
        apply_at_ms,
        source_device_id: device_id,
        source_device_name: device_name,
        target: target.clone(),
    };

    rt.sync_gen
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    {
        let mut guard = rt.inner.write().await;
        guard.active_wallpaper = Some(active.clone());
    }

    if effective_sync {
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

    if let Some(target_ms) = apply_at_ms {
        let remaining = (target_ms - now_ms()).min(3000);
        if remaining > 0 {
            let _ = rt.app_handle.emit(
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

    let _ = rt.app_handle.emit(
        "wallpaper-progress",
        WallpaperProgress {
            id: Some(item_id.clone()),
            title: title.clone(),
            stage: "Applying wallpaper...".to_string(),
            progress: 88,
        },
    );
    let target_clone = target.clone();
    let status_msg =
        tokio::task::spawn_blocking(move || wallpaper::apply_native_wallpaper(&prepared, &target_clone))
            .await
            .map_err(|e| format!("Wallpaper worker panicked: {e}"))??;
    let _ = rt.app_handle.emit(
        "wallpaper-progress",
        WallpaperProgress {
            id: Some(item_id),
            title,
            stage: if effective_sync {
                "Applied & synced".to_string()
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
async fn unpair_device(rt: State<'_, AppRuntime>, device_id: String) -> Result<AppSnapshot, String> {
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
        let tls_config = rustls::ClientConfig::builder_with_provider(
            std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
        )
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
            let persisted = load_persisted(&state_file);

            let http_client = build_http_client();

            let initial_name = persisted.settings.device_name.clone();
            let (mdns_name_tx, _) = tokio::sync::watch::channel(initial_name);

            let runtime = AppRuntime {
                inner: Arc::new(RwLock::new(RuntimeInner {
                    settings: persisted.settings,
                    paired_peers: persisted.paired_peers,
                    discovered: std::collections::HashMap::new(),
                    active_wallpaper: persisted.active_wallpaper,
                    totp: generate_totp(),
                })),
                http_client,
                state_file,
                cache_dir,
                app_handle: app.handle().clone(),
                port: DEFAULT_PORT,
                pair_limiter: Arc::new(tokio::sync::Mutex::new(p2p::PairRateLimiter::default())),
                mdns_name_tx,
                sync_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            };

            spawn_p2p_services(runtime.clone());
            app.manage(runtime);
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
