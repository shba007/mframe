use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use tauri::{AppHandle, Emitter};
use tokio::sync::{watch, Mutex, RwLock};
use totp_rs::Totp;

use crate::models::{
    current_platform, now_ms, ActiveWallpaperState, AppSettings, AppSnapshot, DiscoveredPeer,
    PairRequest, PairResponse, PairedPeerRecord, PersistedState, StateResponse, SyncRequest,
    WallpaperProgress,
};
use crate::wallpaper;

pub const DEFAULT_PORT: u16 = 47831;
pub const SERVICE_TYPE: &str = "_mframe._tcp.local.";
pub const DEFAULT_REGISTRY_URL: &str = "/store/curated.json";

const PAIR_MAX_FAILURES: u32 = 5;
const PAIR_WINDOW: Duration = Duration::from_secs(60);
const PAIR_LOCKOUT: Duration = Duration::from_secs(60);
/// Maximum tolerated future clock skew on incoming peer timestamps (60 seconds).
const MAX_FUTURE_SKEW_MS: i64 = 60_000;

/// Clamps a remote peer's timestamp so a badly skewed clock cannot permanently
/// freeze last-write-wins reconciliation.
pub fn clamp_remote_timestamp(remote_ts: i64, local_now_ms: i64) -> i64 {
    remote_ts.min(local_now_ms + MAX_FUTURE_SKEW_MS)
}

#[derive(Debug, Clone)]
pub struct PairRateLimitEntry {
    pub failures: u32,
    pub window_start: Instant,
    pub locked_until: Option<Instant>,
}

#[derive(Default)]
pub struct PairRateLimiter {
    entries: HashMap<IpAddr, PairRateLimitEntry>,
}

impl PairRateLimiter {
    pub fn check_allowed(&mut self, ip: IpAddr, now: Instant) -> bool {
        if let Some(entry) = self.entries.get_mut(&ip) {
            if let Some(until) = entry.locked_until {
                if now < until {
                    return false;
                }
                entry.locked_until = None;
                entry.failures = 0;
                entry.window_start = now;
            }
            if now.duration_since(entry.window_start) >= PAIR_WINDOW {
                entry.failures = 0;
                entry.window_start = now;
            }
        }
        true
    }

    pub fn record_failure(&mut self, ip: IpAddr, now: Instant) {
        let entry = self.entries.entry(ip).or_insert(PairRateLimitEntry {
            failures: 0,
            window_start: now,
            locked_until: None,
        });
        if now.duration_since(entry.window_start) >= PAIR_WINDOW {
            entry.failures = 0;
            entry.window_start = now;
        }
        entry.failures += 1;
        if entry.failures >= PAIR_MAX_FAILURES {
            entry.locked_until = Some(now + PAIR_LOCKOUT);
        }
    }

    pub fn record_success(&mut self, ip: IpAddr) {
        self.entries.remove(&ip);
    }
}

#[derive(Clone)]
pub struct AppRuntime {
    pub inner: Arc<RwLock<RuntimeInner>>,
    pub http_client: reqwest::Client,
    pub state_file: PathBuf,
    pub cache_dir: PathBuf,
    pub app_handle: AppHandle,
    pub port: u16,
    pub pair_limiter: Arc<Mutex<PairRateLimiter>>,
    pub mdns_name_tx: watch::Sender<String>,
    pub sync_gen: Arc<AtomicU64>,
}

pub struct RuntimeInner {
    pub settings: AppSettings,
    pub paired_peers: Vec<PairedPeerRecord>,
    pub discovered: HashMap<String, DiscoveredPeer>,
    pub active_wallpaper: Option<ActiveWallpaperState>,
    pub totp: Totp,
}

pub fn generate_totp() -> Totp {
    Totp::default()
}

pub fn current_totp_pin(totp: &Totp) -> String {
    totp.generate_current().to_string()
}

pub fn current_totp_ttl(totp: &Totp) -> u64 {
    totp.ttl()
}

pub fn verify_totp_pin(totp: &Totp, pin: &str) -> bool {
    let trimmed = pin.trim();
    if trimmed.len() != 6 || !trimmed.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    totp.check_current(trimmed).is_some()
}

pub fn format_peer_url(host: &str, port: u16, path: &str) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("http://[{trimmed}]:{port}{path}")
    } else {
        format!("http://{trimmed}:{port}{path}")
    }
}

