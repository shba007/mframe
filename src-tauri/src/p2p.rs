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
    ActiveWallpaperState, AppSettings, AppSnapshot, CheckReport, Delivery, DiscoveredPeer, Outcome,
    PairRequest, PairResponse, PairedPeerRecord, PairingLost, PersistedState, StateResponse,
    SyncRequest, SyncResult, UnpairRequest, WallpaperItem, WallpaperProgress, current_platform,
    now_ms,
};
use crate::peer_files::PeerFiles;
use crate::{collections, peer_files, wallpaper};

pub const DEFAULT_PORT: u16 = 47831;
pub const SERVICE_TYPE: &str = "_mframe._tcp.local.";

/// How often paired devices compare notes, so one that was offline catches up.
const RECONCILE_EVERY: Duration = Duration::from_secs(120);

/// What this version understands. 2: `only_for`. Versions before it do not say.
pub const PROTOCOL: u32 = 2;
const PROTOCOL_HEADER: &str = "x-mframe-protocol";

/// How long to wait before trying a wallpaper again that did not get on the screen. Doubles
/// every time, up to the second one.
const RETRY_AFTER: Duration = Duration::from_secs(110);
const RETRY_AT_MOST: Duration = Duration::from_secs(30 * 60);
/// After this many tries only opening the app or "Sync now" tries again.
const RETRY_TIMES: u32 = 8;

/// How long pairing stays possible after the devices page said it is open.
const PAIRING_GRACE: Duration = Duration::from_secs(60);
/// Wrong codes from all addresses together, within `PAIR_WINDOW`.
const PAIR_MAX_FAILURES_OVERALL: usize = 20;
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
    /// When the wrong codes came in, whoever sent them.
    overall: Vec<Instant>,
}

impl PairRateLimiter {
    pub fn check_allowed(&mut self, ip: IpAddr, now: Instant) -> bool {
        self.overall
            .retain(|at| now.duration_since(*at) < PAIR_WINDOW);
        if self.overall.len() >= PAIR_MAX_FAILURES_OVERALL {
            return false;
        }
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
        self.overall.push(now);
        // Addresses that were quiet for a while need no entry.
        self.entries
            .retain(|_, entry| now.duration_since(entry.window_start) < PAIR_WINDOW + PAIR_LOCKOUT);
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
    /// When to try the wallpaper again that is not on the screen yet.
    pub retry: Arc<Mutex<Option<Retry>>>,
    /// How many wallpapers are being fetched or put on the screen right now.
    pub applying: Arc<AtomicUsize>,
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
    /// See `PersistedState`.
    pub unapplied: Option<String>,
    /// Why other devices cannot reach this one, if they cannot.
    pub server_problem: Option<String>,
    /// Other devices can pair until then.
    pub pairing_until: Option<Instant>,
    pub totp: Totp,
}

impl RuntimeInner {
    /// Makes a wallpaper from another device the active one. It stays `unapplied` until it is
    /// on the screen, so that a failure on the way there is not the end of it.
    pub fn adopt(&mut self, state: ActiveWallpaperState) {
        self.unapplied = self.settings.auto_apply.then(|| state.key());
        self.active_wallpaper = Some(state);
    }
}

#[derive(Debug, Clone)]
pub struct Retry {
    key: String,
    tries: u32,
    at: Instant,
}

impl Retry {
    /// The next one after `last` for the wallpaper with this key.
    fn after(last: Option<&Self>, key: String, now: Instant) -> Self {
        let tries = last.filter(|r| r.key == key).map_or(0, |r| r.tries) + 1;
        let wait = RETRY_AFTER * 2u32.pow((tries - 1).min(10));
        Self {
            key,
            tries,
            at: now + wait.min(RETRY_AT_MOST),
        }
    }

    fn is_due(&self, now: Instant) -> bool {
        self.tries < RETRY_TIMES && now >= self.at
    }
}

/// Counts in `applying` for as long as it lives.
struct Busy(Arc<AtomicUsize>);

impl Busy {
    fn new(count: &Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self(count.clone())
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// A line for the log file, which must not name what someone looks at: no titles, addresses or
/// paths. Those are quoted, or hold a slash.
pub fn loggable(message: &str) -> String {
    let message = match (message.find('\''), message.rfind('\'')) {
        (Some(from), Some(to)) if from < to => {
            format!("{}'…'{}", &message[..from], &message[to + 1..])
        }
        _ => message.to_string(),
    };
    let hide = |word: &str| {
        if word.contains(['/', '\\']) {
            "…".to_string()
        } else {
            word.to_string()
        }
    };
    message.split(' ').map(hide).collect::<Vec<_>>().join(" ")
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

/// The paired device that has this token.
pub fn paired_with<'a>(peers: &'a [PairedPeerRecord], token: &str) -> Option<&'a PairedPeerRecord> {
    peers
        .iter()
        .find(|p| !token.is_empty() && constant_time_eq_str(&p.token, token))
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
                if let Some(active) = &mut parsed.active_wallpaper {
                    active.keep_private();
                }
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
        unapplied: None,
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
                unapplied: guard.unapplied.clone(),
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
            server_problem: guard.server_problem.clone(),
        }
    }

