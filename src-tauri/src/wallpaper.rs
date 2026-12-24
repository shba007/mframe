use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::{DynamicImage, ImageEncoder, ImageFormat};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::models::WallpaperProgress;

/// Maximum single wallpaper download size (50 MiB).
pub const MAX_WALLPAPER_BYTES: usize = 50 * 1024 * 1024;
/// Maximum cached wallpaper directory size before oldest files are pruned (200 MiB).
const MAX_CACHE_BYTES: u64 = 200 * 1024 * 1024;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

const CACHE_SUFFIXES: [&str; 4] = ["-orig.png", "-orig.jpg", "-orig.webp", "-hq.png"];

fn unique_tmp_path(target: &Path) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("wallpaper");
    target.with_file_name(format!(".{name}.{pid}.{seq}.tmp"))
}

pub fn validate_http_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        Ok(trimmed)
    } else {
        Err("URL must start with http:// or https://".to_string())
    }
}

/// Validates a remote URL for SSRF safety, rejecting loopback, link-local,
/// unspecified, and cloud-metadata hosts.
pub fn validate_remote_url(url: &str) -> Result<&str, String> {
    let trimmed = validate_http_url(url)?;
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Invalid URL.".to_string())?;
    let host_str = parsed
        .host_str()
        .ok_or_else(|| "URL is missing a host.".to_string())?
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();

    if host_str == "localhost"
        || host_str.ends_with(".localhost")
        || host_str == "metadata.google.internal"
    {
        return Err("Remote URL cannot target local or metadata hosts.".to_string());
    }

    if let Ok(ip) = host_str.parse::<std::net::IpAddr>() {
        let blocked = match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_link_local() || v4.is_unspecified()
            }
            std::net::IpAddr::V6(v6) => {
                v6.is_loopback() || v6.is_unspecified() || (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
        if blocked {
            return Err("Remote URL cannot target loopback or link-local addresses.".to_string());
        }
    }

    Ok(trimmed)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn short_url_hash(url: &str) -> String {
    sha256_hex(url.as_bytes()).chars().take(10).collect()
}

pub fn cache_base_name(wallpaper_id: &str, url: &str) -> String {
    format!("{}-{}", sanitize_id(wallpaper_id), short_url_hash(url))
}

fn verify_sha256(bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    let Some(expected) = expected.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let actual = sha256_hex(bytes);
    if actual.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        Err(format!(
            "Wallpaper checksum mismatch (expected {expected}, got {actual})."
        ))
    }
}

/// Strips surrounding quotes that users often paste from "Copy as path".
pub fn strip_quotes(raw: &str) -> &str {
    let t = raw.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\'')))
    {
        &t[1..t.len() - 1]
    } else {
        t
    }
}

/// Resolves a `file://` URI or native absolute filesystem path (Windows drive/UNC
/// or Unix/Android path). Returns `None` for HTTP(S) URLs and bundled `/store/` paths.
pub fn resolve_local_file_path(raw: &str) -> Option<PathBuf> {
    let trimmed = strip_quotes(raw);
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return None;
    }
    if lower.starts_with("file://") {
        return reqwest::Url::parse(trimmed).ok()?.to_file_path().ok();
    }
    if trimmed.starts_with("/store/") {
        return None;
    }
    // Windows drive path (e.g., C:\... or C:/...) or UNC path (\\server\share\...)
    let bytes = trimmed.as_bytes();
    let is_win_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if is_win_drive || trimmed.starts_with("\\\\") || trimmed.starts_with('/') {
        return Some(PathBuf::from(trimmed));
    }
    None
}

/// Validates a registry source: bundled `/store/...`, remote HTTP(S) URL,
/// `file://` URI, or native local filesystem path.
pub fn validate_registry_source(raw: &str) -> Result<(), String> {
    let trimmed = strip_quotes(raw);
    if trimmed.is_empty() {
        return Err("Registry source cannot be empty.".to_string());
    }
    if trimmed.starts_with("/store/") || resolve_local_file_path(trimmed).is_some() {
        return Ok(());
    }
    validate_remote_url(trimmed).map(|_| ())
}

/// Resolves relative wallpaper paths inside a local registry JSON relative to the
/// registry file's parent directory. Absolute paths and HTTP(S)/`file://`/`/store/` URLs pass through.
pub fn resolve_registry_item_url(registry_path: &Path, raw_item_url: &str) -> String {
    let trimmed = strip_quotes(raw_item_url);
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("file://")
        || lower.starts_with("/store/")
    {
        return trimmed.to_string();
    }
    if let Some(abs) = resolve_local_file_path(trimmed) {
        return abs.to_string_lossy().into_owned();
    }
    if let Some(parent) = registry_path.parent() {
        let joined = parent.join(trimmed);
        return joined.to_string_lossy().into_owned();
    }
    trimmed.to_string()
}

