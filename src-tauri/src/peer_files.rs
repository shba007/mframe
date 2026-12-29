//! Syncing wallpapers whose image files live on one device's disk.
//!
//! Filesystem paths never leave the device. On the wire each one is replaced by a
//! marker, `mframe-peer:{timestamp}:{slot}`, and the receiver downloads that slot of
//! the sender's active wallpaper from the sender's peer server. The request names no
//! path: the server only looks the slot up in its own active wallpaper.
//!
//! A device passes on what it received, markers unchanged. It serves such a file from its
//! own download, or gets it first from the device it heard of the wallpaper from. So files
//! reach devices that are not paired with the one they are on.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use image::ImageFormat;
use tauri::AppHandle;
use tokio::sync::{Mutex, RwLock};
use tokio_util::io::ReaderStream;

use crate::models::{
    ActiveWallpaperState, PairedPeerRecord, WallpaperItem, current_platform, now_ms,
};
use crate::p2p::{RuntimeInner, clamp_remote_timestamp, format_peer_url, paired_with};
use crate::{live, wallpaper};

const PEER_SCHEME: &str = "mframe-peer:";

/// Which file field of a wallpaper item a marker stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slot {
    Default,
    Landscape,
    Portrait,
    Video,
    PortraitVideo,
    /// The picture and the video of one of the item's variations.
    Shape(usize),
    ShapeVideo(usize),
}

/// More shapes than this are not a wallpaper.
const MAX_SHAPES: usize = 32;

impl Slot {
    fn name(self) -> String {
        match self {
            Slot::Default => "default".to_string(),
            Slot::Landscape => "landscape".to_string(),
            Slot::Portrait => "portrait".to_string(),
            Slot::Video => "video".to_string(),
            Slot::PortraitVideo => "portrait-video".to_string(),
            Slot::Shape(n) => format!("shape-{n}"),
            Slot::ShapeVideo(n) => format!("shape-video-{n}"),
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "default" => Some(Slot::Default),
            "landscape" => Some(Slot::Landscape),
            "portrait" => Some(Slot::Portrait),
            "video" => Some(Slot::Video),
            "portrait-video" => Some(Slot::PortraitVideo),
            _ => {
                let number = |raw: &str| raw.parse().ok().filter(|n| *n < MAX_SHAPES);
                let rest = raw.strip_prefix("shape-")?;
                match rest.strip_prefix("video-") {
                    Some(n) => number(n).map(Slot::ShapeVideo),
                    None => number(rest).map(Slot::Shape),
                }
            }
        }
    }

    fn of(self, item: &WallpaperItem) -> Option<&str> {
        match self {
            Slot::Default => Some(item.url.as_str()),
            Slot::Landscape => item.variants.as_ref()?.landscape.as_deref(),
            Slot::Portrait => item.variants.as_ref()?.portrait.as_deref(),
            Slot::Video => item.video_source(),
            Slot::PortraitVideo => item.portrait_video_source(),
            Slot::Shape(n) => Some(item.variations.get(n)?.url.as_str()),
            Slot::ShapeVideo(n) => item.variations.get(n)?.video.as_deref(),
        }
    }

    fn is_video(self) -> bool {
        matches!(
            self,
            Slot::Video | Slot::PortraitVideo | Slot::ShapeVideo(_)
        )
    }

    /// Every slot of `item`.
    fn all(item: &WallpaperItem) -> impl Iterator<Item = Slot> {
        let shapes = 0..item.variations.len();
        SLOTS
            .into_iter()
            .chain(shapes.flat_map(|n| [Slot::Shape(n), Slot::ShapeVideo(n)]))
    }
}

/// The slots that every version of the app knows. They hold the best wide and tall version.
const SLOTS: [Slot; 5] = [
    Slot::Default,
    Slot::Landscape,
    Slot::Portrait,
    Slot::Video,
    Slot::PortraitVideo,
];
/// Counts the devices a file request went through.
const HOPS_HEADER: &str = "x-mframe-hops";
const MAX_HOPS: u8 = 8;

fn parse_marker(raw: &str) -> Option<(i64, Slot)> {
    let (version, slot) = raw.strip_prefix(PEER_SCHEME)?.split_once(':')?;
    Some((version.parse().ok()?, Slot::parse(slot)?))
}

/// The slot a marker stands for, or `None` when `url` is not a marker.
fn marker_slot(url: &str) -> Option<Slot> {
    parse_marker(url).map(|(_, slot)| slot)
}

