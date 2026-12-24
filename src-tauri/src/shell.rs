//! Windows shell behaviour: the tray icon and starting with Windows.

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::live;

/// Passed by the startup entry so the app opens in the tray only.
pub const HIDDEN_ARG: &str = "--hidden";

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open MFrame", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop video wallpaper", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit MFrame", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &stop, &quit])?;

    let mut tray = TrayIconBuilder::new()
        .tooltip("MFrame")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "stop" => live::stop(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(target_os = "windows")]
mod startup {
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ, RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW,
    };
    use windows::core::{PCWSTR, w};

    const KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    const NAME: PCWSTR = w!("MFrame");

    pub fn enabled() -> bool {
        unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                KEY,
                NAME,
                RRF_RT_REG_SZ,
                None,
                None,
                None,
            ) == ERROR_SUCCESS
        }
    }

    pub fn set(enabled: bool) -> Result<(), String> {
        let status = if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let command: Vec<u16> = format!("\"{}\" {}", exe.display(), super::HIDDEN_ARG)
                .encode_utf16()
                .chain(Some(0))
                .collect();
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    KEY,
                    NAME,
                    REG_SZ.0,
                    Some(command.as_ptr().cast()),
                    (command.len() * 2) as u32,
                )
            }
        } else {
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, KEY, NAME) }
        };
        if status == ERROR_SUCCESS || (!enabled && status == ERROR_FILE_NOT_FOUND) {
            Ok(())
        } else {
            Err(format!(
                "Windows refused the startup setting ({})",
                status.0
            ))
        }
    }
}

#[tauri::command]
pub fn get_startup() -> bool {
    #[cfg(target_os = "windows")]
    return startup::enabled();
    #[cfg(not(target_os = "windows"))]
    false
}

#[tauri::command]
pub fn set_startup(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    return startup::set(enabled);
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Err("Starting with the system is only available on Windows.".to_string())
    }
}