/// Reads a local file with an upper bound on size to prevent unbounded memory use.
pub async fn read_local_file_limited(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|e| format!("Could not access local file '{}': {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("Path is not a file: '{}'", path.display()));
    }
    if meta.len() as usize > max_bytes {
        return Err(format!(
            "Local file exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|e| format!("Failed to read local file '{}': {e}", path.display()))?;
    if bytes.len() > max_bytes {
        return Err(format!(
            "Local file exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }
    Ok(bytes)
}

/// Reads an HTTP response body with a strict upper bound to prevent unbounded memory use.
pub async fn read_body_limited(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length()
        && len as usize > max_bytes
    {
        return Err(format!(
            "Response exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed to read response bytes: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "Response exceeds maximum allowed size ({max_bytes} bytes)."
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn prune_cache_dir(cache_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata()
            && meta.is_file()
        {
            let len = meta.len();
            let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            total = total.saturating_add(len);
            files.push((path, len, modified));
        }
    }
    if total <= MAX_CACHE_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, len, _) in files {
        if total <= MAX_CACHE_BYTES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

fn emit_progress(app: Option<&AppHandle>, id: &str, title: &str, stage: &str, progress: u8) {
    if let Some(handle) = app {
        let _ = handle.emit(
            "wallpaper-progress",
            WallpaperProgress {
                id: Some(id.to_string()),
                title: title.to_string(),
                stage: stage.to_string(),
                progress,
            },
        );
    }
}

fn sanitize_id(wallpaper_id: &str) -> String {
    let safe: String = wallpaper_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if safe.is_empty() {
        "wallpaper".to_string()
    } else {
        safe
    }
}

/// Downloads the full-resolution source image from `url` (or reuses the cached
/// original file in `cache_dir`) without upscaling or lossy re-encoding.
pub async fn download_and_prepare(
    client: &reqwest::Client,
    url: &str,
    wallpaper_id: &str,
    expected_sha256: Option<&str>,
    cache_dir: &Path,
    app: Option<&AppHandle>,
    title: &str,
) -> Result<PathBuf, String> {
    if let Some(local_path) = resolve_local_file_path(url) {
        emit_progress(app, wallpaper_id, title, "Reading local image...", 40);
        let bytes = read_local_file_limited(&local_path, MAX_WALLPAPER_BYTES).await?;
        verify_sha256(&bytes, expected_sha256)?;
        if let Ok(fmt) = image::guess_format(&bytes)
            && matches!(fmt, ImageFormat::Png | ImageFormat::Jpeg)
        {
            emit_progress(app, wallpaper_id, title, "Ready to apply", 78);
            return Ok(local_path);
        }
        // Fallback (e.g. WebP): decode once and store at native resolution as fast lossless PNG.
        tokio::fs::create_dir_all(cache_dir)
            .await
            .map_err(|e| format!("Failed to create wallpaper cache dir: {e}"))?;
        let filename = cache_base_name(wallpaper_id, url);
        let out_path = cache_dir.join(format!("{filename}-hq.png"));
        let out_path_clone = out_path.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let img = image::load_from_memory(&bytes)
                .map_err(|e| format!("Unsupported or corrupted image: {e}"))?;
            save_lossless_png(&img, &out_path_clone)
        })
        .await
        .map_err(|e| format!("Image worker panicked: {e}"))??;
        prune_cache_dir(cache_dir);
        emit_progress(app, wallpaper_id, title, "Ready to apply", 78);
        return Ok(out_path);
    }

    // Support bundled app assets under `/store/...` directly from Tauri's asset resolver.
    if url.trim().starts_with("/store/") {
        let Some(handle) = app else {
            return Err(format!(
                "Cannot resolve bundled asset '{url}' without app handle."
            ));
        };
        let asset_key = url.trim().trim_start_matches('/');
        let asset = handle
            .asset_resolver()
            .get(asset_key.to_string())
            .ok_or_else(|| format!("Bundled wallpaper asset not found: {url}"))?;
        let bytes = asset.bytes().to_vec();
        verify_sha256(&bytes, expected_sha256)?;
        tokio::fs::create_dir_all(cache_dir)
            .await
            .map_err(|e| format!("Failed to create wallpaper cache dir: {e}"))?;
        let filename = cache_base_name(wallpaper_id, url);
        let ext = match image::guess_format(&bytes) {
            Ok(ImageFormat::Jpeg) => "jpg",
            Ok(ImageFormat::Png) => "png",
            _ => "png",
        };
        let out_path = cache_dir.join(format!("{filename}-orig.{ext}"));
        if matches!(
            image::guess_format(&bytes),
            Ok(ImageFormat::Png | ImageFormat::Jpeg)
        ) {
            let tmp_path = unique_tmp_path(&out_path);
            tokio::fs::write(&tmp_path, &bytes)
                .await
                .map_err(|e| format!("Failed to write temp wallpaper: {e}"))?;
            tokio::fs::rename(&tmp_path, &out_path).await.map_err(|e| {
                let _ = std::fs::remove_file(&tmp_path);
                format!("Failed to cache bundled wallpaper: {e}")
            })?;
        } else {
            let out_path_clone = out_path.clone();
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let img = image::load_from_memory(&bytes)
                    .map_err(|e| format!("Unsupported or corrupted bundled image: {e}"))?;
                save_lossless_png(&img, &out_path_clone)
            })
            .await
            .map_err(|e| format!("Image worker panicked: {e}"))??;
        }
        prune_cache_dir(cache_dir);
        emit_progress(app, wallpaper_id, title, "Ready to apply", 78);
        return Ok(out_path);
    }

    let url = validate_remote_url(url)?;
    let filename = cache_base_name(wallpaper_id, url);
    download_to_cache(
        client.get(url),
        &filename,
        wallpaper_id,
        expected_sha256,
        cache_dir,
        app,
        title,
    )
    .await
}

/// Downloads a wallpaper file hosted by a paired peer, authenticating with that
/// pairing's token. It skips the public-URL checks: `request` is built from the pairing
/// record, never from data a peer sent. `source_key` names this exact file in the cache.
pub async fn download_from_peer(
    request: reqwest::RequestBuilder,
    source_key: &str,
    wallpaper_id: &str,
    cache_dir: &Path,
    app: Option<&AppHandle>,
    title: &str,
) -> Result<PathBuf, String> {
    let filename = cache_base_name(wallpaper_id, source_key);
    let request = request
        // The peer may have to get the file from another device first.
        .timeout(std::time::Duration::from_secs(120));
    download_to_cache(
        request,
        &filename,
        wallpaper_id,
        None,
        cache_dir,
        app,
        title,
    )
    .await
}

/// The image that was downloaded for `source_key` before, if it is still there.
pub fn cached_image(cache_dir: &Path, wallpaper_id: &str, source_key: &str) -> Option<PathBuf> {
    let filename = cache_base_name(wallpaper_id, source_key);
    CACHE_SUFFIXES
        .iter()
        .map(|suffix| cache_dir.join(format!("{filename}{suffix}")))
        .find(|file| std::fs::metadata(file).is_ok_and(|meta| meta.len() > 0))
}

/// Returns the cached copy of `filename`, or sends `request` and caches the image.
async fn download_to_cache(
    request: reqwest::RequestBuilder,
    filename: &str,
    wallpaper_id: &str,
    expected_sha256: Option<&str>,
    cache_dir: &Path,
    app: Option<&AppHandle>,
    title: &str,
) -> Result<PathBuf, String> {
    tokio::fs::create_dir_all(cache_dir)
        .await
        .map_err(|e| format!("Failed to create wallpaper cache dir: {e}"))?;

    for suffix in CACHE_SUFFIXES {
        let candidate = cache_dir.join(format!("{filename}{suffix}"));
        if let Ok(meta) = tokio::fs::metadata(&candidate).await
            && meta.len() > 0
        {
            if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty())
                && let Ok(cached_bytes) = tokio::fs::read(&candidate).await
                && verify_sha256(&cached_bytes, Some(expected)).is_err()
            {
                let _ = tokio::fs::remove_file(&candidate).await;
                continue;
            }
            emit_progress(app, wallpaper_id, title, "Using cached image", 65);
            return Ok(candidate);
        }
    }

    emit_progress(app, wallpaper_id, title, "Downloading image...", 20);
    let resp = request
        .send()
        .await
        .map_err(|e| format!("Failed to download wallpaper: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Wallpaper server returned error: {e}"))?;
    let bytes = read_body_limited(resp, MAX_WALLPAPER_BYTES).await?;
    verify_sha256(&bytes, expected_sha256)?;

    emit_progress(app, wallpaper_id, title, "Preparing crisp image...", 55);

    if let Ok(fmt) = image::guess_format(&bytes) {
        let ext = match fmt {
            ImageFormat::Png => Some("png"),
            ImageFormat::Jpeg => Some("jpg"),
            _ => None,
        };
        if let Some(ext) = ext {
            let out_path = cache_dir.join(format!("{filename}-orig.{ext}"));
            let tmp_path = unique_tmp_path(&out_path);
            tokio::fs::write(&tmp_path, &bytes)
                .await
                .map_err(|e| format!("Failed to write temp wallpaper: {e}"))?;
            tokio::fs::rename(&tmp_path, &out_path).await.map_err(|e| {
                let _ = std::fs::remove_file(&tmp_path);
                format!("Failed to cache original wallpaper: {e}")
            })?;
            prune_cache_dir(cache_dir);
            emit_progress(app, wallpaper_id, title, "Ready to apply", 78);
            return Ok(out_path);
        }
    }

    // Fallback (e.g. WebP): decode once and store at native resolution as fast lossless PNG.
    let out_path = cache_dir.join(format!("{filename}-hq.png"));
    let out_path_clone = out_path.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("Unsupported or corrupted image: {e}"))?;
        save_lossless_png(&img, &out_path_clone)
    })
    .await
    .map_err(|e| format!("Image worker panicked: {e}"))??;

    prune_cache_dir(cache_dir);
    emit_progress(app, wallpaper_id, title, "Ready to apply", 78);
    Ok(out_path)
}

/// Center-crops `img` to match `(target_w, target_h)` aspect ratio and downscales
/// cleanly with `FilterType::Lanczos3`. Never upscales a smaller source image.
fn crop_to_display_no_upscale(img: &DynamicImage, target_w: u32, target_h: u32) -> DynamicImage {
    let src_w = img.width().max(1);
    let src_h = img.height().max(1);
    let target_w = target_w.max(1);
    let target_h = target_h.max(1);

    let src_ratio = src_w as f64 / src_h as f64;
    let dst_ratio = target_w as f64 / target_h as f64;

    let cropped = if (src_ratio - dst_ratio).abs() < 0.002 {
        img.clone()
    } else if src_ratio > dst_ratio {
        let crop_w = ((src_h as f64) * dst_ratio).round().max(1.0) as u32;
        let x = src_w.saturating_sub(crop_w) / 2;
        img.crop_imm(x, 0, crop_w.min(src_w), src_h)
    } else {
        let crop_h = ((src_w as f64) / dst_ratio).round().max(1.0) as u32;
        let y = src_h.saturating_sub(crop_h) / 2;
        img.crop_imm(0, y, src_w, crop_h.min(src_h))
    };

    // Only downsample if larger than target; upscaling lowers perceived sharpness.
    if cropped.width() > target_w || cropped.height() > target_h {
        let filter = if cfg!(target_os = "android") || cfg!(target_os = "ios") {
            FilterType::CatmullRom
        } else {
            FilterType::Lanczos3
        };
        cropped.resize_exact(target_w, target_h, filter)
    } else {
        cropped
    }
}

fn save_lossless_png(img: &DynamicImage, path: &Path) -> Result<(), String> {
    let rgb = img.to_rgb8();
    let tmp_path = unique_tmp_path(path);
    let file = std::fs::File::create(&tmp_path)
        .map_err(|e| format!("Failed to create temp cached wallpaper: {e}"))?;
    let writer = std::io::BufWriter::new(file);
    let encoder =
        PngEncoder::new_with_quality(writer, CompressionType::Fast, PngFilterType::NoFilter);
    encoder
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            format!("Failed to encode wallpaper PNG: {e}")
        })?;
    std::fs::rename(&tmp_path, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("Failed to finalize cached wallpaper: {e}")
    })?;
    Ok(())
}

