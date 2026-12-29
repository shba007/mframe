use std::sync::atomic::{AtomicU32, Ordering};

use serde::{Deserialize, Serialize};

/// Width by height of this device's screen, as reported by the app's window. 0 until then.
static SCREEN: [AtomicU32; 2] = [AtomicU32::new(0), AtomicU32::new(0)];

pub fn set_screen(width: u32, height: u32) {
    // A phone can be held sideways while it reports; its wallpaper is still an upright one.
    let (width, height) = if is_phone(current_platform()) {
        (width.min(height), width.max(height))
    } else {
        (width, height)
    };
    SCREEN[0].store(width, Ordering::Relaxed);
    SCREEN[1].store(height, Ordering::Relaxed);
}

fn is_phone(platform: &str) -> bool {
    matches!(platform, "android" | "ios")
}

/// The shape of the screen, or the usual one for devices of this kind.
fn screen_ratio(platform: &str) -> f64 {
    let [width, height] = [0, 1].map(|i| f64::from(SCREEN[i].load(Ordering::Relaxed)));
    if platform == current_platform() && width > 0.0 && height > 0.0 {
        width / height
    } else if is_phone(platform) {
        9.0 / 20.0
    } else {
        16.0 / 9.0
    }
}

/// One version of a wallpaper. See `src/utils/variations.ts`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Variation {
    pub motion: String,
    pub style: String,
    pub aspect: String,
    pub width: u32,
    pub height: u32,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

impl Variation {
    fn ratio(&self) -> Option<f64> {
        let (w, h) = if self.width > 0 && self.height > 0 {
            (f64::from(self.width), f64::from(self.height))
        } else {
            let (w, h) = self.aspect.split_once(':')?;
            (w.parse().ok()?, h.parse().ok()?)
        };
        (w > 0.0 && h > 0.0).then(|| w / h)
    }
}

/// Which version an item shows when nobody chose one.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VariationChoice {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect: Option<String>,
}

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
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub resolution: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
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
    /// In a registry all versions; in an active wallpaper the shapes of the chosen one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variations: Vec<Variation>,
    #[serde(default, rename = "default", skip_serializing_if = "Option::is_none")]
    pub default_choice: Option<VariationChoice>,
}

fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

impl WallpaperItem {
    /// Whether it is from an NSFW collection. `isPrivate` in privacy.ts looks for the
    /// same words, and knows the collection's name too.
    pub fn looks_private(&self) -> bool {
        const WORDS: [&str; 5] = ["nsfw", "nude", "nudity", "erotic", "explicit"];
        [&self.id, &self.title, &self.category, &self.url]
            .into_iter()
            .chain(&self.tags)
            .chain(self.variations.iter().map(|v| &v.url))
            .any(|text| {
                let text = text.to_lowercase();
                WORDS.iter().any(|word| text.contains(word))
            })
    }

    pub fn video_source(&self) -> Option<&str> {
        filled(&self.video)
    }

    pub fn portrait_video_source(&self) -> Option<&str> {
        filled(&self.portrait_video)
    }

    /// The shape closest to the screen of a `platform` device. None for items from older
    /// versions of the app, which only know a wide and a tall one.
    fn shape_for(&self, platform: &str) -> Option<&Variation> {
        let screen = screen_ratio(platform);
        let distance = |v: &Variation| Some((v.ratio()? / screen).ln().abs());
        self.variations
            .iter()
            .filter(|v| !v.url.trim().is_empty())
            .filter_map(|v| Some((v, distance(v)?)))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(v, _)| v)
    }

    /// The video that `platform` plays. Only an item with a `video` is a live wallpaper.
    pub fn video_for_platform(&self, platform: &str) -> Option<&str> {
        if self.video_source().is_some()
            && let Some(video) = self.shape_for(platform).and_then(|v| filled(&v.video))
        {
            return Some(video);
        }
        self.basic_video(platform)
    }

    /// The same from the fields that every version of the app knows.
    pub fn basic_video(&self, platform: &str) -> Option<&str> {
        let video = self.video_source()?;
        if is_phone(platform) {
            return Some(self.portrait_video_source().unwrap_or(video));
        }
        Some(video)
    }
}

impl WallpaperItem {
    /// The image for the screen of a `platform` device.
    pub fn resolve_url_for_platform(&self, platform: &str) -> &str {
        self.shape_for(platform)
            .map_or_else(|| self.basic_url(platform), |v| v.url.as_str())
    }