fn device_id_prefix(id: &str) -> String {
    id.chars().take(8).collect()
}

fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn detect_local_ipv4() -> String {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0");
    if let Ok(sock) = socket {
        if sock.connect("1.1.1.1:80").is_ok()
            && let Ok(addr) = sock.local_addr()
            && addr.ip().is_ipv4()
            && !addr.ip().is_loopback()
        {
            return addr.ip().to_string();
        }
        // Fallback for isolated LANs without default gateway.
        if sock.connect("192.168.1.1:80").is_ok()
            && let Ok(addr) = sock.local_addr()
            && addr.ip().is_ipv4()
            && !addr.ip().is_loopback()
        {
            return addr.ip().to_string();
        }
    }
    "127.0.0.1".to_string()
}

fn default_device_name() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| format!("{} Device", current_platform()));
    host
}

pub fn load_persisted(state_file: &PathBuf) -> PersistedState {
    if let Ok(raw) = std::fs::read_to_string(state_file)
        && let Ok(mut parsed) = serde_json::from_str::<PersistedState>(&raw)
    {
        // Migrate legacy /registries/ paths to /store/.
        for url in &mut parsed.settings.registry_urls {
            if let Some(rest) = url.strip_prefix("/registries/") {
                *url = format!("/store/{rest}");
            }
        }
        return parsed;
    }

    PersistedState {
        settings: AppSettings {
            device_id: uuid::Uuid::new_v4().to_string(),
            device_name: default_device_name(),
            registry_urls: vec![DEFAULT_REGISTRY_URL.to_string()],
            auto_apply: true,
            default_remote_target: "both".to_string(),
        },
        paired_peers: Vec::new(),
        active_wallpaper: None,
    }
}

impl AppRuntime {
    pub async fn persist(&self) {
        let payload = {
            let guard = self.inner.read().await;
            PersistedState {
                settings: guard.settings.clone(),
                paired_peers: guard.paired_peers.clone(),
                active_wallpaper: guard.active_wallpaper.clone(),
            }
        };
        if let Some(parent) = self.state_file.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        if let Ok(json) = serde_json::to_string_pretty(&payload) {
            let tmp_path = self.state_file.with_extension("json.tmp");
            if tokio::fs::write(&tmp_path, json).await.is_ok() {
                if let Err(err) = tokio::fs::rename(&tmp_path, &self.state_file).await {
                    log::error!("Failed to persist state atomically: {err}");
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                }
            }
        }
    }

    pub async fn snapshot(&self) -> AppSnapshot {
        let guard = self.inner.read().await;
        let mut peer_map: HashMap<String, DiscoveredPeer> = HashMap::new();

        for p in &guard.paired_peers {
            peer_map.insert(
                p.device_id.clone(),
                DiscoveredPeer {
                    device_id: p.device_id.clone(),
                    name: p.name.clone(),
                    platform: p.platform.clone(),
                    host: p.host.clone(),
                    port: p.port,
                    paired: true,
                    online: false,
                    last_seen_ms: p.paired_at_ms,
                },
            );
        }

        for (id, d) in &guard.discovered {
            let is_paired = guard.paired_peers.iter().any(|p| &p.device_id == id);
            peer_map.insert(
                id.clone(),
                DiscoveredPeer {
                    paired: is_paired,
                    ..d.clone()
                },
            );
        }

        let mut peers: Vec<DiscoveredPeer> = peer_map.into_values().collect();
        peers.sort_by(|a, b| b.paired.cmp(&a.paired).then_with(|| b.online.cmp(&a.online)));

        AppSnapshot {
            settings: guard.settings.clone(),
            platform: current_platform().to_string(),
            host: detect_local_ipv4(),
            port: self.port,
            pairing_pin: current_totp_pin(&guard.totp),
            pairing_pin_ttl: current_totp_ttl(&guard.totp),
            active_wallpaper: guard.active_wallpaper.clone(),
            peers,
        }
    }

    pub async fn emit_snapshot(&self) {
        let snap = self.snapshot().await;
        let _ = self.app_handle.emit("app-snapshot-updated", snap);
    }