pub fn is_peer_marker(url: &str) -> bool {
    parse_marker(url).is_some()
}

/// Whether a value means the same thing on every device.
fn is_portable_url(url: &str) -> bool {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    trimmed.is_empty()
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || trimmed.starts_with("/store/")
        || is_peer_marker(trimmed)
}

/// The copy of `state` that may be sent to peers: everything that is not portable
/// becomes a marker.
pub fn for_peers(state: &ActiveWallpaperState) -> ActiveWallpaperState {
    let mut wire = state.clone();
    wire.sync_id = Some(state.key());
    wire.via_device_id = None;
    wire.local_only = false;
    let mut replaced = false;
    let mut hide = |url: &mut String, slot: Slot| {
        if !is_portable_url(url) {
            *url = format!("{PEER_SCHEME}{}:{}", state.timestamp, slot.name());
            replaced = true;
        }
    };

    hide(&mut wire.item.url, Slot::Default);
    if let Some(variants) = &mut wire.item.variants {
        if let Some(url) = &mut variants.landscape {
            hide(url, Slot::Landscape);
        }
        if let Some(url) = &mut variants.portrait {
            hide(url, Slot::Portrait);
        }
    }
    if let Some(url) = &mut wire.item.video {
        hide(url, Slot::Video);
    }
    if let Some(url) = &mut wire.item.portrait_video {
        hide(url, Slot::PortraitVideo);
    }
    // A shape whose file one of the fields above has too is sent as that one.
    let item = &state.item;
    for (n, shape) in wire.item.variations.iter_mut().enumerate() {
        for own in [Slot::Shape(n), Slot::ShapeVideo(n)] {
            let Some(file) = own.of(item) else { continue };
            let mut known = SLOTS.into_iter().filter(|s| s.is_video() == own.is_video());
            let slot = known.find(|s| s.of(item) == Some(file)).unwrap_or(own);
            let url = if own.is_video() {
                shape.video.as_mut()
            } else {
                Some(&mut shape.url)
            };
            if let Some(url) = url {
                hide(url, slot);
            }
        }
    }
    // The checksum describes the file of the sender's platform, not necessarily ours.
    if replaced {
        wire.item.sha256 = None;
    }
    wire
}

/// Prepares a state that `peer_id` sent for use here.
pub fn received(mut state: ActiveWallpaperState, peer_id: &str) -> ActiveWallpaperState {
    // Before the clock correction, which is not the same on every device.
    state.sync_id = Some(state.key());
    state.timestamp = clamp_remote_timestamp(state.timestamp, now_ms());
    state.via_device_id = Some(peer_id.to_string());
    state.local_only = false;
    state.keep_private();
    state
}

/// Whether `state`, which a peer sent, should replace what is active here.
pub fn should_adopt(inner: &RuntimeInner, state: &ActiveWallpaperState) -> bool {
    // Picks made on this device are known here already.
    state.source_device_id != inner.settings.device_id
        && inner
            .active_wallpaper
            .as_ref()
            .is_none_or(|current| state.is_newer_than(current))
}

/// Validates an item received from a peer. Returns `true` when the image for
/// `platform` has to be downloaded from that peer.
pub fn check_incoming(item: &WallpaperItem, platform: &str) -> Result<bool, String> {
    if item.variations.len() > MAX_SHAPES {
        return Err("Peer sent too many versions.".to_string());
    }
    let has_local_path = Slot::all(item)
        .filter_map(|slot| slot.of(item))
        .any(|url| wallpaper::resolve_local_file_path(url).is_some());
    if has_local_path {
        return Err("Peer sent a local file path.".to_string());
    }

    // A marker stands for its own slot, or in a shape for one that holds the same file.
    let names_itself = |slot: Slot, value: &str| {
        marker_slot(value).is_some_and(|named| {
            named == slot
                || matches!(slot, Slot::Shape(_) | Slot::ShapeVideo(_))
                    && named.is_video() == slot.is_video()
                    && named.of(item) == Some(value)
        })
    };
    for slot in Slot::all(item) {
        let is_shape = matches!(slot, Slot::Shape(_));
        if let Some(url) = slot.of(item)
            && (slot.is_video() || is_shape)
            && !url.starts_with("/store/")
            && !names_itself(slot, url)
        {
            wallpaper::validate_remote_url(url)?;
        }
    }

    let url = item.resolve_url_for_platform(platform);
    if is_peer_marker(url) {
        return Ok(true);
    }
    if !url.trim().starts_with("/store/") {
        wallpaper::validate_remote_url(url)?;
    }
    Ok(false)
}

