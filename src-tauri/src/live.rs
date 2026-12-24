//! Video wallpapers on Windows and Android.
//!
//! Windows has no API for them, so a borderless webview is placed inside the desktop,
//! under the icons and over the still wallpaper. The item's still image is applied as
//! usual first, so it shows whenever the video is not running.
//!
//! Android plays them in `LiveWallpaperService.kt`, which replaces the still. The user
//! confirms it once on a system screen. Other platforms keep the still only.

use std::path::{Path, PathBuf};

use tauri::AppHandle;

use crate::wallpaper;

/// Largest video file that is played or downloaded.
const MAX_VIDEO_BYTES: u64 = 200 * 1024 * 1024;
/// Downloaded videos are pruned, oldest first, above this size.
const MAX_VIDEO_CACHE_BYTES: u64 = 500 * 1024 * 1024;

pub const SUPPORTED: bool = cfg!(any(target_os = "windows", target_os = "android"));

/// The file extension for the video container `head` starts, if it is one we play.
fn video_extension(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        Some("mp4")
    } else if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        Some("webm")
    } else {
        None
    }
}

/// Returns the file extension for the video at `path` if it may be played.
pub async fn check_local(path: &Path) -> Result<&'static str, String> {
    use tokio::io::AsyncReadExt;
    let fail = |e: std::io::Error| format!("Could not read video '{}': {e}", path.display());
    let mut file = tokio::fs::File::open(path).await.map_err(fail)?;
    let meta = file.metadata().await.map_err(fail)?;
    if !meta.is_file() || meta.len() > MAX_VIDEO_BYTES {
        return Err(format!(
            "Video is not a file of at most {} MB: '{}'",
            MAX_VIDEO_BYTES / (1024 * 1024),
            path.display()
        ));
    }
    let mut head = [0u8; 12];
    file.read_exact(&mut head).await.map_err(fail)?;
    video_extension(&head).ok_or_else(|| "Video wallpapers must be MP4 or WebM files.".to_string())
}

fn prune(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<_> = entries
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            Some((e.path(), meta.len(), meta.modified().ok()?))
        })
        .collect();
    let mut total: u64 = files.iter().map(|(_, len, _)| len).sum();
    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, len, _) in files {
        if total <= MAX_VIDEO_CACHE_BYTES {
            break;
        }
        if path != keep && std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// The copy of `source` that was downloaded before, if it is still there.
pub async fn cached(cache_dir: &Path, id: &str, source: &str) -> Option<PathBuf> {
    let name = wallpaper::cache_base_name(id, source);
    for ext in ["mp4", "webm"] {
        let file = cache_dir.join("videos").join(format!("{name}.{ext}"));
        if check_local(&file).await.is_ok() {
            return Some(file);
        }
    }
    None
}

/// Returns a checked local file for `source`: a local path, a bundled `/store/` asset
/// or a public HTTP(S) URL, which is downloaded once into the cache. For a video on a
/// paired device, `peer` is the request that fetches it and `source` only names it.
pub async fn prepare(
    client: &reqwest::Client,
    app: Option<&AppHandle>,
    cache_dir: &Path,
    id: &str,
    source: &str,
    peer: Option<reqwest::RequestBuilder>,
) -> Result<PathBuf, String> {
    if peer.is_none()
        && let Some(path) = wallpaper::resolve_local_file_path(source)
    {
        check_local(&path).await?;
        return Ok(path);
    }

    let dir = cache_dir.join("videos");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Failed to create video cache: {e}"))?;
    if let Some(cached) = cached(cache_dir, id, source).await {
        return Ok(cached);
    }
    let name = wallpaper::cache_base_name(id, source);

    let too_big = || "Video is larger than the 200 MB limit.".to_string();
    let part = dir.join(format!("{name}.part"));
    let save = |e: std::io::Error| format!("Failed to save video: {e}");

    if peer.is_none() && source.trim().starts_with("/store/") {
        let asset = app
            .and_then(|app| {
                let key = source.trim().trim_start_matches('/').to_string();
                app.asset_resolver().get(key)
            })
            .ok_or_else(|| format!("Bundled video not found: {source}"))?;
        tokio::fs::write(&part, asset.bytes()).await.map_err(save)?;
    } else {
        use tokio::io::AsyncWriteExt;
        let request = match peer {
            Some(request) => request,
            None => client.get(wallpaper::validate_remote_url(source)?),
        };
        let mut response = request
            .timeout(std::time::Duration::from_secs(600))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| format!("Failed to download video: {e}"))?;
        if response
            .content_length()
            .is_some_and(|n| n > MAX_VIDEO_BYTES)
        {
            return Err(too_big());
        }
        let mut file = tokio::fs::File::create(&part).await.map_err(save)?;
        let mut written = 0u64;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("Failed to download video: {e}"))?
        {
            written += chunk.len() as u64;
            if written > MAX_VIDEO_BYTES {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
                return Err(too_big());
            }
            file.write_all(&chunk).await.map_err(save)?;
        }
        file.flush().await.map_err(save)?;
    }

    let extension = match check_local(&part).await {
        Ok(extension) => extension,
        Err(err) => {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(err);
        }
    };
    let out = dir.join(format!("{name}.{extension}"));
    tokio::fs::rename(&part, &out).await.map_err(save)?;
    prune(&dir, &out);
    Ok(out)
}