    pub async fn broadcast_wallpaper(&self, state: ActiveWallpaperState) {
        let peers = { self.inner.read().await.paired_peers.clone() };

        // Fan out to all paired devices concurrently instead of sequentially.
        let mut tasks = Vec::with_capacity(peers.len());
        for peer in peers {
            let client = self.http_client.clone();
            let req_state = state.clone();
            tasks.push(tauri::async_runtime::spawn(async move {
                let url = format_peer_url(&peer.host, peer.port, "/sync");
                let req = SyncRequest {
                    token: peer.token,
                    state: req_state,
                };
                if let Err(err) = client
                    .post(url)
                    .timeout(std::time::Duration::from_secs(4))
                    .json(&req)
                    .send()
                    .await
                {
                    log::warn!("Failed to push sync to {} ({}:{}): {err}", peer.name, peer.host, peer.port);
                }
            }));
        }

        for task in tasks {
            let _ = task.await;
        }
    }

    pub async fn apply_synced_wallpaper(
        &self,
        state: ActiveWallpaperState,
        default_target: String,
    ) {
        let my_gen = self.sync_gen.fetch_add(1, Ordering::Relaxed) + 1;
        // Bail early before downloading if a newer wallpaper has already won.
        let initial_latest_ts = {
            self.inner
                .read()
                .await
                .active_wallpaper
                .as_ref()
                .map(|w| w.timestamp)
                .unwrap_or(0)
        };
        if state.timestamp < initial_latest_ts {
            return;
        }

        let target_url = state
            .item
            .resolve_url_for_platform(current_platform())
            .to_string();
        let path = match wallpaper::download_and_prepare(
            &self.http_client,
            &target_url,
            &state.item.id,
            state.item.sha256.as_deref(),
            &self.cache_dir,
            Some(&self.app_handle),
            &state.item.title,
        )
        .await
        {
            Ok(p) => p,
            Err(err) => {
                log::error!("Failed to download synced wallpaper '{}': {err}", state.item.title);
                let _ = self.app_handle.emit(
                    "wallpaper-progress",
                    WallpaperProgress {
                        id: Some(state.item.id.clone()),
                        title: state.item.title.clone(),
                        stage: "Failed to download wallpaper".to_string(),
                        progress: 100,
                    },
                );
                return;
            }
        };

        if self.sync_gen.load(Ordering::Relaxed) != my_gen {
            log::info!("Superseded synced wallpaper '{}' after download", state.item.title);
            return;
        }

        if let Some(target_ms) = state.apply_at_ms {
            let remaining = (target_ms - now_ms()).min(3000);
            if remaining > 0 {
                let _ = self.app_handle.emit(
                    "wallpaper-progress",
                    WallpaperProgress {
                        id: Some(state.item.id.clone()),
                        title: state.item.title.clone(),
                        stage: "Ready · syncing moment...".to_string(),
                        progress: 82,
                    },
                );
                tokio::time::sleep(std::time::Duration::from_millis(remaining as u64)).await;
            }
        }

        if self.sync_gen.load(Ordering::Relaxed) != my_gen {
            log::info!("Superseded synced wallpaper '{}' before apply", state.item.title);
            return;
        }

        // Guard against an older sync finishing download after a newer selection won.
        let latest_ts = {
            self.inner
                .read()
                .await
                .active_wallpaper
                .as_ref()
                .map(|w| w.timestamp)
                .unwrap_or(0)
        };
        if state.timestamp < latest_ts {
            log::info!(
                "Skipping stale synced wallpaper '{}' ({} < {})",
                state.item.title,
                state.timestamp,
                latest_ts
            );
            return;
        }

        let _ = self.app_handle.emit(
            "wallpaper-progress",
            WallpaperProgress {
                id: Some(state.item.id.clone()),
                title: state.item.title.clone(),
                stage: "Applying synced wallpaper...".to_string(),
                progress: 88,
            },
        );
        let target_clone = default_target.clone();
        let result = tokio::task::spawn_blocking(move || {
            wallpaper::apply_native_wallpaper(&path, &target_clone)
        })
        .await;

        match result {
            Ok(Ok(_)) => {
                let _ = self.app_handle.emit(
                    "wallpaper-progress",
                    WallpaperProgress {
                        id: Some(state.item.id.clone()),
                        title: state.item.title.clone(),
                        stage: "Synced wallpaper applied".to_string(),
                        progress: 100,
                    },
                );
            }
            Ok(Err(err)) => {
                log::error!("Failed to apply synced wallpaper: {err}");
                let _ = self.app_handle.emit(
                    "wallpaper-progress",
                    WallpaperProgress {
                        id: Some(state.item.id.clone()),
                        title: state.item.title.clone(),
                        stage: "Failed to apply wallpaper".to_string(),
                        progress: 100,
                    },
                );
            }
            Err(err) => {
                log::error!("Synced wallpaper worker panicked: {err}");
                let _ = self.app_handle.emit(
                    "wallpaper-progress",
                    WallpaperProgress {
                        id: Some(state.item.id.clone()),
                        title: state.item.title.clone(),
                        stage: "Wallpaper worker error".to_string(),
                        progress: 100,
                    },
                );
            }
        }
    }