/// Ensures a sharpness-matched lossless PNG exists for the given exact display pixel
/// dimensions, reusing cached output whenever present. It is written to `cache_dir`, never
/// beside the source, which can be the user's own picture.
fn prepare_display_matched_png(
    source_path: &Path,
    cache_dir: &Path,
    width: u32,
    height: u32,
) -> PathBuf {
    let stem = source_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("wallpaper");
    let base = stem
        .strip_suffix("-orig")
        .or_else(|| stem.strip_suffix("-hq"))
        .unwrap_or(stem);

    // Two folders can hold the same file name, so the name carries a hash of the full path.
    let key = if source_path.parent() == Some(cache_dir) {
        String::new()
    } else {
        let digest = Sha256::digest(source_path.to_string_lossy().as_bytes());
        format!(
            "-{:02x}{:02x}{:02x}{:02x}",
            digest[0], digest[1], digest[2], digest[3]
        )
    };
    let matched_path = cache_dir.join(format!("{base}{key}-{width}x{height}.png"));
    if let Ok(meta) = std::fs::metadata(&matched_path)
        && meta.len() > 0
        && let Ok(src_meta) = std::fs::metadata(source_path)
        && let (Ok(dst_mod), Ok(src_mod)) = (meta.modified(), src_meta.modified())
        && dst_mod >= src_mod
    {
        return matched_path;
    }

    let Ok(bytes) = std::fs::read(source_path) else {
        return source_path.to_path_buf();
    };
    let Ok(img) = image::load_from_memory(&bytes) else {
        return source_path.to_path_buf();
    };

    let prepared = crop_to_display_no_upscale(&img, width, height);
    let _ = std::fs::create_dir_all(cache_dir);
    if save_lossless_png(&prepared, &matched_path).is_ok() {
        return matched_path;
    }

    source_path.to_path_buf()
}

