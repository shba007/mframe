use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, RwLock, watch};
use totp_rs::Totp;

use crate::live;
use crate::models::{
    ActiveWallpaperState, AppSettings, AppSnapshot, DiscoveredPeer, PairRequest, PairResponse,
    PairedPeerRecord, PairingLost, PersistedState, StateResponse, SyncRequest, UnpairRequest,
    WallpaperItem, WallpaperProgress, current_platform, now_ms,
};
use crate::peer_files::PeerFiles;
use crate::{collections, peer_files, wallpaper};

pub const DEFAULT_PORT: u16 = 47831;
pub const SERVICE_TYPE: &str = "_mframe._tcp.local.";

/// How often paired devices compare notes, so one that was offline catches up.
const RECONCILE_EVERY: Duration = Duration::from_secs(120);

const PAIR_MAX_FAILURES: u32 = 5;
const PAIR_WINDOW: Duration = Duration::from_secs(60);
const PAIR_LOCKOUT: Duration = Duration::from_secs(60);
/// Later timestamps than this are nonsense (10 years ahead).
const MAX_FUTURE_SKEW_MS: i64 = 10 * 365 * 24 * 60 * 60 * 1000;

/// Keeps a nonsense timestamp from overflowing. A clock that is merely ahead is left alone:
/// `AppRuntime::pick` goes past it, and all devices have to compare the same number.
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
    /// Missing only in tests.
    pub app_handle: Option<AppHandle>,
    pub port: u16,
    pub pair_limiter: Arc<Mutex<PairRateLimiter>>,
    pub mdns_name_tx: watch::Sender<String>,
    pub sync_gen: Arc<AtomicU64>,
    /// Serialises downloads from peers, so a push and a reconcile fetch a file once.
    pub peer_fetch_lock: Arc<Mutex<()>>,
    pub files: PeerFiles,
    /// The wallpaper whose download failed last. It is tried again, but reported once.
    pub failed_sync: Arc<Mutex<Option<String>>>,
    /// One save at a time, so an older state never ends up over a newer one.
    pub save_lock: Arc<Mutex<()>>,
    /// What the tests would have seen on screen.
    #[cfg(test)]
    pub shown: Arc<std::sync::Mutex<Vec<(PathBuf, Option<PathBuf>)>>>,
    /// What the tests' user was told about pairings.
    #[cfg(test)]
    pub lost: Arc<std::sync::Mutex<Vec<PairingLost>>>,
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

pub fn is_paired_token(peers: &[PairedPeerRecord], token: &str) -> bool {
    !token.is_empty()
        && peers
            .iter()
            .any(|p| !p.token.is_empty() && constant_time_eq_str(&p.token, token))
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
    if let Ok(raw) = std::fs::read_to_string(state_file) {
        match serde_json::from_str::<PersistedState>(&raw) {
            Ok(mut parsed) => {
                parsed.settings.registry_urls =
                    collections::migrate(&parsed.settings.registry_urls);
                return parsed;
            }
            Err(err) => {
                // The next save would replace it, and the pairings with it.
                log::error!("The saved state cannot be read: {err}");
                let _ = std::fs::copy(state_file, state_file.with_extension("unreadable.json"));
            }
        }
    }

    PersistedState {
        settings: AppSettings {
            device_id: uuid::Uuid::new_v4().to_string(),
            device_name: default_device_name(),
            registry_urls: collections::DEFAULT_REGISTRY_URLS
                .map(String::from)
                .to_vec(),
            auto_apply: true,
            default_remote_target: "both".to_string(),
        },
        paired_peers: Vec::new(),
        active_wallpaper: None,
    }
}

/// Shows `file` through Android's live wallpaper service, and `still` on the lock screen
/// where that was asked for and the service cannot draw it.
#[cfg(target_os = "android")]
async fn show_in_service(
    file: PathBuf,
    still: &std::path::Path,
    cache_dir: &std::path::Path,
    target: &str,
    is_still: bool,
) -> Result<String, String> {
    let cover_lock = target != "home";
    let shown = run_blocking(move || live::show(&file, cover_lock, is_still)).await?;
    if shown.lock_needs_still {
        let (still, cache_dir) = (still.to_path_buf(), cache_dir.to_path_buf());
        if let Err(err) =
            run_blocking(move || wallpaper::apply_native_wallpaper(&still, &cache_dir, "lock"))
                .await
        {
            return Ok(format!("{} Lock screen: {err}", shown.message));
        }
    }
    Ok(shown.message)
}

