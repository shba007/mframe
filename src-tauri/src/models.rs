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