/// Where the file behind `marker` is served by the peer at `host:port`.
pub fn peer_file_url(marker: &str, host: &str, port: u16) -> Option<String> {
    let (version, slot) = parse_marker(marker)?;
    Some(format_peer_url(
        host,
        port,
        &format!("/wallpaper/active/{version}/{}", slot.name()),
    ))
}

/// Downloads the file of `state` and only then makes it the active wallpaper, so a
/// failed download leaves this device as it was. Returns `None` when `state` is no
/// longer the newest.
pub async fn fetch_then_adopt(
    inner: &RwLock<RuntimeInner>,
    state: &ActiveWallpaperState,
    download: impl Future<Output = Result<PathBuf, String>>,
) -> Result<Option<PathBuf>, String> {
    if !should_adopt(&*inner.read().await, state) {
        return Ok(None);
    }

    let path = download.await?;

    let mut guard = inner.write().await;
    if !should_adopt(&guard, state) {
        return Ok(None);
    }
    guard.adopt(state.clone());
    Ok(Some(path))
}

#[derive(Debug)]
enum Shared {
    /// A file of this device.
    Own(PathBuf),
    /// A file another device shared with this one.
    Relayed(Box<ActiveWallpaperState>),
}

/// The one file a peer may read for this request, or the status that refuses it.
fn shared_file(
    inner: &RuntimeInner,
    token: &str,
    version: &str,
    slot: Slot,
) -> Result<Shared, StatusCode> {
    let peer = paired_with(&inner.paired_peers, token).ok_or(StatusCode::UNAUTHORIZED)?;
    let version: i64 = version.parse().map_err(|_| StatusCode::NOT_FOUND)?;
    let active = inner
        .active_wallpaper
        .as_ref()
        .filter(|w| w.may_reach(&peer.device_id))
        .ok_or(StatusCode::NOT_FOUND)?;
    let value = slot.of(&active.item).ok_or(StatusCode::NOT_FOUND)?;
    // Local paths count only in what was picked on this device: a peer must not be able to
    // name a file here and then read it back.
    if active.source_device_id == inner.settings.device_id {
        return Some(value)
            .filter(|_| version == active.timestamp)
            .and_then(wallpaper::resolve_local_file_path)
            .map(Shared::Own)
            .ok_or(StatusCode::NOT_FOUND);
    }
    if parse_marker(value) == Some((version, slot)) {
        Ok(Shared::Relayed(Box::new(active.clone())))
    } else {
        Err(StatusCode::NOT_FOUND)
    }
}