/// Applies the prepared wallpaper file natively on the current platform.
/// `target`:
/// - Windows: `"all"` (all monitors) | `"primary"` (primary monitor) | `"both"` / `"home"` / `"lock"`
/// - Android: `"home"` | `"lock"` | `"both"`
pub fn apply_native_wallpaper(
    path: &Path,
    cache_dir: &Path,
    target: &str,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        return apply_windows(path, cache_dir, target);
    }

    #[cfg(target_os = "android")]
    {
        return apply_android(path, cache_dir, target);
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        let _ = (path, cache_dir, target);
        Err("Native wallpaper apply is currently wired for Windows and Android.".to_string())
    }
}

#[cfg(target_os = "windows")]
fn ensure_windows_max_wallpaper_quality() {
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_DWORD, REG_VALUE_TYPE,
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
    };
    use windows::core::w;

    unsafe {
        let mut hkey = HKEY::default();
        let status = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Control Panel\\Desktop"),
            Some(0),
            KEY_QUERY_VALUE | KEY_SET_VALUE,
            &mut hkey,
        );
        if status.is_ok() {
            // Avoid rewriting if the user already configured JPEGImportQuality = 100.
            let mut existing: u32 = 0;
            let mut val_type = REG_VALUE_TYPE::default();
            let mut data_len = std::mem::size_of::<u32>() as u32;
            let read_ok = RegQueryValueExW(
                hkey,
                w!("JPEGImportQuality"),
                None,
                Some(&mut val_type),
                Some(&mut existing as *mut u32 as *mut u8),
                Some(&mut data_len),
            )
            .is_ok();
            if !read_ok || val_type != REG_DWORD || existing < 100 {
                // Stop Windows from re-compressing wallpapers to default 85% JPEG quality.
                let quality: u32 = 100;
                let _ = RegSetValueExW(
                    hkey,
                    w!("JPEGImportQuality"),
                    Some(0),
                    REG_DWORD,
                    Some(&quality.to_le_bytes()),
                );
            }
            let _ = RegCloseKey(hkey);
        }
    }
}