#[cfg(target_os = "windows")]
mod desktop {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, MONITORINFO,
        MonitorFromPoint, MonitorFromWindow, RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE,
        RedrawWindow,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, FindWindowW, GWL_EXSTYLE, GWL_STYLE, GetClassNameW, GetForegroundWindow,
        GetParent, GetSystemMetrics, GetWindowLongPtrW, GetWindowRect, IsWindow, IsWindowVisible,
        IsZoomed, LWA_ALPHA, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SMTO_NORMAL, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_SHOWWINDOW, SendMessageTimeoutW, SetLayeredWindowAttributes, SetParent,
        SetWindowLongPtrW, SetWindowPos, WS_CAPTION, WS_CHILD, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_NOREDIRECTIONBITMAP, WS_EX_TOOLWINDOW, WS_POPUP, WS_THICKFRAME,
    };
    use windows::core::w;

    struct Playing {
        video: PathBuf,
        label: String,
    }

    static PLAYING: Mutex<Option<Playing>> = Mutex::new(None);
    static WATCHING: AtomicBool = AtomicBool::new(false);
    static WINDOWS: AtomicU32 = AtomicU32::new(0);

    /// Which desktop window to sit in, and which window to sit under there.
    struct Slot {
        parent: HWND,
        below: Option<HWND>,
    }

    fn find_slot() -> Option<Slot> {
        unsafe {
            let progman = FindWindowW(w!("Progman"), None).ok()?;
            // Asks Explorer for the separate wallpaper layer, if it has none yet.
            let _ = SendMessageTimeoutW(
                progman,
                0x052C,
                WPARAM(0xD),
                LPARAM(1),
                SMTO_NORMAL,
                1000,
                None,
            );
            let icons = FindWindowExW(Some(progman), None, w!("SHELLDLL_DefView"), None).ok();
            let layered_desktop =
                GetWindowLongPtrW(progman, GWL_EXSTYLE) as u32 & WS_EX_NOREDIRECTIONBITMAP.0 != 0;
            if let Some(icons) = icons
                && layered_desktop
            {
                // Windows 11 24H2 and later: icons and wallpaper are both inside Progman.
                return Some(Slot {
                    parent: progman,
                    below: Some(icons),
                });
            }
            // Earlier layout: a WorkerW follows the top-level window that hosts the icons.
            let mut host = None;
            while let Ok(next) = FindWindowExW(None, host, w!("WorkerW"), None) {
                if FindWindowExW(Some(next), None, w!("SHELLDLL_DefView"), None).is_ok() {
                    let parent = FindWindowExW(None, Some(next), w!("WorkerW"), None).ok()?;
                    return Some(Slot {
                        parent,
                        below: None,
                    });
                }
                host = Some(next);
            }
            let parent = FindWindowExW(None, Some(progman), w!("WorkerW"), None).ok()?;
            Some(Slot {
                parent,
                below: None,
            })
        }
    }

    fn primary_monitor() -> RECT {
        unsafe {
            let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let _ = GetMonitorInfoW(monitor, &mut info);
            info.rcMonitor
        }
    }

    fn handle(window: &WebviewWindow) -> Option<HWND> {
        window.hwnd().ok().map(|h| HWND(h.0 as _))
    }

    fn attach(hwnd: HWND) -> Result<(), String> {
        let slot = find_slot().ok_or("Could not find the Windows desktop to play on.")?;
        let screen = primary_monitor();
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            let style = style & !(WS_POPUP.0 | WS_CAPTION.0 | WS_THICKFRAME.0) | WS_CHILD.0;
            SetWindowLongPtrW(hwnd, GWL_STYLE, style as isize);
            let extra = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32
                | WS_EX_LAYERED.0
                | WS_EX_TOOLWINDOW.0
                | WS_EX_NOACTIVATE.0;
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, extra as isize);
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            SetParent(hwnd, Some(slot.parent))
                .map_err(|e| format!("Could not place the video on the desktop: {e}"))?;
            SetWindowPos(
                hwnd,
                slot.below,
                screen.left - GetSystemMetrics(SM_XVIRTUALSCREEN),
                screen.top - GetSystemMetrics(SM_YVIRTUALSCREEN),
                screen.right - screen.left,
                screen.bottom - screen.top,
                SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
            )
            .map_err(|e| format!("Could not size the video wallpaper: {e}"))?;
        }
        Ok(())
    }

    fn open(app: &AppHandle, video: &Path) -> Result<String, String> {
        let label = format!("live-{}", WINDOWS.fetch_add(1, Ordering::Relaxed));
        let source = serde_json::to_string(&video.to_string_lossy()).map_err(|e| e.to_string())?;
        // Its own profile: browser switches must match between windows that share one.
        let profile = app
            .path()
            .app_local_data_dir()
            .map_err(|e| e.to_string())?
            .join("live-webview");
        let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("live.html".into()))
            .initialization_script(format!("window.__MFRAME_VIDEO__ = {source};"))
            .data_directory(profile)
            // Behind the icons it can look covered to the webview, which would freeze it.
            .additional_browser_args(
                "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,\
                 CalculateNativeWinOcclusion --autoplay-policy=no-user-gesture-required",
            )
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .skip_taskbar(true)
            .focused(false)
            .position(-32000.0, -32000.0)
            .build()
            .map_err(|e| format!("Could not open the video wallpaper: {e}"))?;
        let hwnd = handle(&window).ok_or("The video wallpaper window has no handle.")?;
        if let Err(err) = attach(hwnd) {
            let _ = window.destroy();
            return Err(err);
        }
        Ok(label)
    }

    fn repaint_desktop() {
        if let Some(slot) = find_slot() {
            unsafe {
                let _ = RedrawWindow(
                    Some(slot.parent),
                    None,
                    None,
                    RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN,
                );
            }
        }
    }

    /// Whether the window in use hides the primary screen's desktop.
    fn desktop_covered() -> bool {
        unsafe {
            let window = GetForegroundWindow();
            if window.is_invalid() || !IsWindowVisible(window).as_bool() {
                return false;
            }
            let mut class = [0u16; 64];
            let len = GetClassNameW(window, &mut class).max(0) as usize;
            let class = String::from_utf16_lossy(&class[..len]);
            if matches!(
                class.as_str(),
                "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
            ) {
                return false;
            }
            let screen = primary_monitor();
            let on = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
            let primary = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            if on != primary {
                return false;
            }
            let mut rect = RECT::default();
            IsZoomed(window).as_bool()
                || (GetWindowRect(window, &mut rect).is_ok()
                    && rect.left <= screen.left
                    && rect.top <= screen.top
                    && rect.right >= screen.right
                    && rect.bottom >= screen.bottom)
        }
    }

    /// Pauses the video while it cannot be seen, and puts it back if Explorer restarts.
    fn watch(app: AppHandle) {
        if WATCHING.swap(true, Ordering::Relaxed) {
            return;
        }
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(std::time::Duration::from_secs(1));
                let Some((video, label)) = PLAYING
                    .lock()
                    .ok()
                    .and_then(|p| p.as_ref().map(|p| (p.video.clone(), p.label.clone())))
                else {
                    continue;
                };
                let window = app.get_webview_window(&label);
                let in_place = window.as_ref().and_then(handle).is_some_and(|hwnd| unsafe {
                    IsWindow(Some(hwnd)).as_bool()
                        && GetParent(hwnd).ok() == find_slot().map(|s| s.parent)
                });
                if !in_place {
                    if let Some(old) = window {
                        let _ = old.destroy();
                    }
                    match open(&app, &video) {
                        Ok(label) => set_playing(Some(Playing { video, label })),
                        Err(err) => log::warn!("{err}"),
                    }
                    continue;
                }
                // Sent every time, not only on change: a page still loading misses a call.
                if let Some(window) = window {
                    let paused = desktop_covered();
                    let _ = window.eval(format!("window.setPaused && window.setPaused({paused})"));
                }
            }
        });
    }

    fn set_playing(next: Option<Playing>) {
        if let Ok(mut playing) = PLAYING.lock() {
            *playing = next;
        }
    }

    fn remembered(app: &AppHandle) -> Option<PathBuf> {
        app.path().app_data_dir().ok().map(|d| d.join("live.json"))
    }

    pub fn is_active() -> bool {
        PLAYING.lock().is_ok_and(|p| p.is_some())
    }

    /// Plays `video` on the desktop and remembers it for the next launch.
    /// Must not be called on the main thread: creating a window there deadlocks.
    pub fn start(app: &AppHandle, video: &Path) -> Result<(), String> {
        app.asset_protocol_scope()
            .allow_file(video)
            .map_err(|e| format!("Could not open the video: {e}"))?;

        let current = PLAYING
            .lock()
            .ok()
            .and_then(|p| p.as_ref().map(|p| p.label.clone()))
            .and_then(|label| app.get_webview_window(&label).map(|w| (label, w)));
        let label = match current {
            Some((label, window)) => {
                let source =
                    serde_json::to_string(&video.to_string_lossy()).map_err(|e| e.to_string())?;
                window
                    .eval(format!("window.show({source})"))
                    .map_err(|e| format!("Could not change the video: {e}"))?;
                label
            }
            None => open(app, video)?,
        };
        set_playing(Some(Playing {
            video: video.to_path_buf(),
            label,
        }));
        if let Some(file) = remembered(app)
            && let Ok(json) = serde_json::to_string(video)
        {
            let _ = std::fs::write(file, json);
        }
        watch(app.clone());
        Ok(())
    }

    pub fn stop(app: &AppHandle) {
        if let Some(file) = remembered(app) {
            let _ = std::fs::remove_file(file);
        }
        let label = PLAYING
            .lock()
            .ok()
            .and_then(|mut p| p.take().map(|p| p.label));
        if let Some(window) = label.and_then(|l| app.get_webview_window(&l)) {
            let _ = window.destroy();
            repaint_desktop();
        }
    }

    /// Brings back the video that was playing when the app last ran.
    pub fn restore(app: &AppHandle) {
        let video = remembered(app)
            .and_then(|file| std::fs::read_to_string(file).ok())
            .and_then(|json| serde_json::from_str::<PathBuf>(&json).ok())
            .filter(|video| video.is_file());
        if let Some(video) = video
            && let Err(err) = start(app, &video)
        {
            log::warn!("{err}");
        }
    }
}