    /// The same from the fields that every version of the app knows: portrait on phones,
    /// landscape on desktops, else `url`.
    pub fn basic_url(&self, platform: &str) -> &str {
        if let Some(variants) = &self.variants {
            let preferred = if is_phone(platform) {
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
    /// The only devices that may have it, by id. Set for private wallpapers, which are not
    /// passed on to devices further away. `None` is everyone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub only_for: Option<Vec<String>>,
}

impl ActiveWallpaperState {
    /// Whether the device with this id may have it.
    pub fn may_reach(&self, device_id: &str) -> bool {
        !self.local_only
            && self
                .only_for
                .as_ref()
                .is_none_or(|ids| ids.iter().any(|id| id == device_id))
    }

    /// Versions of the app that do not know `only_for` leave it out. Keeps a private wallpaper
    /// that came without it where it is.
    pub fn keep_private(&mut self) {
        if self.only_for.is_none() && self.item.looks_private() {
            self.only_for = Some(Vec::new());
        }
    }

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
    /// It was paired but no longer accepts this device. Never together with `paired`.
    #[serde(default)]
    pub needs_pairing: bool,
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
    /// The device refused the token, or removed the pairing. Kept, because a device that
    /// accepts the token after all is simply paired again.
    #[serde(default)]
    pub refused: bool,
}

/// Tells the user that a device has to be paired again.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingLost {
    pub device_id: String,
    pub name: String,
    /// The wallpaper picked here that did not reach it.
    pub missed: Option<String>,
    /// The other device ended the pairing itself.
    pub removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpairRequest {
    pub token: String,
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
    crate::collections::DEFAULT_REGISTRY_URLS
        .map(String::from)
        .to_vec()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub settings: AppSettings,
    pub paired_peers: Vec<PairedPeerRecord>,
    pub active_wallpaper: Option<ActiveWallpaperState>,
    /// The active wallpaper, by its key, while it still has to be put on the screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unapplied: Option<String>,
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
    /// Why other devices cannot reach this one, if they cannot.
    pub server_problem: Option<String>,
}

/// What became of a wallpaper that was sent to a paired device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Outcome {
    Synced,
    /// No answer. It catches up later.
    Offline,
    NeedsPairing,
    /// Its version of MFrame cannot take this wallpaper.
    NeedsUpdate,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub device_id: String,
    pub name: String,
    pub outcome: Outcome,
}

/// Tells the user which devices got a wallpaper picked here.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub title: String,
    /// Sent again later to a device that had missed it.
    pub catch_up: bool,
    pub devices: Vec<Delivery>,
}

/// What a look at the paired devices found.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    /// The names of the devices that answered, and of those that did not.
    pub answered: Vec<String>,
    pub silent: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCheck {
    pub snapshot: AppSnapshot,
    #[serde(flatten)]
    pub report: CheckReport,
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
    /// Who answers. An address can belong to another device by now, whose refusal says
    /// nothing about the one that was meant.
    #[serde(default)]
    pub device_id: Option<String>,
    /// 0 for versions that did not say.
    #[serde(default)]
    pub protocol: u32,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_kind_of_device_takes_the_shape_closest_to_its_screen() {
        let other = if current_platform() == "windows" {
            "linux"
        } else {
            "windows"
        };
        let item: WallpaperItem = serde_json::from_value(serde_json::json!({
            "id": "a", "title": "A", "url": "old", "video": "old.mp4",
            "variations": [
                { "motion": "live", "style": "real", "aspect": "21:9", "width": 2520, "height": 1080, "url": "u", "video": "u.mp4" },
                { "motion": "live", "style": "real", "aspect": "16:9", "url": "w", "video": "w.mp4" },
                { "motion": "live", "style": "real", "aspect": "9:20", "width": 1080, "height": 2400, "url": "t", "video": "t.mp4" },
                { "motion": "live", "style": "real", "aspect": "?", "url": "bad", "video": "bad.mp4" }
            ]
        }))
        .unwrap();
        assert_eq!(item.resolve_url_for_platform(other), "w");
        assert_eq!(item.video_for_platform(other), Some("w.mp4"));
        assert_eq!(item.resolve_url_for_platform("ios"), "t");
        assert_eq!(item.video_for_platform("ios"), Some("t.mp4"));
        assert_eq!(item.basic_url("ios"), "old");

        // Without versions the older fields count.
        let old = WallpaperItem {
            variations: Vec::new(),
            ..item
        };
        assert_eq!(old.resolve_url_for_platform("ios"), "old");
        assert_eq!(old.video_for_platform("ios"), Some("old.mp4"));
    }
}