    pub async fn emit_snapshot(&self) {
        let snap = self.snapshot().await;
        self.emit("app-snapshot-updated", snap);
    }

    /// Makes a wallpaper chosen on this device the active one. A private one is for the devices
    /// that are paired now, and goes no further.
    pub async fn pick(
        &self,
        item: WallpaperItem,
        target: String,
        sync_to_peers: bool,
        private: bool,
    ) -> ActiveWallpaperState {
        self.sync_gen.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.inner.write().await;
        // Always later than the wallpaper it replaces, which may be from a device whose clock
        // is ahead. Otherwise the others would take this pick for an old one.
        let replaced = guard.active_wallpaper.as_ref().map_or(0, |w| w.timestamp);
        let timestamp = now_ms().max(replaced + 1);
        // When syncing, all screens change at one shared moment.
        let shared_moment = sync_to_peers && !guard.paired_peers.is_empty();
        let ids = guard.paired_peers.iter().map(|p| p.device_id.clone());
        let only_for = (private || item.looks_private()).then(|| ids.collect());
        let active = ActiveWallpaperState {
            only_for,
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
        guard.unapplied = None;
        active
    }

    /// Sends a wallpaper to the paired devices that do not have it yet: all of them for a pick
    /// made here, all but the sender for one that came from another device. That way it gets
    /// from A through B to C. Devices that have it already ignore it, so it cannot circle.
    /// Returns what became of it on each device.
    pub async fn broadcast_wallpaper(&self, state: ActiveWallpaperState) -> Vec<Delivery> {
        let peers: Vec<_> = {
            let guard = self.inner.read().await;
            let knows = |id: &str| {
                id == state.source_device_id || Some(id) == state.via_device_id.as_deref()
            };
            guard
                .paired_peers
                .iter()
                .filter(|p| !knows(&p.device_id) && state.may_reach(&p.device_id))
                .cloned()
                .collect()
        };
        if peers.is_empty() {
            return Vec::new();
        }
        if state.source_device_id != self.inner.read().await.settings.device_id {
            let files = self.files.clone();
            let state = state.clone();
            tauri::async_runtime::spawn(async move { files.get_all(&state).await });
        }

        self.push(&state, peers, false).await
    }

    async fn push(
        &self,
        state: &ActiveWallpaperState,
        peers: Vec<PairedPeerRecord>,
        catch_up: bool,
    ) -> Vec<Delivery> {
        let picked_here = state.source_device_id == self.inner.read().await.settings.device_id;
        let missed = picked_here.then(|| state.item.title.clone());
        let state = peer_files::for_peers(state);

        // Fan out to all paired devices concurrently instead of sequentially.
        let mut tasks = Vec::with_capacity(peers.len());
        for peer in peers {
            let client = self.http_client.clone();
            let req_state = state.clone();
            tasks.push(tauri::async_runtime::spawn(async move {
                // An older version would pass a private wallpaper on.
                if req_state.only_for.is_some() {
                    match ask_state(&client, &peer).await {
                        Answer::Accepted(body) if protocol_of(&body) < PROTOCOL => {
                            return (peer, Answer::Failed(0));
                        }
                        Answer::Accepted(_) => {}
                        other => return (peer, other),
                    }
                }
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
                    Ok(resp) => (peer, Answer::read(resp).await),
                    Err(err) => {
                        log::warn!("{} did not take the wallpaper: {err}", peer.name);
                        (peer, Answer::Silent)
                    }
                }
            }));
        }

        let mut devices = Vec::new();
        for task in tasks {
            let Ok((peer, answer)) = task.await else {
                continue;
            };
            let outcome = match answer {
                Answer::Accepted(_) => {
                    self.pairing_works(&peer).await;
                    Outcome::Synced
                }
                Answer::Refused(by) => {
                    self.pairing_refused(&peer, by.as_deref(), missed.clone())
                        .await;
                    Outcome::NeedsPairing
                }
                Answer::Failed(protocol) if protocol < PROTOCOL => Outcome::NeedsUpdate,
                Answer::Failed(_) => Outcome::Failed,
                Answer::Silent => Outcome::Offline,
            };
            self.set_online(&peer.device_id, outcome != Outcome::Offline)
                .await;
            devices.push(Delivery {
                device_id: peer.device_id,
                name: peer.name,
                outcome,
            });
        }
        if let Some(title) = missed.filter(|_| !devices.is_empty()) {
            self.emit(
                "sync-result",
                SyncResult {
                    title,
                    catch_up,
                    devices: devices.clone(),
                },
            );
        }
        devices
    }