/// What it takes to get files from paired devices.
#[derive(Clone)]
pub struct PeerFiles {
    pub inner: Arc<RwLock<RuntimeInner>>,
    pub client: reqwest::Client,
    pub cache_dir: PathBuf,
    /// One lock per file, so that nothing is downloaded twice at the same time.
    pub busy: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl PeerFiles {
    /// Returns this device's copy of a file that `state` names by a marker, downloading it
    /// if needed. `hops` is how many devices are already waiting for it.
    pub async fn get(
        &self,
        state: &ActiveWallpaperState,
        slot: Slot,
        hops: u8,
        progress: Option<&AppHandle>,
    ) -> Result<PathBuf, String> {
        let marker = slot
            .of(&state.item)
            .filter(|value| is_peer_marker(value))
            .ok_or_else(|| "Peer sent an unreadable file reference.".to_string())?;
        let name = wallpaper::cache_base_name(&state.item.id, marker);
        let lock = self
            .busy
            .lock()
            .await
            .entry(name.clone())
            .or_default()
            .clone();
        let result = {
            let _one_at_a_time = lock.lock().await;
            self.get_locked(state, slot, marker, hops, progress).await
        };
        drop(lock);
        self.busy
            .lock()
            .await
            .retain(|key, lock| *key != name || Arc::strong_count(lock) > 1);
        result
    }

    async fn get_locked(
        &self,
        state: &ActiveWallpaperState,
        slot: Slot,
        marker: &str,
        hops: u8,
        progress: Option<&AppHandle>,
    ) -> Result<PathBuf, String> {
        let id = &state.item.id;
        let cached = if slot.is_video() {
            live::cached(&self.cache_dir, id, marker).await
        } else {
            wallpaper::cached_image(&self.cache_dir, id, marker)
        };
        if let Some(file) = cached {
            return Ok(file);
        }
        if hops >= MAX_HOPS {
            return Err("The file is too many devices away.".to_string());
        }

        // The device that told us about it, else the one it was picked on.
        let sources: Vec<PairedPeerRecord> = {
            let inner = self.inner.read().await;
            let mut ids = vec![state.source_device_id.as_str()];
            if let Some(via) = state.via_device_id.as_deref()
                && via != ids[0]
            {
                ids.insert(0, via);
            }
            ids.iter()
                .filter_map(|id| inner.paired_peers.iter().find(|p| p.device_id == *id))
                .cloned()
                .collect()
        };
        let mut problem = "The device with this wallpaper is not paired.".to_string();
        for peer in sources {
            let Some(url) = peer_file_url(marker, &peer.host, peer.port) else {
                continue;
            };
            let request = self
                .client
                .get(url)
                .header("x-peer-token", &peer.token)
                .header(HOPS_HEADER, u16::from(hops) + 1);
            let result = if slot.is_video() {
                live::prepare(
                    &self.client,
                    progress,
                    &self.cache_dir,
                    id,
                    marker,
                    Some(request),
                )
                .await
            } else {
                wallpaper::download_from_peer(
                    request,
                    marker,
                    id,
                    &self.cache_dir,
                    progress,
                    &state.item.title,
                )
                .await
            };
            match result {
                Ok(file) => return Ok(file),
                Err(err) => problem = err,
            }
        }
        Err(problem)
    }

    /// The image for this device's screen. When it cannot be had any more, the wide or tall
    /// one, which other devices keep.
    pub async fn get_image(
        &self,
        state: &ActiveWallpaperState,
        progress: Option<&AppHandle>,
    ) -> Result<PathBuf, String> {
        let platform = current_platform();
        let item = &state.item;
        self.get_either(
            state,
            item.resolve_url_for_platform(platform),
            Some(item.basic_url(platform)),
            Slot::Default,
            progress,
        )
        .await
    }

    /// The video for this device's screen, by the same rule.
    pub async fn get_video(
        &self,
        state: &ActiveWallpaperState,
        progress: Option<&AppHandle>,
    ) -> Result<PathBuf, String> {
        let platform = current_platform();
        let item = &state.item;
        let best = item.video_for_platform(platform).unwrap_or_default();
        let basic = item.basic_video(platform);
        self.get_either(state, best, basic, Slot::Video, progress)
            .await
    }

    async fn get_either(
        &self,
        state: &ActiveWallpaperState,
        best: &str,
        basic: Option<&str>,
        unknown: Slot,
        progress: Option<&AppHandle>,
    ) -> Result<PathBuf, String> {
        let slot = marker_slot(best).unwrap_or(unknown);
        let result = self.get(state, slot, 0, progress).await;
        match (&result, basic.and_then(marker_slot)) {
            (Err(_), Some(other)) if other != slot => {
                self.get(state, other, 0, progress).await.or(result)
            }
            _ => result,
        }
    }

    /// Downloads the wide and tall files of `state`, also those this device does not show itself, so the
    /// next device can have them when the first one is gone.
    pub async fn get_all(&self, state: &ActiveWallpaperState) {
        for slot in SLOTS {
            if slot.of(&state.item).is_some_and(is_peer_marker)
                && let Err(err) = self.get(state, slot, 0, None).await
            {
                log::warn!(
                    "Could not keep the {} file for other devices: {err}",
                    slot.name()
                );
            }
        }
    }
}

async fn handle_wallpaper_file(
    State(files): State<PeerFiles>,
    Path((version, slot)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let slot = Slot::parse(&slot).ok_or(StatusCode::NOT_FOUND)?;
    let token = headers
        .get("x-peer-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let hops = headers
        .get(HOPS_HEADER)
        .and_then(|v| v.to_str().ok()?.parse().ok())
        .unwrap_or(0);
    let shared = shared_file(&*files.inner.read().await, token, &version, slot)?;
    let refuse = |err: String| {
        log::warn!("Could not share wallpaper file: {err}");
        StatusCode::NOT_FOUND
    };
    let path = match shared {
        Shared::Own(path) => path,
        Shared::Relayed(state) => files.get(&state, slot, hops, None).await.map_err(refuse)?,
    };

    // A registry can point anywhere on disk; only videos and images are handed out.
    if slot.is_video() {
        let extension = live::check_local(&path).await.map_err(refuse)?;
        let file = tokio::fs::File::open(&path)
            .await
            .map_err(|e| refuse(e.to_string()))?;
        let body = Body::from_stream(ReaderStream::new(file));
        let mime = format!("video/{extension}");
        return Ok(([(header::CONTENT_TYPE, mime)], body).into_response());
    }

    let bytes = wallpaper::read_local_file_limited(&path, wallpaper::MAX_WALLPAPER_BYTES)
        .await
        .map_err(refuse)?;
    let mime = match image::guess_format(&bytes) {
        Ok(ImageFormat::Png) => "image/png",
        Ok(ImageFormat::Jpeg) => "image/jpeg",
        Ok(ImageFormat::WebP) => "image/webp",
        _ => return Err(StatusCode::NOT_FOUND),
    };
    Ok(([(header::CONTENT_TYPE, mime)], bytes).into_response())
}

pub fn file_routes(files: PeerFiles) -> Router {
    Router::new()
        .route(
            "/wallpaper/active/{version}/{slot}",
            get(handle_wallpaper_file),
        )
        .with_state(files)
}

#[cfg(test)]
mod tests {
    use std::path::Path as FsPath;

    use super::*;
    use crate::models::{AppSettings, PairedPeerRecord, Variation, WallpaperVariants};
    use crate::p2p::generate_totp;

    const TOKEN: &str = "pairing-token";
    const TS: i64 = 1_700_000_000_000;

    /// A directory holding a landscape and a portrait image, removed on drop.
    struct Store {
        dir: PathBuf,
        landscape: String,
        portrait: String,
    }

    impl Store {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("mframe-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let write = |name: &str, width: u32, height: u32| {
                let path = dir.join(name);
                image::DynamicImage::new_rgb8(width, height)
                    .save(&path)
                    .unwrap();
                path.to_string_lossy().into_owned()
            };
            let landscape = write("wide.png", 16, 9);
            let portrait = write("tall.png", 9, 16);
            Self {
                dir,
                landscape,
                portrait,
            }
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn item(url: &str, landscape: &str, portrait: &str) -> WallpaperItem {
        WallpaperItem {
            id: "shore".to_string(),
            title: "Shore".to_string(),
            author: "Test".to_string(),
            resolution: "4K".to_string(),
            category: "Nature".to_string(),
            url: url.to_string(),
            orientation: None,
            variants: Some(WallpaperVariants {
                landscape: Some(landscape.to_string()),
                portrait: Some(portrait.to_string()),
            }),
            dimensions: None,
            tags: Vec::new(),
            palette: Vec::new(),
            sha256: Some("abc123".to_string()),
            video: None,
            portrait_video: None,
            variations: Vec::new(),
            default_choice: None,
        }
    }

    fn state(item: WallpaperItem) -> ActiveWallpaperState {
        ActiveWallpaperState {
            only_for: None,
            item,
            timestamp: TS,
            apply_at_ms: None,
            source_device_id: "pc".to_string(),
            source_device_name: "PC".to_string(),
            target: "all".to_string(),
            sync_id: None,
            via_device_id: None,
            local_only: false,
        }
    }

    fn local_state(store: &Store) -> ActiveWallpaperState {
        state(item(&store.landscape, &store.landscape, &store.portrait))
    }

    fn pc(active: ActiveWallpaperState) -> RuntimeInner {
        RuntimeInner {
            settings: AppSettings {
                device_id: "pc".to_string(),
                device_name: "PC".to_string(),
                registry_urls: Vec::new(),
                auto_apply: true,
                default_remote_target: "both".to_string(),
            },
            paired_peers: vec![PairedPeerRecord {
                refused: false,
                device_id: "phone".to_string(),
                name: "Phone".to_string(),
                platform: "android".to_string(),
                host: "127.0.0.1".to_string(),
                port: 1,
                token: TOKEN.to_string(),
                paired_at_ms: 0,
            }],
            discovered: Default::default(),
            active_wallpaper: Some(active),
            unapplied: None,
            server_problem: None,
            pairing_until: None,
            totp: generate_totp(),
        }
    }

    async fn serve(inner: RuntimeInner) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = file_routes(PeerFiles {
            inner: Arc::new(RwLock::new(inner)),
            client: reqwest::Client::new(),
            cache_dir: std::env::temp_dir().join("mframe-test-unused"),
            busy: Default::default(),
        });
        tokio::spawn(async move { axum::serve(listener, app).await });
        port
    }

    #[test]
    fn wire_state_carries_markers_instead_of_local_paths() {
        let store = Store::new();
        let wire = for_peers(&local_state(&store));

        assert_eq!(wire.item.url, format!("mframe-peer:{TS}:default"));
        let variants = wire.item.variants.as_ref().unwrap();
        assert_eq!(
            variants.landscape,
            Some(format!("mframe-peer:{TS}:landscape"))
        );
        assert_eq!(
            variants.portrait,
            Some(format!("mframe-peer:{TS}:portrait"))
        );
        assert_eq!(wire.item.sha256, None);
        let json = serde_json::to_string(&wire).unwrap();
        assert!(!json.contains("mframe-test-"), "path leaked: {json}");
    }

    #[test]
    fn wire_state_hides_every_path_form() {
        for path in [
            r"D:\walls\a.jpg",
            "D:/walls/a.jpg",
            r"\\nas\walls\a.jpg",
            "/storage/emulated/0/a.jpg",
            "file:///C:/walls/a.jpg",
            "\"C:\\walls\\a.jpg\"",
            "walls/a.jpg",
        ] {
            let wire = for_peers(&state(item(path, path, path)));
            assert!(is_peer_marker(&wire.item.url), "{path} was sent as is");
        }
    }

    #[test]
    fn wire_state_keeps_portable_urls_and_their_checksum() {
        let portable = state(item(
            "https://example.com/a.jpg",
            "/store/curated/a-wide.jpg",
            "",
        ));
        let wire = for_peers(&portable);
        assert_eq!(wire.item.url, portable.item.url);
        assert_eq!(
            wire.item.variants.unwrap().landscape.as_deref(),
            Some("/store/curated/a-wide.jpg")
        );
        assert_eq!(wire.item.sha256.as_deref(), Some("abc123"));
    }

    #[test]
    fn videos_travel_as_markers_and_paths_are_refused() {
        let url = "https://example.com/a.jpg";
        let mut local = item(url, url, url);
        local.video = Some(r"C:\\walls\\loop.mp4".to_string());
        assert!(check_incoming(&local, "windows").is_err());
        let wire = for_peers(&state(local)).item;
        assert_eq!(wire.video, Some(format!("mframe-peer:{TS}:video")));
        assert_eq!(check_incoming(&wire, "android"), Ok(false));

        // A video must not be fetched through an image's marker.
        let mut crossed = item(url, url, url);
        crossed.video = Some(format!("mframe-peer:{TS}:portrait"));
        assert!(check_incoming(&crossed, "android").is_err());

        let mut hosted = item(url, url, url);
        hosted.video = Some("https://example.com/loop.mp4".to_string());
        assert_eq!(check_incoming(&hosted, "windows"), Ok(false));
        assert_eq!(for_peers(&state(hosted.clone())).item.video, hosted.video);
    }

    #[test]
    fn phones_get_their_own_video_and_its_path_stays_here() {
        let url = "https://example.com/a.jpg";
        let mut local = item(url, url, url);
        local.video = Some(r"C:\walls\loop.mp4".to_string());
        local.portrait_video = Some(r"C:\walls\tall.mp4".to_string());
        let wire = for_peers(&state(local.clone())).item;
        let (wide, tall) = (
            format!("mframe-peer:{TS}:video"),
            format!("mframe-peer:{TS}:portrait-video"),
        );
        assert_eq!(wire.video_for_platform("windows"), Some(wide.as_str()));
        assert_eq!(wire.video_for_platform("android"), Some(tall.as_str()));
        assert_eq!(marker_slot(&tall), Some(Slot::PortraitVideo));
        assert_eq!(check_incoming(&wire, "android"), Ok(false));

        // A path or the other video's marker is refused.
        local.video = Some(wide.clone());
        assert!(check_incoming(&local, "windows").is_err());
        local.portrait_video = Some(wide.clone());
        assert!(check_incoming(&local, "android").is_err());

        // Devices that do not know the field drop it, and the phone plays the wide one.
        local.portrait_video = None;
        assert_eq!(local.video_for_platform("android"), Some(wide.as_str()));
        assert!(
            !serde_json::to_string(&local)
                .unwrap()
                .contains("portraitVideo")
        );
    }

    #[test]
    fn every_device_can_ask_for_the_shape_of_its_screen() {
        let shape = |aspect: &str, url: &str, video: &str| Variation {
            motion: "live".to_string(),
            style: "pixel".to_string(),
            aspect: aspect.to_string(),
            url: url.to_string(),
            video: Some(video.to_string()),
            ..Default::default()
        };
        let mut local = item(r"C:\w.png", r"C:\w.png", r"C:\t.png");
        local.video = Some(r"C:\w.mp4".to_string());
        local.portrait_video = Some(r"C:\t.mp4".to_string());
        local.variations = vec![
            shape("4:3", r"C:\s.png", r"C:\s.mp4"),
            shape("16:9", r"C:\w.png", r"C:\w.mp4"),
            shape("9:20", r"C:\t.png", r"C:\t.mp4"),
        ];
        let sent = state(local);
        let wire = for_peers(&sent);
        assert!(!serde_json::to_string(&wire).unwrap().contains("C:"));
        // Files that the older fields have too are not sent twice.
        let marker = |slot: &str| format!("mframe-peer:{TS}:{slot}");
        let names: Vec<_> = wire
            .item
            .variations
            .iter()
            .map(|v| (v.url.clone(), v.video.clone().unwrap()))
            .collect();
        assert_eq!(
            names,
            [
                (marker("shape-0"), marker("shape-video-0")),
                (marker("default"), marker("video")),
                (marker("portrait"), marker("portrait-video")),
            ]
        );
        assert_eq!(check_incoming(&wire.item, "ios"), Ok(true));
        // Passing it on changes nothing.
        let again = for_peers(&received(wire.clone(), "phone"));
        assert_eq!(again.item.variations[0].url, marker("shape-0"));
        assert_eq!(
            shared_file(&pc(sent), TOKEN, &TS.to_string(), Slot::ShapeVideo(7)).unwrap_err(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(Slot::parse("shape-video-2"), Some(Slot::ShapeVideo(2)));
        assert_eq!(Slot::parse("shape-99"), None);

        // Paths, crossed markers and too many shapes are refused.
        for (url, video) in [
            (r"C:\secret.png".to_string(), marker("video")),
            (marker("shape-0"), marker("portrait")),
            (marker("video"), marker("video")),
            (marker("shape-0"), "http://127.0.0.1/a.mp4".to_string()),
        ] {
            let mut bad = wire.item.clone();
            bad.variations[0].url = url;
            bad.variations[0].video = Some(video);
            assert!(check_incoming(&bad, "ios").is_err(), "{bad:?}");
        }
        let mut many = wire.item.clone();
        many.variations = vec![many.variations[1].clone(); 40];
        assert!(check_incoming(&many, "ios").is_err());
    }

    #[test]
    fn incoming_items_are_checked_per_platform() {
        let store = Store::new();
        let wire = for_peers(&local_state(&store));
        assert_eq!(check_incoming(&wire.item, "android"), Ok(true));
        assert_eq!(
            peer_file_url(
                wire.item.resolve_url_for_platform("android"),
                "192.168.1.5",
                47831
            ),
            Some(format!(
                "http://192.168.1.5:47831/wallpaper/active/{TS}/portrait"
            ))
        );

        let web = item("https://example.com/a.jpg", "", "");
        assert_eq!(check_incoming(&web, "android"), Ok(false));

        // A path in any field rejects the item, even if this platform would not use it.
        let smuggled = item("https://example.com/a.jpg", r"C:\secret.png", "");
        assert!(check_incoming(&smuggled, "android").is_err());
        assert!(check_incoming(&item("mframe-peer:1:../x", "", ""), "android").is_err());
        assert!(check_incoming(&item("http://127.0.0.1/a.jpg", "", ""), "android").is_err());
    }

    /// The file of this device that would be served.
    fn own_file(
        inner: &RuntimeInner,
        token: &str,
        version: &str,
        slot: Slot,
    ) -> Result<PathBuf, StatusCode> {
        match shared_file(inner, token, version, slot)? {
            Shared::Own(path) => Ok(path),
            Shared::Relayed(_) => panic!("not a file of this device"),
        }
    }

    #[test]
    fn only_paired_peers_read_the_active_files() {
        let store = Store::new();
        let inner = pc(local_state(&store));
        let ts = TS.to_string();

        assert_eq!(
            own_file(&inner, TOKEN, &ts, Slot::Portrait),
            Ok(FsPath::new(&store.portrait).to_path_buf())
        );
        for token in ["", "wrong", "pairing-tokeN"] {
            assert_eq!(
                own_file(&inner, token, &ts, Slot::Portrait),
                Err(StatusCode::UNAUTHORIZED)
            );
        }
        for (version, slot) in [
            ("1", Slot::Portrait),
            ("x", Slot::Portrait),
            (ts.as_str(), Slot::Video),
        ] {
            assert_eq!(
                own_file(&inner, TOKEN, version, slot),
                Err(StatusCode::NOT_FOUND)
            );
        }
        for name in ["other", r"C:\Windows\win.ini"] {
            assert_eq!(Slot::parse(name), None);
        }
    }

    #[test]
    fn files_named_by_a_peer_are_never_served() {
        let store = Store::new();
        let mut received = local_state(&store);
        received.source_device_id = "phone".to_string();

        assert_eq!(
            own_file(&pc(received), TOKEN, &TS.to_string(), Slot::Portrait),
            Err(StatusCode::NOT_FOUND)
        );
    }

    #[tokio::test]
    async fn phone_downloads_its_variant_from_the_pc() {
        let store = Store::new();
        let port = serve(pc(local_state(&store))).await;
        let wire = for_peers(&local_state(&store));
        let marker = wire.item.resolve_url_for_platform("android");
        let url = peer_file_url(marker, "127.0.0.1", port).unwrap();
        let client = reqwest::Client::new();
        let cache = store.dir.join("phone-cache");
        let download = async |token: &str| {
            wallpaper::download_from_peer(
                client.get(&url).header("x-peer-token", token),
                marker,
                "shore",
                &cache,
                None,
                "Shore",
            )
            .await
        };

        assert!(download("wrong").await.is_err());
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);

        let path = download(TOKEN).await.unwrap();
        assert_eq!(
            std::fs::read(path).unwrap(),
            std::fs::read(&store.portrait).unwrap()
        );
    }

    #[tokio::test]
    async fn only_real_videos_are_served_as_videos() {
        let store = Store::new();
        let video = store.dir.join("loop.mp4");
        let mut active = local_state(&store);
        active.item.video = Some(video.to_string_lossy().into_owned());
        let port = serve(pc(active)).await;
        let get = async |token: &str| {
            reqwest::Client::new()
                .get(format!(
                    "http://127.0.0.1:{port}/wallpaper/active/{TS}/video"
                ))
                .header("x-peer-token", token)
                .send()
                .await
                .unwrap()
        };

        std::fs::write(&video, "not a video at all").unwrap();
        assert_eq!(get(TOKEN).await.status().as_u16(), 404);

        let mut content = b"\0\0\0\x20ftypisom".to_vec();
        content.resize(300_000, 7);
        std::fs::write(&video, &content).unwrap();
        assert_eq!(get("wrong").await.status().as_u16(), 401);
        let served = get(TOKEN).await;
        assert_eq!(served.headers()["content-type"], "video/mp4");
        assert_eq!(served.bytes().await.unwrap(), content);
    }

    #[tokio::test]
    async fn files_that_are_not_images_are_not_served() {
        let store = Store::new();
        std::fs::write(&store.portrait, "not an image").unwrap();
        let port = serve(pc(local_state(&store))).await;
        let url = format!("http://127.0.0.1:{port}/wallpaper/active/{TS}/portrait");

        let resp = reqwest::Client::new()
            .get(url)
            .header("x-peer-token", TOKEN)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 404);
    }

    #[tokio::test]
    async fn wallpaper_is_adopted_only_once_its_file_arrived() {
        let mut older = state(item("https://example.com/old.jpg", "", ""));
        older.timestamp = TS - 1;
        let inner = RwLock::new(pc(older));
        let mut incoming = state(item("https://example.com/new.jpg", "", ""));
        incoming.source_device_id = "phone".to_string();
        let active_ts = async || {
            inner
                .read()
                .await
                .active_wallpaper
                .as_ref()
                .unwrap()
                .timestamp
        };

        let failed =
            fetch_then_adopt(&inner, &incoming, async { Err("offline".to_string()) }).await;
        assert!(failed.is_err());
        assert_eq!(active_ts().await, TS - 1);

        let overtaken = fetch_then_adopt(&inner, &incoming, async {
            inner
                .write()
                .await
                .active_wallpaper
                .as_mut()
                .unwrap()
                .timestamp = TS + 1;
            Ok(PathBuf::from("late.png"))
        })
        .await;
        assert_eq!(overtaken, Ok(None));
        assert_eq!(active_ts().await, TS + 1);

        inner.write().await.active_wallpaper = None;
        let adopted =
            fetch_then_adopt(&inner, &incoming, async { Ok(PathBuf::from("a.png")) }).await;
        assert_eq!(adopted, Ok(Some(PathBuf::from("a.png"))));
        assert_eq!(active_ts().await, TS);
    }
}
