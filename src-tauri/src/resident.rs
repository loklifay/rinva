use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuEvent, MenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct TrayState {
    icon: Mutex<Option<TrayIcon>>,
    /// Gives each icon its own id, so removing the replaced icon cannot find its replacement.
    builds: AtomicU64,
}

const MENU_OPEN: &str = "tray-open";
const MENU_QUIT: &str = "tray-quit";

/// Tray menu labels, already localized by the frontend.
pub struct TrayLabels {
    pub open: String,
    pub quit: String,
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        crate::startup::move_hidden_window_to_cursor_monitor(&window);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Asks the frontend to flush unsaved settings and quit; exits after 2 s if the webview is silent.
fn request_quit(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("app-quit", ());
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        handle.exit(0);
    });
}

/// Registered once on the app builder: Tauri keeps the handlers of a tray builder for the life
/// of the app, so they would pile up with every rebuild.
pub fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id.as_ref() {
        MENU_OPEN => show_window(app),
        MENU_QUIT => request_quit(app),
        _ => {}
    }
}

pub fn on_tray_icon_event(app: &AppHandle, event: TrayIconEvent) {
    if matches!(event, TrayIconEvent::DoubleClick { .. }) {
        show_window(app);
    }
}

fn create_tray(app: &AppHandle, labels: &TrayLabels, id: String) -> tauri::Result<TrayIcon> {
    let open = MenuItem::with_id(app, MENU_OPEN, &labels.open, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, &labels.quit, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut builder = TrayIconBuilder::with_id(id)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Rinva");
    if let Some(icon) = crate::app_icon::current_image(app) {
        builder = builder.icon(icon);
    }
    builder.build(app)
}

pub fn set_tray_icon(app: &AppHandle, icon: Image<'static>) {
    let tray = app.state::<TrayState>().icon.lock().clone();
    if let Some(tray) = tray
        && let Err(error) = tray.set_icon(Some(icon))
    {
        tracing::warn!("failed to change the tray icon: {error}");
    }
}

/// Creates the tray icon on the frontend's call, since only it has the localized labels.
#[tauri::command]
pub fn set_resident_mode(
    app: AppHandle,
    enabled: bool,
    open_label: String,
    quit_label: String,
) -> Result<(), String> {
    let state = app.state::<TrayState>();
    let replacement = if enabled {
        let labels = TrayLabels {
            open: open_label,
            quit: quit_label,
        };
        let id = format!("main-{}", state.builds.fetch_add(1, Ordering::Relaxed));
        // The native Windows menu does not pick up changed labels, so the tray is rebuilt.
        // The old icon stays until the new one exists, so a failure keeps a way back to the window.
        Some(create_tray(&app, &labels, id).map_err(|e| e.to_string())?)
    } else {
        None
    };
    let replaced = std::mem::replace(&mut *state.icon.lock(), replacement);
    if let Some(replaced) = replaced {
        // The app holds its own reference to every icon, so dropping ours leaves it in the tray.
        drop(app.remove_tray_by_id(replaced.id()));
    }
    Ok(())
}

/// Whether hiding the window leaves an icon to bring it back.
#[tauri::command]
pub fn resident_tray_active(state: tauri::State<'_, TrayState>) -> bool {
    state.icon.lock().is_some()
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}