    /// Shows whether a device answers. Discovery alone takes over an hour to notice that one
    /// has left without saying so.
    async fn set_online(&self, device_id: &str, online: bool) {
        {
            let mut guard = self.inner.write().await;
            let Some(peer) = guard
                .discovered
                .get_mut(device_id)
                .filter(|peer| peer.online != online)
            else {
                return;
            };
            peer.online = online;
        }
        self.emit_snapshot().await;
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
            rt.broadcast_wallpaper(state).await;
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
        let _busy = Busy::new(&self.applying);
        let my_gen = self.sync_gen.fetch_add(1, Ordering::Relaxed) + 1;
        // Bail early before downloading if a newer wallpaper has already won.
        if self.is_outdated(&state).await {
            return;
        }

        let target_url = state
            .item
            .resolve_url_for_platform(current_platform())
            .to_string();
        // A bundled picture is read through the app; for the others it only shows progress.
        let is_quiet = self.is_known_failure(&state).await && !target_url.starts_with("/store/");
        let path = match wallpaper::download_and_prepare(
            &self.http_client,
            &target_url,
            &state.item.id,
            state.item.sha256.as_deref(),
            &self.cache_dir,
            self.app_handle.as_ref().filter(|_| !is_quiet),
            &state.item.title,
        )
        .await
        {
            Ok(p) => p,
            Err(err) => {
                self.report_download_failure(&state, &err).await;
                self.try_again_later(&state).await;
                return;
            }
        };

        self.apply_downloaded_wallpaper(state, path, default_target, my_gen)
            .await;
    }

    /// Tries the active wallpaper again if it did not get on the screen: once its waiting time
    /// is over, or right away if the user asks.
    pub async fn retry_unapplied(&self, right_away: bool) {
        if self.applying.load(Ordering::Relaxed) > 0 {
            return;
        }
        let (state, target) = {
            let guard = self.inner.read().await;
            let Some(state) = guard.active_wallpaper.as_ref().filter(|active| {
                guard.settings.auto_apply && guard.unapplied.as_ref() == Some(&active.key())
            }) else {
                return;
            };
            (state.clone(), guard.settings.default_remote_target.clone())
        };
        let is_early = self
            .retry
            .lock()
            .await
            .as_ref()
            .is_some_and(|retry| retry.key == state.key() && !retry.is_due(Instant::now()));
        if is_early && !right_away {
            return;
        }
        if !peer_files::check_incoming(&state.item, current_platform()).unwrap_or(false) {
            return self.apply_synced_wallpaper(state, target).await;
        }
        let _busy = Busy::new(&self.applying);
        let my_gen = self.sync_gen.fetch_add(1, Ordering::Relaxed) + 1;
        match self.files.get_image(&state, None).await {
            Ok(path) => {
                self.apply_downloaded_wallpaper(state, path, target, my_gen)
                    .await
            }
            Err(err) => {
                self.report_download_failure(&state, &err).await;
                self.try_again_later(&state).await;
            }
        }
    }

    async fn try_again_later(&self, state: &ActiveWallpaperState) {
        let mut retry = self.retry.lock().await;
        *retry = Some(Retry::after(retry.as_ref(), state.key(), Instant::now()));
    }

    async fn is_known_failure(&self, state: &ActiveWallpaperState) -> bool {
        self.failed_sync.lock().await.as_ref() == Some(&state.key())
    }

