//! App updates on Android, where the updater plugin does not work.
//!
//! The newest GitHub release is compared with this version. If the user wants it, its APK is
//! downloaded and handed to Android's installer, which asks once more and only accepts a
//! package signed with the same key as the installed one.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Emitter, State};
use tokio::io::AsyncWriteExt;

#[cfg(target_os = "android")]
use crate::live::open_installer;
use crate::p2p::AppRuntime;
use crate::wallpaper;

const LATEST_RELEASE: &str = "https://api.github.com/repos/shba007/mframe/releases/latest";
const DOWNLOADS: &str = "https://github.com/shba007/mframe/releases/download/";
const MAX_APK_BYTES: u64 = 400 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidUpdate {
    version: String,
    size: u64,
    #[serde(skip)]
    url: String,
    #[serde(skip)]
    sha256: String,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
    browser_download_url: String,
}

/// `v0.1.10` as numbers. Anything else, such as a test release, is not offered.
fn parse_version(raw: &str) -> Option<[u64; 3]> {
    let mut parts = raw.trim().trim_start_matches('v').split('.');
    let mut next = || parts.next()?.parse().ok();
    let version = [next()?, next()?, next()?];
    parts.next().is_none().then_some(version)
}

/// The update in `release`, if it is newer than `current` and its APK is there already.
/// A release exists some minutes before its APK does.
fn newer(release: Release, current: &str) -> Option<AndroidUpdate> {
    if parse_version(&release.tag_name)? <= parse_version(current)? {
        return None;
    }
    let apk = release.assets.into_iter().find(|asset| {
        asset.name.ends_with(".apk")
            && asset.browser_download_url.starts_with(DOWNLOADS)
            && (1..=MAX_APK_BYTES).contains(&asset.size)
    })?;
    Some(AndroidUpdate {
        version: release.tag_name.trim_start_matches('v').to_string(),
        size: apk.size,
        url: apk.browser_download_url,
        sha256: apk.digest?.strip_prefix("sha256:")?.to_string(),
    })
}

async fn latest(app: &tauri::AppHandle, rt: &AppRuntime) -> Result<Option<AndroidUpdate>, String> {
    let fail = |e: reqwest::Error| format!("Could not check for updates: {e}");
    let release = rt
        .http_client
        .get(LATEST_RELEASE)
        .header("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(fail)?
        .json::<Release>()
        .await
        .map_err(fail)?;
    Ok(newer(release, &app.package_info().version.to_string()))
}

async fn download(
    client: &reqwest::Client,
    update: &AndroidUpdate,
    dir: &Path,
    on_progress: impl Fn(u8),
) -> Result<PathBuf, String> {
    let save = |e: std::io::Error| format!("Could not save the update: {e}");
    let is_right = |sum: String| sum.eq_ignore_ascii_case(&update.sha256);
    let path = dir.join(format!("mframe-{}.apk", update.version));
    // Still there if the installer was cancelled or could not open.
    if let Ok(bytes) = tokio::fs::read(&path).await
        && is_right(wallpaper::sha256_hex(&bytes))
    {
        return Ok(path);
    }
    // Only ever one: earlier updates are installed or outdated.
    let _ = tokio::fs::remove_dir_all(dir).await;
    tokio::fs::create_dir_all(dir).await.map_err(save)?;

    let failed = |e: reqwest::Error| format!("Could not download the update: {e}");
    let mut response = client
        .get(&update.url)
        .timeout(std::time::Duration::from_secs(1800))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(failed)?;
    let mut file = tokio::fs::File::create(&path).await.map_err(save)?;
    let mut hash = Sha256::new();
    let (mut written, mut shown) = (0u64, 0u8);
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        written += chunk.len() as u64;
        if written > update.size {
            break;
        }
        hash.update(&chunk);
        file.write_all(&chunk).await.map_err(save)?;
        let percent = (written * 100 / update.size) as u8;
        if percent > shown {
            shown = percent;
            on_progress(percent);
        }
    }
    file.flush().await.map_err(save)?;
    drop(file);
    let sum: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if written != update.size || !is_right(sum) {
        let _ = tokio::fs::remove_file(&path).await;
        return Err("The update did not download correctly. Please try again.".to_string());
    }
    Ok(path)
}

#[tauri::command]
pub async fn check_android_update(
    app: tauri::AppHandle,
    rt: State<'_, AppRuntime>,
) -> Result<Option<AndroidUpdate>, String> {
    if !cfg!(target_os = "android") {
        return Ok(None);
    }
    latest(&app, &rt).await
}

/// Downloads the newest version and opens Android's installer with it.
#[tauri::command]
pub async fn install_android_update(
    app: tauri::AppHandle,
    rt: State<'_, AppRuntime>,
) -> Result<(), String> {
    if !cfg!(target_os = "android") {
        return Err("Only for Android.".to_string());
    }
    let update = latest(&app, &rt)
        .await?
        .ok_or_else(|| "MFrame is up to date.".to_string())?;
    let dir = rt.cache_dir.join("updates");
    let apk = download(&rt.http_client, &update, &dir, |percent| {
        let _ = app.emit("app-update-progress", percent);
    })
    .await?;
    tokio::task::spawn_blocking(move || open_installer(&apk))
        .await
        .map_err(|e| format!("Installer worker panicked: {e}"))?
}

#[cfg(not(target_os = "android"))]
fn open_installer(_apk: &Path) -> Result<(), String> {
    Err("Only for Android.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, asset: &str, url: &str) -> Release {
        serde_json::from_value(serde_json::json!({
            "tag_name": tag,
            "assets": [
                { "name": "latest.json", "size": 10, "digest": null, "browser_download_url": "x" },
                { "name": asset, "size": 11, "digest": "sha256:ab", "browser_download_url": url },
            ],
        }))
        .unwrap()
    }

    #[test]
    fn only_newer_releases_with_an_apk_are_offered() {
        let url = format!("{DOWNLOADS}v0.1.10/mframe_v0.1.10_arm64.apk");
        let offered = |tag: &str| newer(release(tag, "m.apk", &url), "0.1.9").map(|u| u.version);
        assert_eq!(offered("v0.1.10"), Some("0.1.10".to_string()));
        assert_eq!(offered("v1.0.0"), Some("1.0.0".to_string()));
        for tag in ["v0.1.9", "v0.1.8", "v0.0.99", "v0.2.0-beta.1", "nightly"] {
            assert_eq!(offered(tag), None, "{tag}");
        }
        assert_eq!(newer(release("v0.2.0", "m.aab", &url), "0.1.9"), None);
        let elsewhere = release("v0.2.0", "m.apk", "https://example.com/m.apk");
        assert_eq!(newer(elsewhere, "0.1.9"), None);
    }

    #[tokio::test]
    async fn damaged_downloads_are_thrown_away() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/app.apk", listener.local_addr().unwrap());
        let app = axum::Router::new().route("/app.apk", axum::routing::get(|| async { "new app" }));
        tokio::spawn(async move { axum::serve(listener, app).await });
        let dir = std::env::temp_dir().join(format!("mframe-update-{}", uuid::Uuid::new_v4()));
        let client = reqwest::Client::new();
        let mut update = AndroidUpdate {
            version: "0.1.9".to_string(),
            size: 7,
            url,
            sha256: wallpaper::sha256_hex(b"new app"),
        };

        let apk = download(&client, &update, &dir, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(apk).unwrap(), b"new app");
        update.sha256 = "0".repeat(64);
        assert!(download(&client, &update, &dir, |_| {}).await.is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