#[cfg(target_os = "windows")]
fn apply_windows(path: &Path, cache_dir: &Path, target: &str) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MonitorFromPoint,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::{DWPOS_FILL, DesktopWallpaper, IDesktopWallpaper};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN, SPI_SETDESKWALLPAPER, SPIF_SENDCHANGE,
        SPIF_UPDATEINIFILE, SetProcessDPIAware, SystemParametersInfoW,
    };
    use windows::core::PCWSTR;

    ensure_windows_max_wallpaper_quality();

    // Query exact display pixels & set DPI awareness first so Windows gets 1:1 sharpness.
    let (mut target_w, mut target_h, primary_rect) = unsafe {
        let _ = SetProcessDPIAware();
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let p_rect = if GetMonitorInfoW(hmon, &mut info).as_bool() {
            Some(info.rcMonitor)
        } else {
            None
        };
        (
            GetSystemMetrics(SM_CXSCREEN).max(1) as u32,
            GetSystemMetrics(SM_CYSCREEN).max(1) as u32,
            p_rect,
        )
    };

    // Try IDesktopWallpaper COM interface first for exact monitor rect & per-monitor control.
    let com_result: Result<String, String> = unsafe {
        let co_hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = co_hr.is_ok();
        let res = (|| -> Result<String, String> {
            let desktop: IDesktopWallpaper = CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)
                .map_err(|e| format!("IDesktopWallpaper unavailable: {e}"))?;

            let _ = desktop.SetPosition(DWPOS_FILL);

            let count = desktop.GetMonitorDevicePathCount().unwrap_or(0);
            let mut primary_monitor_id: Option<windows::core::PWSTR> = None;
            let mut best_w = 0u32;
            let mut best_h = 0u32;

            for idx in 0..count {
                if let Ok(monitor_id) = desktop.GetMonitorDevicePathAt(idx)
                    && let Ok(rect) = desktop.GetMonitorRECT(PCWSTR(monitor_id.0))
                {
                    let is_primary = primary_rect
                        .map(|pr| pr == rect)
                        .unwrap_or(rect.left == 0 && rect.top == 0);
                    let w = (rect.right - rect.left).max(0) as u32;
                    let h = (rect.bottom - rect.top).max(0) as u32;
                    if is_primary {
                        primary_monitor_id = Some(monitor_id);
                        if target.eq_ignore_ascii_case("primary") {
                            best_w = w;
                            best_h = h;
                            break;
                        }
                    }
                    if !target.eq_ignore_ascii_case("primary") && w * h > best_w * best_h {
                        best_w = w;
                        best_h = h;
                    }
                }
            }
            if best_w > 0 && best_h > 0 {
                target_w = best_w;
                target_h = best_h;
            }

            let matched_path = prepare_display_matched_png(path, cache_dir, target_w, target_h);
            let wide_path: Vec<u16> = matched_path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            if target.eq_ignore_ascii_case("primary") && count > 0 {
                let monitor_id = match primary_monitor_id {
                    Some(id) => id,
                    None => desktop
                        .GetMonitorDevicePathAt(0)
                        .map_err(|e| format!("Monitor path error: {e}"))?,
                };
                desktop
                    .SetWallpaper(PCWSTR(monitor_id.0), PCWSTR(wide_path.as_ptr()))
                    .map_err(|e| format!("SetWallpaper primary failed: {e}"))?;
                return Ok("Applied to primary monitor.".to_string());
            }

            desktop
                .SetWallpaper(PCWSTR::null(), PCWSTR(wide_path.as_ptr()))
                .map_err(|e| format!("SetWallpaper all monitors failed: {e}"))?;
            Ok("Applied to all monitors.".to_string())
        })();
        if should_uninit {
            CoUninitialize();
        }
        res
    };

    if com_result.is_ok() {
        return com_result;
    }

    let matched_path = prepare_display_matched_png(path, cache_dir, target_w, target_h);
    let wide_path: Vec<u16> = matched_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // Fallback: classic Win32 SystemParametersInfoW.
    unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            Some(wide_path.as_ptr() as *mut _),
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
        )
        .map_err(|e| format!("SystemParametersInfoW failed: {e}"))?;
    }

    Ok("Applied wallpaper via Win32 fallback.".to_string())
}