    pub async fn reconcile_with_peers(&self) {
        let (peers, current_ts, auto_apply, default_target) = {
            let guard = self.inner.read().await;
            (
                guard.paired_peers.clone(),
                guard
                    .active_wallpaper
                    .as_ref()
                    .map(|w| w.timestamp)
                    .unwrap_or(0),
                guard.settings.auto_apply,
                guard.settings.default_remote_target.clone(),
            )
        };

        // Poll all paired peers concurrently for fast reconciliation.
        let mut tasks = Vec::with_capacity(peers.len());
        for peer in peers {
            let client = self.http_client.clone();
            tasks.push(tauri::async_runtime::spawn(async move {
                let url = format_peer_url(&peer.host, peer.port, "/state");
                let resp = client
                    .get(url)
                    .timeout(std::time::Duration::from_secs(3))
                    .header("x-peer-token", &peer.token)
                    .send()
                    .await
                    .ok()?;
                if !resp.status().is_success() {
                    return None;
                }
                let parsed = resp.json::<StateResponse>().await.ok()?;
                if parsed.ok {
                    Some((peer, parsed.active_wallpaper))
                } else {
                    None
                }
            }));
        }

        let mut newest: Option<ActiveWallpaperState> = None;
        let mut responded_peers: Vec<PairedPeerRecord> = Vec::new();
        for task in tasks {
            if let Ok(Some((peer, maybe_state))) = task.await {
                responded_peers.push(peer);
                if let Some(mut remote_state) = maybe_state {
                    remote_state.timestamp = clamp_remote_timestamp(remote_state.timestamp, now_ms());
                    let base_ts = newest.as_ref().map(|w| w.timestamp).unwrap_or(current_ts);
                    if remote_state.timestamp > base_ts {
                        newest = Some(remote_state);
                    }
                }
            }
        }

        if !responded_peers.is_empty() {
            let mut guard = self.inner.write().await;
            for peer in responded_peers {
                guard
                    .discovered
                    .entry(peer.device_id.clone())
                    .and_modify(|d| {
                        d.online = true;
                        d.last_seen_ms = now_ms();
                    })
                    .or_insert(DiscoveredPeer {
                        device_id: peer.device_id,
                        name: peer.name,
                        platform: peer.platform,
                        host: peer.host,
                        port: peer.port,
                        paired: true,
                        online: true,
                        last_seen_ms: now_ms(),
                    });
            }
        }

        if let Some(winner) = newest {
            {
                let mut guard = self.inner.write().await;
                guard.active_wallpaper = Some(winner.clone());
            }
            self.persist().await;
            let _ = self.app_handle.emit("wallpaper-synced", winner.clone());
            self.emit_snapshot().await;
            if auto_apply {
                self.apply_synced_wallpaper(winner, default_target).await;
            }
        } else {
            self.emit_snapshot().await;
        }
    }
}