    /// It is on the screen, so it needs no more tries.
    async fn note_applied(&self, state: &ActiveWallpaperState) {
        let key = Some(state.key());
        {
            let mut guard = self.inner.write().await;
            if guard.unapplied != key {
                return;
            }
            guard.unapplied = None;
        }
        self.failed_sync
            .lock()
            .await
            .take_if(|k| Some(&*k) == key.as_ref());
        *self.retry.lock().await = None;
        self.persist().await;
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
                stage: "Download failed · trying again later".to_string(),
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
            let is_quiet = self.is_known_failure(&state).await;
            let progress = self.app_handle.as_ref().filter(|_| auto_apply && !is_quiet);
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
        let _busy = Busy::new(&self.applying);
        let is_quiet = self.is_known_failure(&state).await;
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
            if remaining > 0 && !is_quiet {
                self.emit(
                    "wallpaper-progress",
                    WallpaperProgress {
                        id: Some(state.item.id.clone()),
                        title: state.item.title.clone(),
                        stage: "Ready · syncing moment...".to_string(),
                        progress: 82,
                    },
                );
            }
            if remaining > 0 {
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

        if !is_quiet {
            self.emit(
                "wallpaper-progress",
                WallpaperProgress {
                    id: Some(state.item.id.clone()),
                    title: state.item.title.clone(),
                    stage: "Applying synced wallpaper...".to_string(),
                    progress: 88,
                },
            );
        }
        let stage = match self.show(&state, path, &default_target).await {
            Ok(_) => {
                self.note_applied(&state).await;
                "Synced wallpaper applied"
            }
            Err(err) => {
                log::error!("Failed to apply synced wallpaper: {err}");
                self.try_again_later(&state).await;
                // Reported once; after that only success is news.
                if self.failed_sync.lock().await.replace(state.key()) == Some(state.key()) {
                    return;
                }
                "Could not set it · trying again later"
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

    /// Compares notes with all paired devices, and says which of them answered.
    pub async fn reconcile_with_peers(&self) -> CheckReport {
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
                let answer = ask_state(&client, &peer).await;
                (peer, answer)
            }));
        }

        // The newest usable state, and whether its file has to come from a paired device.
        let mut newest: Option<(ActiveWallpaperState, bool)> = None;
        let mut behind: Vec<PairedPeerRecord> = Vec::new();
        let mut responded_peers: Vec<PairedPeerRecord> = Vec::new();
        let mut report = CheckReport::default();
        for task in tasks {
            let (peer, answer) = match task.await {
                Ok((peer, Answer::Refused(by))) => {
                    self.pairing_refused(&peer, by.as_deref(), None).await;
                    continue;
                }
                Ok((peer, Answer::Silent)) => {
                    self.set_online(&peer.device_id, false).await;
                    report.silent.push(peer.name);
                    continue;
                }
                Ok(answered) => answered,
                Err(_) => continue,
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
                if let Some(ours) = current
                    .as_ref()
                    .filter(|ours| ours.may_reach(&peer.device_id))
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
                report.answered.push(peer.name.clone());
                responded_peers.push(peer);
            } else {
                report.silent.push(peer.name);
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
            self.push(ours, behind, true).await;
        }

        if let Some((winner, true)) = newest {
            self.emit_snapshot().await;
            self.sync_peer_hosted_wallpaper(winner, auto_apply, default_target)
                .await;
        } else if let Some((winner, _)) = newest {
            {
                let mut guard = self.inner.write().await;
                if !peer_files::should_adopt(&guard, &winner) {
                    return report;
                }
                guard.adopt(winner.clone());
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
        report
    }

    /// Announces this device again, for those that missed it while it was away.
    pub async fn announce(&self) {
        let name = self.inner.read().await.settings.device_name.clone();
        let _ = self.mdns_name_tx.send(name);
    }

    /// Lets other devices pair for a while. The devices page calls it as long as it is open.
    pub async fn keep_pairing_open(&self) {
        self.inner.write().await.pairing_until = Some(Instant::now() + PAIRING_GRACE);
    }

    /// Returns whether that is news.
    async fn set_server_problem(&self, problem: Option<String>) -> bool {
        {
            let mut guard = self.inner.write().await;
            if guard.server_problem == problem {
                return false;
            }
            guard.server_problem = problem;
        }
        self.emit_snapshot().await;
        true
    }
}

/// What a paired device says to a request with its token.
enum Answer {
    Accepted(Vec<u8>),
    /// It does not know the token. Holds its device id, where it gives one.
    Refused(Option<String>),
    /// It answered, but could not do it. Holds the protocol it speaks.
    Failed(u32),
    /// It could not be reached.
    Silent,
}

/// The protocol a device names in an answer, 0 if it does not.
fn protocol_of(body: &[u8]) -> u32 {
    let body: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    body["protocol"].as_u64().unwrap_or(0) as u32
}

/// Asks a paired device for its wallpaper.
async fn ask_state(client: &reqwest::Client, peer: &PairedPeerRecord) -> Answer {
    let sent = client
        .get(format_peer_url(&peer.host, peer.port, "/state"))
        .timeout(Duration::from_secs(3))
        .header("x-peer-token", &peer.token)
        .header(PROTOCOL_HEADER, PROTOCOL)
        .send()
        .await;
    match sent {
        Ok(resp) => Answer::read(resp).await,
        Err(_) => Answer::Silent,
    }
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
            Self::Failed(protocol_of(&body))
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

/// Answers other devices. When the port is taken it says so, and tries again until it is free.
async fn serve_peers(rt: AppRuntime, try_every: Duration) {
    let addr = SocketAddr::from(([0, 0, 0, 0], rt.port));
    loop {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                log::info!("Listening on port {}", rt.port);
                rt.set_server_problem(None).await;
                let app = peer_routes(rt.clone());
                let _ = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await;
            }
            Err(err) => {
                let port = rt.port;
                let problem = if err.kind() == std::io::ErrorKind::AddrInUse {
                    format!(
                        "Another program uses port {port}, which MFrame needs. Close that program; \
                         MFrame tries again by itself."
                    )
                } else {
                    format!(
                        "The system does not let MFrame use port {port}. MFrame tries again by \
                         itself; restarting this device can help."
                    )
                };
                // Once, not at every try: the log is small.
                if rt.set_server_problem(Some(problem)).await {
                    log::error!("Cannot listen on port {port}: {err}");
                }
            }
        }
        tokio::time::sleep(try_every).await;
    }
}

pub fn spawn_p2p_services(runtime: AppRuntime) {
    // 1. Start embedded Axum peer server
    tauri::async_runtime::spawn(serve_peers(runtime.clone(), Duration::from_secs(15)));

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
            sync_rt.retry_unapplied(false).await;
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
    let protocol: u32 = headers
        .get(PROTOCOL_HEADER)
        .and_then(|v| v.to_str().ok()?.parse().ok())
        .unwrap_or(0);
    let guard = rt.inner.read().await;
    let Some(peer) = paired_with(&guard.paired_peers, token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(StateResponse {
                ok: false,
                active_wallpaper: None,
                device_id: Some(guard.settings.device_id.clone()),
                protocol: PROTOCOL,
            }),
        );
    };
    (
        StatusCode::OK,
        Json(StateResponse {
            ok: true,
            active_wallpaper: guard
                .active_wallpaper
                .as_ref()
                .filter(|w| w.may_reach(&peer.device_id))
                // An older version would pass a private one on.
                .filter(|w| w.only_for.is_none() || protocol >= PROTOCOL)
                .map(peer_files::for_peers),
            device_id: Some(guard.settings.device_id.clone()),
            protocol: PROTOCOL,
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
    let (my_id, my_name, is_open) = {
        let g = rt.inner.read().await;
        (
            g.settings.device_id.clone(),
            g.settings.device_name.clone(),
            g.pairing_until.is_some_and(|until| Instant::now() < until),
        )
    };
    let refuse = |code: StatusCode, message: String| {
        (
            code,
            Json(PairResponse {
                ok: false,
                message,
                token: None,
                device_id: my_id.clone(),
                name: my_name.clone(),
                platform: current_platform().to_string(),
            }),
        )
    };
    if req.device_id.trim().is_empty() || req.port == 0 {
        return refuse(
            StatusCode::BAD_REQUEST,
            "Invalid peer device metadata.".to_string(),
        );
    }
    // The code is only shown on the devices page, so nobody can have a use for it elsewhere.
    if !is_open {
        return refuse(
            StatusCode::FORBIDDEN,
            format!(
                "Open Devices in MFrame on {my_name}, then try again with the code shown there."
            ),
        );
    }

    {
        // Held until the code is checked, so that guesses cannot overtake the count.
        let mut limiter = rt.pair_limiter.lock().await;
        if !limiter.check_allowed(peer_ip, Instant::now()) {
            return refuse(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many wrong codes. Wait a minute and try again.".to_string(),
            );
        }
        let mut guard = rt.inner.write().await;
        if !verify_totp_pin(&guard.totp, &req.pin) {
            limiter.record_failure(peer_ip, Instant::now());
            return refuse(
                StatusCode::FORBIDDEN,
                format!("Wrong or expired code. Enter the one {my_name} shows now."),
            );
        }
        limiter.record_success(peer_ip);
        // Every code works once.
        guard.totp = generate_totp();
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
            Json(serde_json::json!({
                "ok": false, "error": error, "deviceId": my_id, "protocol": PROTOCOL
            })),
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
            guard.adopt(state.clone());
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
        Json(serde_json::json!({ "ok": true, "applied": is_newer, "protocol": PROTOCOL })),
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