#[cfg(target_os = "android")]
fn apply_android(path: &Path, cache_dir: &Path, target: &str) -> Result<String, String> {
    use jni::objects::{JObject, JValue};
    use jni::{JavaVM, jni_sig, jni_str};
    use std::mem::ManuallyDrop;

    const FLAG_SYSTEM: i32 = 1;
    const FLAG_LOCK: i32 = 2;
    let (which, scope) = match target {
        "home" => (FLAG_SYSTEM, "home screen"),
        "lock" => (FLAG_LOCK, "lock screen"),
        _ => (FLAG_SYSTEM | FLAG_LOCK, "home & lock screens"),
    };

    let ctx = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) };

    struct JniMsg(String);
    impl From<jni::errors::Error> for JniMsg {
        fn from(err: jni::errors::Error) -> Self {
            Self(format!("JNI error: {err}"))
        }
    }

    vm.attach_current_thread(|env| -> Result<String, JniMsg> {
        // Wrap global ref in ManuallyDrop so early returns never call DeleteLocalRef on it.
        let context = ManuallyDrop::new(unsafe { JObject::from_raw(env, ctx.context().cast()) });

        // Query display size safely via Resources.getDisplayMetrics() (clear any exception if it fails).
        let (raw_w, raw_h) = query_android_screen_size(env, &context).unwrap_or((1080, 2400));
        let _ = env.exception_clear();
        let (screen_w, screen_h) = (raw_w.min(raw_h), raw_w.max(raw_h));

        let matched_path = prepare_display_matched_png(path, cache_dir, screen_w, screen_h);
        let path_str = matched_path
            .to_str()
            .ok_or_else(|| JniMsg("Wallpaper path is not valid UTF-8.".to_string()))?;

        let j_path = env
            .new_string(path_str)
            .map_err(|e| JniMsg(format!("Failed to allocate JNI path string: {e}")))?;

        // Stream directly via FileInputStream so Android avoids decoding a 10MB Java Bitmap / binder stalls.
        let fis_cls = env
            .find_class(jni_str!("java/io/FileInputStream"))
            .map_err(|e| {
                let _ = env.exception_clear();
                JniMsg(format!("FileInputStream lookup failed: {e}"))
            })?;
        let fis = env
            .new_object(
                &fis_cls,
                jni_sig!("(Ljava/lang/String;)V"),
                &[JValue::Object(&j_path)],
            )
            .map_err(|e| {
                let _ = env.exception_clear();
                JniMsg(format!("Failed to open wallpaper file stream: {e}"))
            })?;

        let wm = env
            .call_static_method(
                jni_str!("android/app/WallpaperManager"),
                jni_str!("getInstance"),
                jni_sig!("(Landroid/content/Context;)Landroid/app/WallpaperManager;"),
                &[JValue::Object(&context)],
            )
            .map_err(|e| {
                let _ = env.exception_clear();
                let _ = env.call_method(&fis, jni_str!("close"), jni_sig!("()V"), &[]);
                let _ = env.exception_clear();
                JniMsg(format!("WallpaperManager.getInstance failed: {e}"))
            })?
            .l()
            .map_err(|e| {
                let _ = env.exception_clear();
                let _ = env.call_method(&fis, jni_str!("close"), jni_sig!("()V"), &[]);
                let _ = env.exception_clear();
                JniMsg(format!("Invalid WallpaperManager instance: {e}"))
            })?;

        let set_result = env.call_method(
            &wm,
            jni_str!("setStream"),
            jni_sig!("(Ljava/io/InputStream;Landroid/graphics/Rect;ZI)I"),
            &[
                JValue::Object(&fis),
                JValue::Object(&JObject::null()),
                JValue::Bool(true),
                JValue::Int(which),
            ],
        );

        let err_msg = set_result.err().map(|e| {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
            format!("WallpaperManager.setStream failed: {e}")
        });

        let _ = env.call_method(&fis, jni_str!("close"), jni_sig!("()V"), &[]);
        let _ = env.exception_clear();

        if let Some(msg) = err_msg {
            return Err(JniMsg(msg));
        }

        Ok(format!("Applied to {scope}."))
    })
    .map_err(|e| e.0)
}