pub fn spawn_p2p_services(runtime: AppRuntime) {
    // 1. Start embedded Axum peer server
    let server_rt = runtime.clone();
    tauri::async_runtime::spawn(async move {
        let app = Router::new()
            .route("/health", get(handle_health))
            .route("/state", get(handle_state))
            .route("/pair", post(handle_pair))
            .route("/sync", post(handle_sync))
            .with_state(server_rt.clone());

        let addr = SocketAddr::from(([0, 0, 0, 0], server_rt.port));
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                log::info!("P2P sync server listening on {addr}");
                let _ = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await;
            }
            Err(e) => {
                log::error!("Failed to bind P2P server on {addr}: {e}");
            }
        }
    });

    // 2. Start mDNS advertiser & browser
    let mdns_rt = runtime.clone();
    std::thread::spawn(move || {
        let Ok(daemon) = ServiceDaemon::new() else {
            log::warn!("mDNS daemon could not start");
            return;
        };

        let (device_id, device_name) = tauri::async_runtime::block_on(async {
            let g = mdns_rt.inner.read().await;
            (g.settings.device_id.clone(), g.settings.device_name.clone())
        });

        let instance_name = format!("mframe-{}", device_id_prefix(&device_id));
        let host_name = format!("{instance_name}.local.");
        let register_service = |name: &str| {
            let properties = [
                ("device_id", device_id.as_str()),
                ("name", name),
                ("platform", current_platform()),
            ];
            if let Ok(info) = ServiceInfo::new(
                SERVICE_TYPE,
                &instance_name,
                &host_name,
                "",
                mdns_rt.port,
                &properties[..],
            ) {
                let _ = daemon.register(info.enable_addr_auto());
            }
        };
        register_service(&device_name);

        // Re-register mDNS TXT record whenever the user renames this device.
        let mut name_rx = mdns_rt.mdns_name_tx.subscribe();
        let mdns_daemon_rename = daemon.clone();
        let rename_instance = instance_name.clone();
        let rename_host = host_name.clone();
        let rename_device_id = device_id.clone();
        let rename_port = mdns_rt.port;
        tauri::async_runtime::spawn(async move {
            while name_rx.changed().await.is_ok() {
                let next_name = name_rx.borrow().clone();
                let properties = [
                    ("device_id", rename_device_id.as_str()),
                    ("name", next_name.as_str()),
                    ("platform", current_platform()),
                ];
                if let Ok(info) = ServiceInfo::new(
                    SERVICE_TYPE,
                    &rename_instance,
                    &rename_host,
                    "",
                    rename_port,
                    &properties[..],
                ) {
                    let _ = mdns_daemon_rename.register(info.enable_addr_auto());
                }
            }
        });

        let Ok(receiver) = daemon.browse(SERVICE_TYPE) else {
            return;
        };

        while let Ok(event) = receiver.recv() {
            match event {
                ServiceEvent::ServiceResolved(info) => {
                    let remote_id = info
                        .get_property_val_str("device_id")
                        .unwrap_or_default()
                        .to_string();
                    if remote_id.is_empty() || remote_id == device_id {
                        continue;
                    }
                    let remote_name = info
                        .get_property_val_str("name")
                        .unwrap_or("Unknown Device")
                        .to_string();
                    let remote_platform = info
                        .get_property_val_str("platform")
                        .unwrap_or("unknown")
                        .to_string();
                    let Some(ip) = info.get_addresses_v4().into_iter().next() else {
                        continue;
                    };
                    let host = ip.to_string();
                    let port = info.get_port();
                    if port == 0 {
                        continue;
                    }

                    let rt_clone = mdns_rt.clone();
                    let rid = remote_id.clone();
                    let rhost = host.clone();
                    tauri::async_runtime::spawn(async move {
                        let (should_reconcile, peer_updated) = {
                            let mut guard = rt_clone.inner.write().await;
                            let is_paired = guard.paired_peers.iter().any(|p| p.device_id == rid);
                            let mut updated = false;
                            if let Some(existing) =
                                guard.paired_peers.iter_mut().find(|p| p.device_id == rid)
                                && (existing.host != rhost
                                    || existing.port != port
                                    || existing.name != remote_name)
                            {
                                existing.host = rhost.clone();
                                existing.port = port;
                                existing.name = remote_name.clone();
                                updated = true;
                            }
                            guard.discovered.insert(
                                rid.clone(),
                                DiscoveredPeer {
                                    device_id: rid,
                                    name: remote_name,
                                    platform: remote_platform,
                                    host: rhost,
                                    port,
                                    paired: is_paired,
                                    online: true,
                                    last_seen_ms: now_ms(),
                                },
                            );
                            (is_paired, updated)
                        };
                        if peer_updated {
                            rt_clone.persist().await;
                        }
                        rt_clone.emit_snapshot().await;
                        if should_reconcile {
                            rt_clone.reconcile_with_peers().await;
                        }
                    });
                }
                ServiceEvent::ServiceRemoved(_, full_name) => {
                    let rt_clone = mdns_rt.clone();
                    tauri::async_runtime::spawn(async move {
                        let mut changed = false;
                        {
                            let mut guard = rt_clone.inner.write().await;
                            for peer in guard.discovered.values_mut() {
                                let expected_instance =
                                    format!("mframe-{}.", device_id_prefix(&peer.device_id));
                                if full_name.starts_with(&expected_instance) {
                                    peer.online = false;
                                    changed = true;
                                }
                            }
                        }
                        if changed {
                            rt_clone.emit_snapshot().await;
                        }
                    });
                }
                _ => {}
            }
        }
    });

    // 3. Initial reconnect sync check
    let sync_rt = runtime;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        sync_rt.reconcile_with_peers().await;
    });
}

