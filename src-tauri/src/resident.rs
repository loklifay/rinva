use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        crate::startup::move_hidden_window_to_cursor_monitor(&window);
        // `notify_first_frame` shows the window first, showing it earlier flashes white.
        if app.state::<crate::startup::MainWindowShown>().shown() {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
}

/// How long the webview may leave a quit request unacknowledged. `unsaved` is not the shorter one.
#[derive(Clone, Copy)]
struct QuitLimits {
    saved: Duration,
    unsaved: Duration,
}

/// The longer limit outlasts a synchronous designer operation, which blocks the webview for seconds.
const QUIT_LIMITS: QuitLimits = QuitLimits {
    saved: Duration::from_secs(2),
    unsaved: Duration::from_secs(30),
};

/// Numbers tray quit requests, so an acknowledgment of an earlier request does not cover a later one.
#[derive(Default)]
pub struct QuitRequests {
    issued: AtomicU64,
    acknowledged: AtomicU64,
    unsaved_work: AtomicBool,
}

impl QuitRequests {
    /// `None` while the last request still waits for the webview: it needs no second timer.
    fn issue(&self) -> Option<u64> {
        let acknowledged = self.acknowledged.load(Ordering::SeqCst);
        let request = acknowledged + 1;
        self.issued
            .compare_exchange(acknowledged, request, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
            .then_some(request)
    }

    fn acknowledge(&self, request: u64) {
        self.acknowledged.fetch_max(request, Ordering::SeqCst);
    }

    fn is_acknowledged(&self, request: u64) -> bool {
        self.acknowledged.load(Ordering::SeqCst) >= request
    }

    /// Waits out the limit. Returns whether the webview left `request` unacknowledged.
    async fn expires(&self, request: u64, limits: QuitLimits) -> bool {
        tokio::time::sleep(limits.saved).await;
        if !self.is_acknowledged(request) && self.unsaved_work.load(Ordering::SeqCst) {
            tokio::time::sleep(limits.unsaved.saturating_sub(limits.saved)).await;
        }
        !self.is_acknowledged(request)
    }
}

/// Asks the frontend to settle unsaved work and quit. Exits by [`QUIT_LIMITS`] only if the webview
/// has not acknowledged the request: after that the user's answer decides, and it may be a refusal.
fn request_quit(app: &AppHandle) {
    let Some(request) = app.state::<QuitRequests>().issue() else {
        return;
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("app-quit", request);
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let requests = handle.state::<QuitRequests>();
        if requests.expires(request, QUIT_LIMITS).await {
            handle.exit(0);
        }
    });
}

/// Whether quitting may lose work. The frontend reports every change and, after a page load, the
/// current value.
#[tauri::command]
pub fn set_unsaved_work(requests: tauri::State<'_, QuitRequests>, unsaved: bool) {
    requests.unsaved_work.store(unsaved, Ordering::SeqCst);
}

#[tauri::command]
pub fn acknowledge_quit(requests: tauri::State<'_, QuitRequests>, request: u64) {
    requests.acknowledge(request);
}

/// For a question that must be answered before quitting while the window is hidden in the tray.
#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    show_window(&app);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acknowledged_request_does_not_cover_a_later_one() {
        let requests = QuitRequests::default();
        let first = requests.issue().expect("first request");
        requests.acknowledge(first);
        let second = requests.issue().expect("second request");

        assert!(requests.is_acknowledged(first));
        assert!(!requests.is_acknowledged(second));
    }

    #[test]
    fn late_acknowledgment_of_an_earlier_request_keeps_the_later_one() {
        let requests = QuitRequests::default();
        let first = requests.issue().expect("first request");
        requests.acknowledge(first);
        let second = requests.issue().expect("second request");

        requests.acknowledge(second);
        requests.acknowledge(first);

        assert!(requests.is_acknowledged(second));
    }

    #[test]
    fn a_repeated_quit_joins_the_request_that_still_waits() {
        let requests = QuitRequests::default();
        let first = requests.issue().expect("first request");

        assert_eq!(requests.issue(), None);
        requests.acknowledge(first);
        assert!(requests.issue().is_some());
    }

    #[tokio::test]
    async fn only_unsaved_work_gets_the_longer_limit() {
        let hour = Duration::from_secs(60 * 60);
        let limits = QuitLimits {
            saved: Duration::ZERO,
            unsaved: hour,
        };
        let requests = QuitRequests::default();
        let request = requests.issue().expect("request");

        assert!(requests.expires(request, limits).await);

        requests.unsaved_work.store(true, Ordering::SeqCst);
        let waiting = requests.expires(request, limits);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), waiting)
                .await
                .is_err(),
            "unsaved work must keep the request waiting"
        );

        requests.acknowledge(request);
        assert!(!requests.expires(request, limits).await);
    }

    #[tokio::test]
    async fn a_silent_webview_with_unsaved_work_does_not_keep_the_app_forever() {
        let limits = QuitLimits {
            saved: Duration::ZERO,
            unsaved: Duration::from_millis(1),
        };
        let requests = QuitRequests::default();
        requests.unsaved_work.store(true, Ordering::SeqCst);
        let request = requests.issue().expect("request");

        assert!(requests.expires(request, limits).await);
    }
}