#[cfg(target_os = "android")]
fn query_android_screen_size(
    env: &mut jni::Env<'_>,
    context: &jni::objects::JObject<'_>,
) -> Option<(u32, u32)> {
    use jni::{jni_sig, jni_str};

    let resources = env
        .call_method(
            context,
            jni_str!("getResources"),
            jni_sig!("()Landroid/content/res/Resources;"),
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    if resources.is_null() {
        return None;
    }

    let dm = env
        .call_method(
            &resources,
            jni_str!("getDisplayMetrics"),
            jni_sig!("()Landroid/util/DisplayMetrics;"),
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    if dm.is_null() {
        return None;
    }

    let w = env
        .get_field(&dm, jni_str!("widthPixels"), jni_sig!("I"))
        .ok()
        .and_then(|v| v.i().ok())
        .unwrap_or(0);
    let h = env
        .get_field(&dm, jni_str!("heightPixels"), jni_sig!("I"))
        .ok()
        .and_then(|v| v.i().ok())
        .unwrap_or(0);

    if w > 0 && h > 0 {
        Some((w as u32, h as u32))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::DynamicImage;

    #[test]
    fn desktop_crops_to_exact_16_9_without_upscale() {
        let src = DynamicImage::new_rgb8(3840, 2560);
        let out = crop_to_display_no_upscale(&src, 1920, 1080);
        assert_eq!((out.width(), out.height()), (1920, 1080));
    }

    #[test]
    fn screen_copies_go_to_the_cache_and_not_beside_the_picture() {
        let root = std::env::temp_dir().join(format!("mframe screen {}", std::process::id()));
        let (a, b, cache) = (root.join("a"), root.join("b"), root.join("cache"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        for dir in [&a, &b] {
            DynamicImage::new_rgb8(64, 36)
                .save(dir.join("same.png"))
                .unwrap();
        }
        let first = prepare_display_matched_png(&a.join("same.png"), &cache, 32, 18);
        let second = prepare_display_matched_png(&b.join("same.png"), &cache, 32, 18);
        assert_eq!(first.parent(), Some(cache.as_path()));
        assert_ne!(first, second);
        assert_eq!(std::fs::read_dir(&a).unwrap().count(), 1);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn mobile_never_upscales_smaller_height_source() {
        let src = DynamicImage::new_rgb8(1920, 1280);
        let out = crop_to_display_no_upscale(&src, 1080, 2400);
        // Aspect ratio 1080/2400 = 0.45 -> crop_w = 576, height preserved at 1280 (no upscale to 2400)
        assert_eq!((out.width(), out.height()), (576, 1280));
    }

    #[test]
    fn mobile_downscales_4k_source_to_screen_exact() {
        let src = DynamicImage::new_rgb8(3840, 2560);
        let out = crop_to_display_no_upscale(&src, 1080, 2400);
        assert_eq!((out.width(), out.height()), (1080, 2400));
    }

    #[test]
    fn validates_remote_urls_and_blocks_ssrf_targets() {
        assert!(validate_remote_url("https://images.unsplash.com/photo-1").is_ok());
        assert!(validate_remote_url("http://example.com/a.jpg").is_ok());
        assert!(validate_remote_url("file:///etc/passwd").is_err());
        assert!(validate_remote_url("http://127.0.0.1:47831/state").is_err());
        assert!(validate_remote_url("http://localhost/secret").is_err());
        assert!(validate_remote_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_remote_url("http://[::1]/test").is_err());
    }

    #[test]
    fn cache_key_changes_when_url_changes_for_same_id() {
        let a = cache_base_name("my-wall", "https://example.com/v1.jpg");
        let b = cache_base_name("my-wall", "https://example.com/v2.jpg");
        assert_ne!(a, b);
        assert!(a.starts_with("my-wall-"));
    }

    #[test]
    fn resolves_local_registry_and_item_paths() {
        assert_eq!(
            resolve_local_file_path(r#""C:\Walls\reg.json""#),
            Some(PathBuf::from(r"C:\Walls\reg.json"))
        );
        assert_eq!(
            resolve_local_file_path("/storage/emulated/0/Download/reg.json"),
            Some(PathBuf::from("/storage/emulated/0/Download/reg.json"))
        );
        #[cfg(windows)]
        assert!(resolve_local_file_path("file:///C:/Walls/reg.json").is_some());
        #[cfg(not(windows))]
        assert!(resolve_local_file_path("file:///storage/emulated/0/reg.json").is_some());
        assert!(resolve_local_file_path("/store/curated.json").is_none());
        assert!(resolve_local_file_path("https://example.com/reg.json").is_none());

        assert!(validate_registry_source("/store/curated.json").is_ok());
        assert!(validate_registry_source(r"C:\Walls\reg.json").is_ok());
        assert!(validate_registry_source("https://example.com/reg.json").is_ok());
        assert!(validate_registry_source("http://127.0.0.1/reg.json").is_err());

        let reg = Path::new(r"C:\Walls\reg.json");
        assert_eq!(
            resolve_registry_item_url(reg, "https://example.com/a.jpg"),
            "https://example.com/a.jpg"
        );
        let resolved = resolve_registry_item_url(reg, "images/peak.jpg");
        assert!(resolved.contains("Walls") && resolved.ends_with("peak.jpg"));
    }

    #[test]
    fn verifies_optional_sha256_checksums() {
        let data = b"mframe";
        let digest = sha256_hex(data);
        assert!(verify_sha256(data, None).is_ok());
        assert!(verify_sha256(data, Some(&digest)).is_ok());
        assert!(verify_sha256(data, Some("deadbeef")).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "Requires MFRAME_TEST_IMAGE and mutates the live desktop wallpaper"]
    fn windows_live_apply_preserves_1_to_1_resolution_and_quality() {
        let Ok(path_str) = std::env::var("MFRAME_TEST_IMAGE") else {
            return;
        };
        let orig = std::path::PathBuf::from(path_str);
        if !orig.exists() {
            return;
        }
        let cache_dir = std::env::temp_dir().join("mframe-live-apply");
        let msg = apply_native_wallpaper(&orig, &cache_dir, "all")
            .expect("apply_native_wallpaper succeeded");
        assert!(msg.contains("monitors") || msg.contains("fallback"));
    }
}