async fn handle_health() -> &'static str {
    "ok"
}

async fn handle_state(
    State(rt): State<AppRuntime>,
    headers: axum::http::HeaderMap,
) -> (StatusCode, Json<StateResponse>) {
    let token = headers
        .get("x-peer-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let guard = rt.inner.read().await;
    let authorized = !token.is_empty()
        && guard
            .paired_peers
            .iter()
            .any(|p| !p.token.is_empty() && constant_time_eq_str(&p.token, token));
    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(StateResponse {
                ok: false,
                active_wallpaper: None,
            }),
        );
    }
    (
        StatusCode::OK,
        Json(StateResponse {
            ok: true,
            active_wallpaper: guard.active_wallpaper.clone(),
        }),
    )
}

async fn handle_pair(
    State(rt): State<AppRuntime>,
    axum::extract::ConnectInfo(addr): axum::extract::ConnectInfo<SocketAddr>,
    Json(req): Json<PairRequest>,
) -> (StatusCode, Json<PairResponse>) {
    let peer_ip = addr.ip().to_canonical();
    let (my_id, my_name, totp) = {
        let g = rt.inner.read().await;
        (
            g.settings.device_id.clone(),
            g.settings.device_name.clone(),
            g.totp.clone(),
        )
    };

    {
        let mut limiter = rt.pair_limiter.lock().await;
        if !limiter.check_allowed(peer_ip, Instant::now()) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(PairResponse {
                    ok: false,
                    message: "Too many failed pairing attempts. Please wait a minute.".to_string(),
                    token: None,
                    device_id: my_id,
                    name: my_name,
                    platform: current_platform().to_string(),
                }),
            );
        }
    }

    if !verify_totp_pin(&totp, &req.pin) {
        rt.pair_limiter
            .lock()
            .await
            .record_failure(peer_ip, Instant::now());
        return (
            StatusCode::FORBIDDEN,
            Json(PairResponse {
                ok: false,
                message: "Invalid or expired pairing code.".to_string(),
                token: None,
                device_id: my_id,
                name: my_name,
                platform: current_platform().to_string(),
            }),
        );
    }

    rt.pair_limiter.lock().await.record_success(peer_ip);

    if req.device_id.trim().is_empty() || req.port == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(PairResponse {
                ok: false,
                message: "Invalid peer device metadata.".to_string(),
                token: None,
                device_id: my_id,
                name: my_name,
                platform: current_platform().to_string(),
            }),
        );
    }

    let token = uuid::Uuid::new_v4().to_string();
    let peer_host = addr.ip().to_canonical().to_string();
    let paired_at = now_ms();
    {
        let mut guard = rt.inner.write().await;
        guard.paired_peers.retain(|p| p.device_id != req.device_id);
        guard.paired_peers.push(PairedPeerRecord {
            device_id: req.device_id.clone(),
            name: req.name.clone(),
            platform: req.platform.clone(),
            host: peer_host.clone(),
            port: req.port,
            token: token.clone(),
            paired_at_ms: paired_at,
        });
        guard.discovered.insert(
            req.device_id.clone(),
            DiscoveredPeer {
                device_id: req.device_id.clone(),
                name: req.name.clone(),
                platform: req.platform.clone(),
                host: peer_host,
                port: req.port,
                paired: true,
                online: true,
                last_seen_ms: paired_at,
            },
        );
        guard.totp = generate_totp();
    }
    rt.persist().await;
    rt.emit_snapshot().await;

    (
        StatusCode::OK,
        Json(PairResponse {
            ok: true,
            message: "Paired successfully.".to_string(),
            token: Some(token),
            device_id: my_id,
            name: my_name,
            platform: current_platform().to_string(),
        }),
    )
}