async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| format!("Wallpaper worker panicked: {e}"))?
}

impl AppRuntime {
    pub fn emit<T: serde::Serialize + Clone>(&self, event: &str, payload: T) {
        if let Some(app) = &self.app_handle {
            let _ = app.emit(event, payload);
        }
    }

    pub async fn persist(&self) {
        let _one_at_a_time = self.save_lock.lock().await;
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
                    paired: !p.refused,
                    needs_pairing: p.refused,
                    online: false,
                    last_seen_ms: p.paired_at_ms,
                },
            );
        }

        for (id, d) in &guard.discovered {
            let record = guard.paired_peers.iter().find(|p| &p.device_id == id);
            peer_map.insert(
                id.clone(),
                DiscoveredPeer {
                    paired: record.is_some_and(|p| !p.refused),
                    needs_pairing: record.is_some_and(|p| p.refused),
                    ..d.clone()
                },
            );
        }

        let mut peers: Vec<DiscoveredPeer> = peer_map.into_values().collect();
        peers.sort_by(|a, b| {
            (b.paired || b.needs_pairing)
                .cmp(&(a.paired || a.needs_pairing))
                .then_with(|| b.online.cmp(&a.online))
        });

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
        self.emit("app-snapshot-updated", snap);
    }

    /// Makes a wallpaper chosen on this device the active one.
    pub async fn pick(
        &self,
        item: WallpaperItem,
        target: String,
        sync_to_peers: bool,
    ) -> ActiveWallpaperState {
        self.sync_gen.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.inner.write().await;
        // Always later than the wallpaper it replaces, which may be from a device whose clock
        // is ahead. Otherwise the others would take this pick for an old one.
        let replaced = guard.active_wallpaper.as_ref().map_or(0, |w| w.timestamp);
        let timestamp = now_ms().max(replaced + 1);
        // When syncing, all screens change at one shared moment.
        let shared_moment = sync_to_peers && !guard.paired_peers.is_empty();
        let active = ActiveWallpaperState {
            item,
            timestamp,
            apply_at_ms: shared_moment.then(|| now_ms() + 1800),
            source_device_id: guard.settings.device_id.clone(),
            source_device_name: guard.settings.device_name.clone(),
            target,
            sync_id: None,
            via_device_id: None,
            local_only: !sync_to_peers,
        };
        guard.active_wallpaper = Some(active.clone());
        active
    }

    /// Sends a wallpaper to the paired devices that do not have it yet: all of them for a pick
    /// made here, all but the sender for one that came from another device. That way it gets
    /// from A through B to C. Devices that have it already ignore it, so it cannot circle.
    /// Counts the devices that took it in `reached`.
    pub async fn broadcast_wallpaper(&self, state: ActiveWallpaperState, reached: &AtomicUsize) {
        let peers: Vec<_> = {
            let guard = self.inner.read().await;
            let knows = |id: &str| {
                id == state.source_device_id || Some(id) == state.via_device_id.as_deref()
            };
            guard
                .paired_peers
                .iter()
                .filter(|p| !knows(&p.device_id))
                .cloned()
                .collect()
        };
        if peers.is_empty() {
            return;
        }
        if state.source_device_id != self.inner.read().await.settings.device_id {
            let files = self.files.clone();
            let state = state.clone();
            tauri::async_runtime::spawn(async move { files.get_all(&state).await });
        }

        self.push(&state, peers, reached).await;
    }

    async fn push(
        &self,
        state: &ActiveWallpaperState,
        peers: Vec<PairedPeerRecord>,
        reached: &AtomicUsize,
    ) {
        let picked_here = state.source_device_id == self.inner.read().await.settings.device_id;
        let missed = picked_here.then(|| state.item.title.clone());
        let state = peer_files::for_peers(state);

        // Fan out to all paired devices concurrently instead of sequentially.
        let mut tasks = Vec::with_capacity(peers.len());
        for peer in peers {
            let client = self.http_client.clone();
            let req_state = state.clone();
            tasks.push(tauri::async_runtime::spawn(async move {
                let url = format_peer_url(&peer.host, peer.port, "/sync");
                let req = SyncRequest {
                    token: peer.token.clone(),
                    state: req_state,
                };
                match client
                    .post(url)
                    .timeout(std::time::Duration::from_secs(4))
                    .json(&req)
                    .send()
                    .await
                {
                    Ok(resp) => Some((peer, Answer::read(resp).await)),
                    Err(err) => {
                        log::warn!(
                            "Failed to push sync to {} ({}:{}): {err}",
                            peer.name,
                            peer.host,
                            peer.port
                        );
                        None
                    }
                }
            }));
        }

        for task in tasks {
            match task.await {
                Ok(Some((peer, Answer::Accepted(_)))) => {
                    reached.fetch_add(1, Ordering::Relaxed);
                    self.pairing_works(&peer).await;
                }
                Ok(Some((peer, Answer::Refused(by)))) => {
                    self.pairing_refused(&peer, by.as_deref(), missed.clone())
                        .await;
                }
                _ => {}
            }
        }
    }

    /// A paired device does not know the token any more. The user hears of it once, and
    /// again for every wallpaper that does not get there.
    async fn pairing_refused(
        &self,
        peer: &PairedPeerRecord,
        by: Option<&str>,
        missed: Option<String>,
    ) {
        let is_news =
            {
                let mut guard = self.inner.write().await;
                let guard = &mut *guard;
                // Older versions do not say who they are; then discovery has to know.
                let is_that_device = match by {
                    Some(id) => id == peer.device_id,
                    None => guard
                        .discovered
                        .get(&peer.device_id)
                        .is_some_and(|d| d.online && d.host == peer.host),
                };
                // It may have been paired again in the meantime.
                let Some(record) = guard.paired_peers.iter_mut().find(|p| {
                    is_that_device && p.device_id == peer.device_id && p.token == peer.token
                }) else {
                    return;
                };
                !std::mem::replace(&mut record.refused, true)
            };
        if is_news {
            log::warn!("{} has to be paired again", peer.name);
            self.persist().await;
            self.emit_snapshot().await;
        }
        if is_news || missed.is_some() {
            self.report_pairing_lost(peer, missed, false);
        }
    }

    fn report_pairing_lost(&self, peer: &PairedPeerRecord, missed: Option<String>, removed: bool) {
        let lost = PairingLost {
            device_id: peer.device_id.clone(),
            name: peer.name.clone(),
            missed,
            removed,
        };
        #[cfg(test)]
        self.lost.lock().unwrap().push(lost.clone());
        self.emit("pairing-lost", lost);
    }

    async fn pairing_works(&self, peer: &PairedPeerRecord) {
        let is_same = |p: &PairedPeerRecord| {
            p.refused && p.device_id == peer.device_id && p.token == peer.token
        };
        if !self.inner.read().await.paired_peers.iter().any(is_same) {
            return;
        }
        {
            let mut guard = self.inner.write().await;
            for record in guard.paired_peers.iter_mut().filter(|p| is_same(p)) {
                record.refused = false;
            }
        }
        self.persist().await;
        self.emit_snapshot().await;
    }

    /// Ends a pairing and lets the other device know. One that is offline finds out from the
    /// refusal it gets.
    pub async fn unpair(&self, device_id: &str) {
        let removed: Vec<_> = {
            let mut guard = self.inner.write().await;
            let (removed, kept) = std::mem::take(&mut guard.paired_peers)
                .into_iter()
                .partition(|p| p.device_id == device_id);
            guard.paired_peers = kept;
            removed
        };
        self.persist().await;
        self.emit_snapshot().await;
        for peer in removed {
            let client = self.http_client.clone();
            tauri::async_runtime::spawn(async move {
                let sent = client
                    .post(format_peer_url(&peer.host, peer.port, "/unpair"))
                    .timeout(Duration::from_secs(4))
                    .json(&UnpairRequest { token: peer.token })
                    .send()
                    .await;
                if let Err(err) = sent {
                    log::info!("{} was not told of the unpairing: {err}", peer.name);
                }
            });
        }
    }

    fn pass_on(&self, state: &ActiveWallpaperState) {
        let (rt, state) = (self.clone(), state.clone());
        tauri::async_runtime::spawn(async move {
            rt.broadcast_wallpaper(state, &AtomicUsize::new(0)).await
        });
    }

    /// Whether this device moved on to a newer wallpaper than `state`.
    async fn is_outdated(&self, state: &ActiveWallpaperState) -> bool {
        let guard = self.inner.read().await;
        guard
            .active_wallpaper
            .as_ref()
            .is_some_and(|current| current.is_newer_than(state))
    }

    pub async fn apply_synced_wallpaper(
        &self,
        state: ActiveWallpaperState,
        default_target: String,
    ) {
        let my_gen = self.sync_gen.fetch_add(1, Ordering::Relaxed) + 1;
        // Bail early before downloading if a newer wallpaper has already won.
        if self.is_outdated(&state).await {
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
            self.app_handle.as_ref(),
            &state.item.title,
        )
        .await
        {
            Ok(p) => p,
            Err(err) => {
                self.report_download_failure(&state, &err).await;
                return;
            }
        };

        self.apply_downloaded_wallpaper(state, path, default_target, my_gen)
            .await;
    }

    async fn report_download_failure(&self, state: &ActiveWallpaperState, err: &str) {
        log::error!(
            "Failed to download synced wallpaper '{}': {err}",
            state.item.title
        );
        if self.failed_sync.lock().await.replace(state.key()) == Some(state.key()) {
            return;
        }
        self.emit(
            "wallpaper-progress",
            WallpaperProgress {
                id: Some(state.item.id.clone()),
                title: state.item.title.clone(),
                stage: "Failed to download wallpaper".to_string(),
                progress: 100,
            },
        );
    }

    /// Handles a wallpaper whose file is on another device: nothing changes here unless
    /// the file downloads.
    /// Remembers where the paired device with this token is now, and catches up with it if it
    /// was looked for elsewhere.
    async fn note_address(&self, token: &str, host: String) {
        let elsewhere = |p: &PairedPeerRecord| {
            p.host != host && !token.is_empty() && constant_time_eq_str(&p.token, token)
        };
        if !self.inner.read().await.paired_peers.iter().any(elsewhere) {
            return;
        }
        {
            let mut guard = self.inner.write().await;
            let guard = &mut *guard;
            for peer in guard.paired_peers.iter_mut().filter(|p| elsewhere(p)) {
                peer.host = host.clone();
                if let Some(seen) = guard.discovered.get_mut(&peer.device_id) {
                    seen.host = host.clone();
                }
            }
        }
        self.persist().await;
        let rt = self.clone();
        tauri::async_runtime::spawn(async move {
            rt.emit_snapshot().await;
            rt.reconcile_with_peers().await;
        });
    }

    async fn sync_peer_hosted_wallpaper(
        &self,
        state: ActiveWallpaperState,
        auto_apply: bool,
        default_target: String,
    ) {
        let adopted = {
            let _one_at_a_time = self.peer_fetch_lock.lock().await;
            // Without an apply to follow, progress would never reach 100%.
            let progress = self.app_handle.as_ref().filter(|_| auto_apply);
            let download = self.files.get_image(&state, progress);
            peer_files::fetch_then_adopt(&self.inner, &state, download).await
        };
        let path = match adopted {
            Ok(Some(path)) => path,
            Ok(None) => return,
            Err(err) => {
                self.report_download_failure(&state, &err).await;
                return;
            }
        };

        let my_gen = self.sync_gen.fetch_add(1, Ordering::Relaxed) + 1;
        self.pass_on(&state);
        self.persist().await;
        self.emit("wallpaper-synced", state.clone());
        self.emit_snapshot().await;
        if auto_apply {
            self.apply_downloaded_wallpaper(state, path, default_target, my_gen)
                .await;
        }
    }

    async fn apply_downloaded_wallpaper(
        &self,
        state: ActiveWallpaperState,
        path: PathBuf,
        default_target: String,
        my_gen: u64,
    ) {
        if self.sync_gen.load(Ordering::Relaxed) != my_gen {
            log::info!(
                "Superseded synced wallpaper '{}' after download",
                state.item.title
            );
            return;
        }

        // Fetch a video before the checks below, so a newer wallpaper can still win. If it
        // fails, `show` tries again and falls back to the still.
        if cfg!(target_os = "android")
            && state.item.video_source().is_some()
            && let Err(err) = self.prepare_video(&state).await
        {
            log::warn!("Synced video wallpaper: {err}");
        }

        if let Some(target_ms) = state.apply_at_ms {
            let remaining = (target_ms - now_ms()).min(3000);
            if remaining > 0 {
                self.emit(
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
            log::info!(
                "Superseded synced wallpaper '{}' before apply",
                state.item.title
            );
            return;
        }

        // Guard against an older sync finishing download after a newer selection won.
        if self.is_outdated(&state).await {
            log::info!("Skipping outdated synced wallpaper '{}'", state.item.title);
            return;
        }

        self.emit(
            "wallpaper-progress",
            WallpaperProgress {
                id: Some(state.item.id.clone()),
                title: state.item.title.clone(),
                stage: "Applying synced wallpaper...".to_string(),
                progress: 88,
            },
        );
        let stage = match self.show(&state, path, &default_target).await {
            Ok(_) => "Synced wallpaper applied",
            Err(err) => {
                log::error!("Failed to apply synced wallpaper: {err}");
                "Failed to apply wallpaper"
            }
        };
        self.emit(
            "wallpaper-progress",
            WallpaperProgress {
                id: Some(state.item.id.clone()),
                title: state.item.title.clone(),
                stage: stage.to_string(),
                progress: 100,
            },
        );
    }

    /// Puts a wallpaper on this device's screens: its video where there is one and this
    /// platform plays it, else its still image at `still`.
    pub async fn show(
        &self,
        state: &ActiveWallpaperState,
        still: PathBuf,
        target: &str,
    ) -> Result<String, String> {
        let Some(app) = self.app_handle.as_ref() else {
            #[cfg(test)]
            {
                let video = match state.item.video_source() {
                    Some(_) => Some(self.prepare_video(state).await?),
                    None => None,
                };
                self.shown.lock().unwrap().push((still, video));
            }
            return Ok(format!("Nothing to show it on ({target})."));
        };

        // On Android the video takes the still's place, so it goes first. Android has no
        // live wallpaper for the lock screen alone.
        #[cfg(target_os = "android")]
        let video_problem = if target != "lock" && state.item.video_source().is_some() {
            let shown = match self.prepare_video(state).await {
                Ok(video) => show_in_service(video, &still, &self.cache_dir, target, false).await,
                Err(err) => Err(err),
            };
            match shown {
                Ok(message) => return Ok(message),
                Err(err) => Some(err),
            }
        } else {
            None
        };
        // Once the user has confirmed the live wallpaper, stills go through it too, so
        // Android does not ask again for the next video.
        #[cfg(target_os = "android")]
        if target != "lock"
            && let Ok(message) =
                show_in_service(still.clone(), &still, &self.cache_dir, target, true).await
        {
            return Ok(match video_problem {
                Some(problem) => format!("{message} Still image only: {problem}"),
                None => message,
            });
        }

        #[cfg(target_os = "android")]
        let lock_only = target == "lock";
        let target = target.to_string();
        let cache_dir = self.cache_dir.clone();
        let message =
            run_blocking(move || wallpaper::apply_native_wallpaper(&still, &cache_dir, &target))
                .await?;

        #[cfg(target_os = "android")]
        {
            // A still for the lock screen alone leaves the home screen's video in place.
            if !lock_only {
                live::stop(app);
            }
            Ok(match video_problem {
                Some(problem) => format!("{message} Still image only: {problem}"),
                None => message,
            })
        }
        #[cfg(not(target_os = "android"))]
        {
            if !live::SUPPORTED || state.item.video_source().is_none() {
                live::stop(app);
                return Ok(message);
            }
            let video = self
                .prepare_video(state)
                .await
                .inspect_err(|_| live::stop(app))?;
            live::start(app, &video)?;
            Ok(message)
        }
    }

    /// Gets the wallpaper's video onto this device, from a paired device if it is a file
    /// that was shared by one.
    async fn prepare_video(&self, state: &ActiveWallpaperState) -> Result<PathBuf, String> {
        let source = state
            .item
            .video_for_platform(current_platform())
            .ok_or_else(|| "This wallpaper has no video.".to_string())?;
        if peer_files::is_peer_marker(source) {
            return self.files.get_video(state, self.app_handle.as_ref()).await;
        }
        live::prepare(
            &self.http_client,
            self.app_handle.as_ref(),
            &self.cache_dir,
            &state.item.id,
            source,
            None,
        )
        .await
    }

    pub async fn reconcile_with_peers(&self) {
        let (peers, current, my_id, auto_apply, default_target) = {
            let guard = self.inner.read().await;
            (
                guard.paired_peers.clone(),
                guard.active_wallpaper.clone(),
                guard.settings.device_id.clone(),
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
                Some((peer, Answer::read(resp).await))
            }));
        }

        // The newest usable state, and whether its file has to come from a paired device.
        let mut newest: Option<(ActiveWallpaperState, bool)> = None;
        let mut behind: Vec<PairedPeerRecord> = Vec::new();
        let mut responded_peers: Vec<PairedPeerRecord> = Vec::new();
        for task in tasks {
            let (peer, answer) = match task.await {
                Ok(Some((peer, Answer::Refused(by)))) => {
                    self.pairing_refused(&peer, by.as_deref(), None).await;
                    continue;
                }
                Ok(Some(answered)) => answered,
                _ => continue,
            };
            if let Answer::Accepted(body) = answer
                && let Ok(StateResponse {
                    ok: true,
                    active_wallpaper: maybe_state,
                    ..
                }) = serde_json::from_slice(&body)
            {
                self.pairing_works(&peer).await;
                let remote = maybe_state.map(|state| peer_files::received(state, &peer.device_id));
                // A device that missed our wallpaper is sent it, as it may not see us itself.
                if let Some(ours) = current.as_ref().filter(|ours| !ours.local_only)
                    && remote
                        .as_ref()
                        .is_none_or(|theirs| ours.is_newer_than(theirs))
                {
                    behind.push(peer.clone());
                }
                if let Some(remote) = remote
                    && remote.source_device_id != my_id
                    && newest
                        .as_ref()
                        .map(|(state, _)| state)
                        .or(current.as_ref())
                        .is_none_or(|best| remote.is_newer_than(best))
                {
                    match peer_files::check_incoming(&remote.item, current_platform()) {
                        Ok(on_peer) => newest = Some((remote, on_peer)),
                        Err(err) => log::warn!("Ignoring wallpaper from {}: {err}", peer.name),
                    }
                }
                responded_peers.push(peer);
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
                        needs_pairing: false,
                        online: true,
                        last_seen_ms: now_ms(),
                    });
            }
        }

        // A newer one is passed on once it is adopted.
        if newest.is_none()
            && let Some(ours) = &current
        {
            self.push(ours, behind, &AtomicUsize::new(0)).await;
        }

        if let Some((winner, true)) = newest {
            self.emit_snapshot().await;
            self.sync_peer_hosted_wallpaper(winner, auto_apply, default_target)
                .await;
        } else if let Some((winner, _)) = newest {
            {
                let mut guard = self.inner.write().await;
                if !peer_files::should_adopt(&guard, &winner) {
                    return;
                }
                guard.active_wallpaper = Some(winner.clone());
            }
            self.pass_on(&winner);
            self.persist().await;
            self.emit("wallpaper-synced", winner.clone());
            self.emit_snapshot().await;
            if auto_apply {
                self.apply_synced_wallpaper(winner, default_target).await;
            }
        } else {
            self.emit_snapshot().await;
        }
    }
}

