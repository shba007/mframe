use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperVariants {
    #[serde(default)]
    pub landscape: Option<String>,
    #[serde(default)]
    pub portrait: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperItem {
    pub id: String,
    pub title: String,
    pub author: String,
    pub resolution: String,
    pub category: String,
    pub url: String,
    #[serde(default)]
    pub orientation: Option<String>,
    #[serde(default)]
    pub variants: Option<WallpaperVariants>,
    #[serde(default)]
    pub dimensions: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub palette: Vec<String>,
    #[serde(default)]
    pub sha256: Option<String>,
    /// A looping MP4 or WebM shown in place of the still image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video: Option<String>,
    /// The same loop composed for a phone's screen. Phones play `video` without it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub portrait_video: Option<String>,
}

fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

impl WallpaperItem {
    pub fn video_source(&self) -> Option<&str> {
        filled(&self.video)
    }

    pub fn portrait_video_source(&self) -> Option<&str> {
        filled(&self.portrait_video)
    }

    /// The video that `platform` plays. Only an item with a `video` is a live wallpaper.
    pub fn video_for_platform(&self, platform: &str) -> Option<&str> {
        let video = self.video_source()?;
        if matches!(platform, "android" | "ios") {
            return Some(self.portrait_video_source().unwrap_or(video));
        }
        Some(video)
    }
}

impl WallpaperItem {
    /// Picks the best image URL for the given OS platform (`android`/`ios` → portrait,
    /// desktop → landscape), falling back to `self.url`.
    pub fn resolve_url_for_platform(&self, platform: &str) -> &str {
        if let Some(variants) = &self.variants {
            let preferred = if matches!(platform, "android" | "ios") {
                variants.portrait.as_deref()
            } else {
                variants.landscape.as_deref()
            };
            if let Some(url) = preferred.map(str::trim).filter(|s| !s.is_empty()) {
                return url;
            }
        }
        self.url.as_str()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperRegistry {
    pub version: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub updated_at: String,
    pub items: Vec<WallpaperItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveWallpaperState {
    pub item: WallpaperItem,
    /// Unix timestamp in milliseconds used for last-write-wins conflict resolution.
    pub timestamp: i64,
    /// Optional synchronized Unix timestamp (ms) when all devices should apply simultaneously.
    #[serde(default)]
    pub apply_at_ms: Option<i64>,
    pub source_device_id: String,
    pub source_device_name: String,
    pub target: String,
    /// Names this pick on every device it reaches, so it is adopted and passed on once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_id: Option<String>,
    /// The paired device this came from. In a chain that is not the device it was picked on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_device_id: Option<String>,
    /// Picked for this device alone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub local_only: bool,
}

impl ActiveWallpaperState {
    pub fn key(&self) -> String {
        self.sync_id
            .clone()
            .unwrap_or_else(|| format!("{}:{}", self.source_device_id, self.timestamp))
    }

    /// The same order on every device, also for two picks in the same millisecond, so all
    /// of them settle on one wallpaper.
    pub fn is_newer_than(&self, other: &Self) -> bool {
        let (mine, theirs) = (self.key(), other.key());
        mine != theirs && (self.timestamp, mine) > (other.timestamp, theirs)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPeer {
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub host: String,
    pub port: u16,
    pub paired: bool,
    pub online: bool,
    pub last_seen_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPeerRecord {
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub host: String,
    pub port: u16,
    pub token: String,
    pub paired_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub device_id: String,
    pub device_name: String,
    #[serde(default = "default_registry_urls")]
    pub registry_urls: Vec<String>,
    pub auto_apply: bool,
    pub default_remote_target: String,
}

fn default_registry_urls() -> Vec<String> {
    vec!["/store/curated.json".to_string()]
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub settings: AppSettings,
    pub paired_peers: Vec<PairedPeerRecord>,
    pub active_wallpaper: Option<ActiveWallpaperState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub settings: AppSettings,
    pub platform: String,
    pub host: String,
    pub port: u16,
    pub pairing_pin: String,
    pub pairing_pin_ttl: u64,
    pub active_wallpaper: Option<ActiveWallpaperState>,
    pub peers: Vec<DiscoveredPeer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub pin: String,
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    pub ok: bool,
    pub message: String,
    pub token: Option<String>,
    pub device_id: String,
    pub name: String,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    pub token: String,
    pub state: ActiveWallpaperState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateResponse {
    pub ok: bool,
    pub active_wallpaper: Option<ActiveWallpaperState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperProgress {
    #[serde(default)]
    pub id: Option<String>,
    pub title: String,
    pub stage: String,
    pub progress: u8,
}

pub fn current_platform() -> &'static str {
    std::env::consts::OS
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