async fn handle_sync(
    State(rt): State<AppRuntime>,
    Json(req): Json<SyncRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let resolved_sync_url = req.state.item.resolve_url_for_platform(current_platform());
    if !resolved_sync_url.trim().starts_with("/store/")
        && let Err(msg) = wallpaper::validate_remote_url(resolved_sync_url)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "ok": false, "error": msg })),
        );
    }

    let (status_err, is_newer, auto_apply, default_target) = {
        let mut guard = rt.inner.write().await;
        let matched_peer = if req.token.is_empty() {
            None
        } else {
            guard
                .paired_peers
                .iter()
                .find(|p| !p.token.is_empty() && constant_time_eq_str(&p.token, &req.token))
        };
        let Some(peer) = matched_peer else {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "ok": false, "error": "Unauthorized peer token" })),
            );
        };
        if peer.device_id != req.state.source_device_id {
            (
                Some((
                    StatusCode::FORBIDDEN,
                    "Source device ID does not match paired peer token.",
                )),
                false,
                false,
                "both".to_string(),
            )
        } else {
            let current_ts = guard
                .active_wallpaper
                .as_ref()
                .map(|w| w.timestamp)
                .unwrap_or(0);
            let effective_ts = clamp_remote_timestamp(req.state.timestamp, now_ms());
            let newer = effective_ts > current_ts;
            if newer {
                let mut clamped = req.state.clone();
                clamped.timestamp = effective_ts;
                guard.active_wallpaper = Some(clamped);
            }
            (
                None,
                newer,
                guard.settings.auto_apply,
                guard.settings.default_remote_target.clone(),
            )
        }
    };

    if let Some((code, msg)) = status_err {
        return (
            code,
            Json(serde_json::json!({ "ok": false, "error": msg })),
        );
    }

    if is_newer {
        let _ = rt.app_handle.emit("wallpaper-synced", req.state.clone());
        // Respond immediately to the sender while persisting and applying in the background.
        let rt_bg = rt.clone();
        let state = req.state;
        tauri::async_runtime::spawn(async move {
            rt_bg.persist().await;
            rt_bg.emit_snapshot().await;
        });
        if auto_apply {
            let rt_apply = rt.clone();
            tauri::async_runtime::spawn(async move {
                rt_apply.apply_synced_wallpaper(state, default_target).await;
            });
        }
    }

    (
        StatusCode::OK,
        Json(serde_json::json!({ "ok": true, "applied": is_newer })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_compare_checks_exact_equality() {
        assert!(constant_time_eq_str("secret-token", "secret-token"));
        assert!(!constant_time_eq_str("secret-token", "secret-tokeN"));
        assert!(!constant_time_eq_str("short", "longer"));
    }

    #[test]
    fn format_peer_url_wraps_ipv6_hosts() {
        assert_eq!(
            format_peer_url("192.168.1.10", 47831, "/sync"),
            "http://192.168.1.10:47831/sync"
        );
        assert_eq!(
            format_peer_url("fe80::1", 47831, "/pair"),
            "http://[fe80::1]:47831/pair"
        );
    }

    #[test]
    fn verify_totp_pin_accepts_current_and_rejects_malformed() {
        let totp = generate_totp();
        let pin = current_totp_pin(&totp);
        assert!(verify_totp_pin(&totp, &pin));
        assert!(!verify_totp_pin(&totp, "12ab56"));
        assert!(!verify_totp_pin(&totp, "123"));
    }

    #[test]
    fn clamp_remote_timestamp_caps_future_clock_skew() {
        let now = 1_700_000_000_000;
        assert_eq!(clamp_remote_timestamp(now - 5000, now), now - 5000);
        assert_eq!(
            clamp_remote_timestamp(now + 10 * 60_000, now),
            now + MAX_FUTURE_SKEW_MS
        );
    }

    #[test]
    fn pair_rate_limiter_locks_out_after_max_failures_and_recovers() {
        let mut limiter = PairRateLimiter::default();
        let ip: IpAddr = "192.168.1.50".parse().unwrap();
        let t0 = Instant::now();

        for _ in 0..PAIR_MAX_FAILURES {
            assert!(limiter.check_allowed(ip, t0));
            limiter.record_failure(ip, t0);
        }
        assert!(!limiter.check_allowed(ip, t0 + Duration::from_secs(10)));
        assert!(limiter.check_allowed(ip, t0 + PAIR_LOCKOUT + Duration::from_secs(1)));

        limiter.record_failure(ip, t0 + PAIR_LOCKOUT + Duration::from_secs(2));
        limiter.record_success(ip);
        assert!(limiter.check_allowed(ip, t0 + PAIR_LOCKOUT + Duration::from_secs(3)));
    }
}