/// What a paired device says to a request with its token.
enum Answer {
    Accepted(Vec<u8>),
    /// It does not know the token. Holds its device id, where it gives one.
    Refused(Option<String>),
    Failed,
}

impl Answer {
    async fn read(resp: reqwest::Response) -> Self {
        let status = resp.status();
        let body = resp.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
        if status.is_success() {
            Self::Accepted(body)
        } else if status == reqwest::StatusCode::UNAUTHORIZED {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            Self::Refused(body["deviceId"].as_str().map(String::from))
        } else {
            log::warn!("A paired device answered {status}");
            Self::Failed
        }
    }
}

fn peer_routes(runtime: AppRuntime) -> Router {
    let files = peer_files::file_routes(runtime.files.clone());
    Router::new()
        .route("/health", get(handle_health))
        .route("/state", get(handle_state))
        .route("/pair", post(handle_pair))
        .route("/sync", post(handle_sync))
        .route("/unpair", post(handle_unpair))
        .with_state(runtime.clone())
        .merge(files)
        .route_layer(middleware::from_fn_with_state(runtime, remember_address))
}

/// A paired device that calls is reachable where it calls from. Its address changes when it
/// joins another network, and discovery does not get through on every Wi-Fi.
async fn remember_address(State(rt): State<AppRuntime>, request: Request, next: Next) -> Response {
    let token = request
        .headers()
        .get("x-peer-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if let Some(ConnectInfo(addr)) = request.extensions().get::<ConnectInfo<SocketAddr>>() {
        rt.note_address(token, addr.ip().to_canonical().to_string())
            .await;
    }
    next.run(request).await
}