#[cfg(target_os = "android")]
mod android {
    use std::mem::ManuallyDrop;
    use std::path::Path;

    use jni::objects::{JClass, JObject, JString, JValue};
    use jni::{Env, JavaVM, jni_sig, jni_str};
    use tauri::AppHandle;

    struct Failure(String);
    impl From<jni::errors::Error> for Failure {
        fn from(err: jni::errors::Error) -> Self {
            Self(format!("Live wallpaper error: {err}"))
        }
    }

    /// Runs `call` with the app context and one of the app's Kotlin classes.
    fn with_bridge<T>(
        class: &str,
        call: impl FnOnce(&mut Env<'_>, &JObject<'_>, &JClass<'_>) -> Result<T, Failure>,
    ) -> Result<T, String> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) };
        vm.attach_current_thread(|env| -> Result<T, Failure> {
            // The reference belongs to ndk_context and must not be deleted here.
            let context =
                ManuallyDrop::new(unsafe { JObject::from_raw(env, ctx.context().cast()) });
            let mut run = || -> Result<JClass<'_>, Failure> {
                // This thread only knows system classes, so ask the app's own loader.
                let loader = env
                    .call_method(
                        &*context,
                        jni_str!("getClassLoader"),
                        jni_sig!("()Ljava/lang/ClassLoader;"),
                        &[],
                    )?
                    .l()?;
                let name = env.new_string(format!("com.modesthumanbrands.mframe.{class}"))?;
                let class = env
                    .call_method(
                        &loader,
                        jni_str!("loadClass"),
                        jni_sig!("(Ljava/lang/String;)Ljava/lang/Class;"),
                        &[JValue::Object(&name)],
                    )?
                    .l()?;
                Ok(env.cast_local::<JClass>(class)?)
            };
            let class = run()?;
            let result = call(env, &context, &class);
            if result.is_err() {
                env.exception_describe();
                env.exception_clear();
            }
            result
        })
        .map_err(|e| e.0)
    }

    pub struct Shown {
        pub message: String,
        /// The lock screen was asked for too, but needs the still image set on its own.
        pub lock_needs_still: bool,
    }

    /// Shows `file`, a video or with `still` an image, through the live wallpaper service.
    /// An error means nothing changed, so the still should be applied the usual way.
    pub fn show(file: &Path, cover_lock: bool, still: bool) -> Result<Shown, String> {
        let path = file
            .to_str()
            .ok_or_else(|| "The file path is not valid UTF-8.".to_string())?;
        let outcome = with_bridge("LiveWallpaper", |env, context, class| {
            let path = env.new_string(path)?;
            let result = env
                .call_static_method(
                    class,
                    jni_str!("show"),
                    jni_sig!("(Landroid/content/Context;Ljava/lang/String;ZZ)Ljava/lang/String;"),
                    &[
                        JValue::Object(context),
                        JValue::Object(&path),
                        JValue::Bool(cover_lock),
                        JValue::Bool(still),
                    ],
                )?
                .l()?;
            Ok(env.cast_local::<JString>(result)?.try_to_string(env)?)
        })?;
        let (state, lock_needs_still) = match outcome.strip_suffix("-home") {
            Some(state) => (state, true),
            None => (outcome.as_str(), false),
        };
        let shown = |message: &str| {
            Ok(Shown {
                message: message.to_string(),
                lock_needs_still,
            })
        };
        match state {
            "playing" if still => shown("Wallpaper applied."),
            "playing" => shown("Live wallpaper applied."),
            "confirm" => shown("Confirm the live wallpaper on the Android screen."),
            "inactive" => Err("MFrame is not the live wallpaper.".to_string()),
            "background" => Err("Open MFrame and set it there once to make it move.".to_string()),
            _ => Err("This device has no live wallpapers.".to_string()),
        }
    }

    /// Opens Android's installer with an update of this app.
    pub fn open_installer(apk: &Path) -> Result<(), String> {
        let path = apk
            .to_str()
            .ok_or_else(|| "The file path is not valid UTF-8.".to_string())?;
        let outcome = with_bridge("AppInstaller", |env, context, class| {
            let path = env.new_string(path)?;
            let result = env
                .call_static_method(
                    class,
                    jni_str!("open"),
                    jni_sig!("(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;"),
                    &[JValue::Object(context), JValue::Object(&path)],
                )?
                .l()?;
            Ok(env.cast_local::<JString>(result)?.try_to_string(env)?)
        })?;
        match outcome.as_str() {
            "opened" => Ok(()),
            "background" => Err("The update is ready. Tap Update again to install it.".to_string()),
            "invalid" => Err("The downloaded file is not a newer MFrame.".to_string()),
            _ => Err("This device cannot install the update.".to_string()),
        }
    }

    pub fn stop(_app: &AppHandle) {
        let cleaned = with_bridge("LiveWallpaper", |env, context, class| {
            env.call_static_method(
                class,
                jni_str!("cleanUp"),
                jni_sig!("(Landroid/content/Context;)V"),
                &[JValue::Object(context)],
            )?;
            Ok(())
        });
        if let Err(err) = cleaned {
            log::warn!("{err}");
        }
    }
}

#[cfg(target_os = "android")]
pub use android::*;

#[cfg(not(any(target_os = "windows", target_os = "android")))]
mod desktop {
    use std::path::Path;

    use tauri::AppHandle;

    pub fn start(_app: &AppHandle, _video: &Path) -> Result<(), String> {
        Ok(())
    }

    pub fn stop(_app: &AppHandle) {}
}

#[cfg(not(target_os = "android"))]
pub use desktop::*;

#[cfg(test)]
mod tests {
    use super::video_extension;

    #[test]
    fn only_video_containers_are_accepted() {
        assert_eq!(video_extension(b"\0\0\0\x20ftypisom"), Some("mp4"));
        assert_eq!(
            video_extension(&[0x1A, 0x45, 0xDF, 0xA3, 0, 0]),
            Some("webm")
        );
        assert_eq!(video_extension(b"\xFF\xD8\xFF\xE0JFIF\0\0\0\0"), None);
        assert_eq!(video_extension(b""), None);
    }
}
