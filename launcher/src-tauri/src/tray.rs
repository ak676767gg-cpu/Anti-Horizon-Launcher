// While a game runs, the launcher can wait in the taskbar corner (the notification area) instead of on the taskbar:
// its window is hidden and asked to use as little memory as it can, and the icon brings it back or stops the game.
// When the last game closes, the window comes back by itself.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

/// The window is hidden in the tray right now.
static HIDDEN: AtomicBool = AtomicBool::new(false);
const TRAY: &str = "playing";

/// Asks the window's browser engine to give memory back while nobody sees it (Windows' WebView2 only).
fn memory(w: &tauri::WebviewWindow, low: bool) {
    #[cfg(windows)]
    let _ = w.with_webview(move |view| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows::core::Interface;
        if let Ok(core) = view.controller().CoreWebView2() {
            if let Ok(v19) = core.cast::<ICoreWebView2_19>() {
                let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
                let _ = v19.SetMemoryUsageTargetLevel(level);
            }
        }
    });
    #[cfg(not(windows))]
    let _ = (w, low);
}

pub fn show(app: &AppHandle) {
    HIDDEN.store(false, Ordering::SeqCst);
    let _ = app.remove_tray_by_id(TRAY);
    if let Some(w) = app.get_webview_window("main") {
        memory(&w, false);
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Open, a Stop line for each running game, Quit.
fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(app, "open", "Open Anti Horizon", true, None::<&str>)?)?;
    let running = crate::mc::running_ids();
    if !running.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        for id in running {
            let name = crate::mc::load_instance(&id).map(|i| i.name).unwrap_or_else(|_| id.clone());
            menu.append(&MenuItem::with_id(app, format!("stop:{id}"), format!("Close {name}"), true, None::<&str>)?)?;
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit the launcher", true, None::<&str>)?)?;
    Ok(menu)
}

fn put_icon(app: &AppHandle) -> tauri::Result<()> {
    let m = menu(app)?;
    if let Some(tray) = app.tray_by_id(TRAY) {
        return tray.set_menu(Some(m));
    }
    let mut b = TrayIconBuilder::with_id(TRAY)
        .tooltip("Anti Horizon Launcher: Minecraft is running")
        .menu(&m)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            match id.as_str() {
                "open" => show(app),
                "quit" => app.exit(0),
                _ => {
                    if let Some(game) = id.strip_prefix("stop:") {
                        // The window asks first: what isn't saved yet would be lost.
                        show(app);
                        let _ = tauri::Emitter::emit(app, "ask-stop", game.to_string());
                    }
                }
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    b.build(app).map(|_| ())
}

/// A game started: with the tray switch on (Settings), the window goes to the tray. Returns whether it did.
pub fn game_started(app: &AppHandle) -> bool {
    if !crate::store::load_settings().wait_in_tray {
        return false;
    }
    let Some(w) = app.get_webview_window("main") else { return false };
    if put_icon(app).is_err() {
        return false;
    }
    HIDDEN.store(true, Ordering::SeqCst);
    let _ = w.hide();
    memory(&w, true);
    true
}

/// A game closed: the window comes back once no game is running; until then the menu loses that game's line.
pub fn game_ended(app: &AppHandle) {
    if !HIDDEN.load(Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    // Menus belong to the window thread.
    let handle = app.clone();
    let _ = handle.run_on_main_thread(move || {
        if crate::mc::any_running() {
            let _ = put_icon(&app);
        } else {
            show(&app);
        }
    });
}