/// The address of a device that this one is most likely to reach. Devices also announce the
/// addresses of virtual networks, which only work on the device itself.
fn best_address(addresses: &[Ipv4Addr], own: &str, known: Option<&str>) -> Option<Ipv4Addr> {
    let own: Option<Ipv4Addr> = own.parse().ok();
    let near = |ip: &Ipv4Addr| own.is_some_and(|own| own.octets()[..3] == ip.octets()[..3]);
    let is_known = |ip: &Ipv4Addr| known.is_some_and(|known| known == ip.to_string());
    addresses
        .iter()
        .copied()
        .min_by_key(|ip| (!near(ip), !is_known(ip), *ip))
}

pub fn spawn_p2p_services(runtime: AppRuntime) {
    // 1. Start embedded Axum peer server
    let server_rt = runtime.clone();
    tauri::async_runtime::spawn(async move {
        let app = peer_routes(server_rt.clone());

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
                    let known = tauri::async_runtime::block_on(async {
                        let guard = mdns_rt.inner.read().await;
                        let peer = guard.paired_peers.iter().find(|p| p.device_id == remote_id);
                        peer.map(|p| p.host.clone())
                    });
                    let addresses: Vec<_> = info.get_addresses_v4().into_iter().collect();
                    let Some(ip) = best_address(&addresses, &detect_local_ipv4(), known.as_deref())
                    else {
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
                                    needs_pairing: false,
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

    // 3. Sync check soon after launch, then regularly
    let sync_rt = runtime;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        loop {
            sync_rt.reconcile_with_peers().await;
            tokio::time::sleep(RECONCILE_EVERY).await;
        }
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
    if !is_paired_token(&guard.paired_peers, token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(StateResponse {
                ok: false,
                active_wallpaper: None,
                device_id: Some(guard.settings.device_id.clone()),
            }),
        );
    }
    (
        StatusCode::OK,
        Json(StateResponse {
            ok: true,
            active_wallpaper: guard
                .active_wallpaper
                .as_ref()
                .filter(|w| !w.local_only)
                .map(peer_files::for_peers),
            device_id: Some(guard.settings.device_id.clone()),
        }),
    )
}

/// The other device ended the pairing.
async fn handle_unpair(State(rt): State<AppRuntime>, Json(req): Json<UnpairRequest>) -> StatusCode {
    let peer = {
        let mut guard = rt.inner.write().await;
        let record = guard
            .paired_peers
            .iter_mut()
            .find(|p| !p.token.is_empty() && constant_time_eq_str(&p.token, &req.token));
        let Some(record) = record else {
            return StatusCode::UNAUTHORIZED;
        };
        if std::mem::replace(&mut record.refused, true) {
            return StatusCode::OK;
        }
        record.clone()
    };
    rt.persist().await;
    rt.emit_snapshot().await;
    rt.report_pairing_lost(&peer, None, true);
    StatusCode::OK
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
            refused: false,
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
                needs_pairing: false,
                online: true,
                last_seen_ms: paired_at,
            },
        );
        guard.totp = generate_totp();
    }
    rt.persist().await;
    rt.emit_snapshot().await;

    // The new device may bring a newer wallpaper for the others. It first has to save the
    // token in this answer.
    let rt_sync = rt.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        rt_sync.reconcile_with_peers().await;
    });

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
    let my_id = rt.inner.read().await.settings.device_id.clone();
    let refuse = |code: StatusCode, error: &str| {
        (
            code,
            Json(serde_json::json!({ "ok": false, "error": error, "deviceId": my_id })),
        )
    };
    let (state, on_peer, is_newer, auto_apply, default_target) = {
        let mut guard = rt.inner.write().await;
        let matched_peer = if req.token.is_empty() {
            None
        } else {
            guard
                .paired_peers
                .iter()
                .find(|p| !p.token.is_empty() && constant_time_eq_str(&p.token, &req.token))
                .cloned()
        };
        let Some(peer) = matched_peer else {
            return refuse(StatusCode::UNAUTHORIZED, "Unauthorized peer token");
        };
        // The paired sender vouches for it; it may have been picked on a device further away.
        let state = peer_files::received(req.state, &peer.device_id);
        let on_peer = match peer_files::check_incoming(&state.item, current_platform()) {
            Ok(on_peer) => on_peer,
            Err(msg) => return refuse(StatusCode::BAD_REQUEST, &msg),
        };
        let newer = peer_files::should_adopt(&guard, &state);
        // A file still on another device is adopted only after it has been downloaded.
        if newer && !on_peer {
            guard.active_wallpaper = Some(state.clone());
        }
        (
            state,
            on_peer,
            newer,
            guard.settings.auto_apply,
            guard.settings.default_remote_target.clone(),
        )
    };

    if is_newer {
        // Respond immediately to the sender while downloading and applying in the background.
        let rt_bg = rt.clone();
        if on_peer {
            tauri::async_runtime::spawn(async move {
                rt_bg
                    .sync_peer_hosted_wallpaper(state, auto_apply, default_target)
                    .await;
            });
        } else {
            rt.emit("wallpaper-synced", state.clone());
            rt.pass_on(&state);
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
    }

    (
        StatusCode::OK,
        Json(serde_json::json!({ "ok": true, "applied": is_newer })),
    )
}

#[cfg(test)]
mod chain_tests;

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
    fn the_address_on_this_network_is_used() {
        let ips = |list: &[&str]| {
            list.iter()
                .map(|ip| ip.parse().unwrap())
                .collect::<Vec<_>>()
        };
        let pc = ips(&["10.10.10.1", "172.26.64.1", "192.168.1.4"]);
        let best = |own, known| best_address(&pc, own, known).unwrap().to_string();
        assert_eq!(best("192.168.1.16", None), "192.168.1.4");
        assert_eq!(best("192.168.1.16", Some("172.26.64.1")), "192.168.1.4");
        assert_eq!(best("192.168.7.2", Some("192.168.1.4")), "192.168.1.4");
        assert_eq!(best_address(&[], "192.168.1.16", None), None);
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
            now + 10 * 60_000
        );
        assert_eq!(
            clamp_remote_timestamp(i64::MAX, now),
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
