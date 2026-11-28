use std::time::Duration;

use parking_lot::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct TrayState(Mutex<Option<TrayIcon>>);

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

fn create_tray(app: &AppHandle, labels: &TrayLabels) -> tauri::Result<TrayIcon> {
    let open = MenuItem::with_id(app, "open", &labels.open, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", &labels.quit, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Rinva")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_window(app),
            "quit" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::DoubleClick { .. }) {
                show_window(tray.app_handle());
            }
        });
    if let Some(icon) = crate::app_icon::current_image(app) {
        builder = builder.icon(icon);
    }
    builder.build(app)
}

pub fn set_tray_icon(app: &AppHandle, icon: Image<'static>) {
    let tray = app.state::<TrayState>().0.lock().clone();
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
    let mut guard = state.0.lock();
    if enabled {
        let labels = TrayLabels {
            open: open_label,
            quit: quit_label,
        };
        // The native Windows menu does not pick up changed labels, so the tray is rebuilt.
        *guard = None;
        *guard = Some(create_tray(&app, &labels).map_err(|e| e.to_string())?);
    } else {
        *guard = None;
    }
    Ok(())
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}
