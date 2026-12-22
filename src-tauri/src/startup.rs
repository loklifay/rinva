use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Deserialize;
use tauri::{
    AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::models::{AppSettings, Theme};

const DEFAULT_LOGICAL_SIZE: (f64, f64) = (1280.0, 800.0);
/// Shows the window even if the frontend never sends `notify_first_frame`.
const SHOW_FALLBACK: Duration = Duration::from_millis(1500);

#[derive(Default)]
pub struct MainWindowShown(AtomicBool);

impl MainWindowShown {
    pub fn shown(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Record format of `tauri-plugin-window-state`, in physical pixels.
#[derive(Debug, Clone, Copy, Deserialize, Default)]
struct SavedWindowState {
    #[serde(default)]
    width: u32,
    #[serde(default)]
    height: u32,
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(default)]
    prev_x: i32,
    #[serde(default)]
    prev_y: i32,
    #[serde(default)]
    maximized: bool,
    #[serde(default)]
    fullscreen: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Rect {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}

/// Part of the title bar that must lie on a screen for the window to be dragged back, in physical
/// pixels: the full width of a narrower window and half the height of the strip.
const GRAB_WIDTH: u32 = 96;
const GRAB_HEIGHT: u32 = 24;

impl Rect {
    /// Whether the window can be grabbed by its title bar on `screen`. A corner that merely
    /// touches the screen does not count.
    fn title_bar_on(self, screen: Rect) -> bool {
        let strip = Rect {
            h: GRAB_HEIGHT.min(self.h),
            ..self
        };
        let (width, height) = strip.overlap(screen);
        width >= u64::from(GRAB_WIDTH.min(self.w)) && height * 2 >= u64::from(strip.h)
    }

    fn overlap_area(self, other: Rect) -> u64 {
        let (width, height) = self.overlap(other);
        width * height
    }

    fn overlap(self, other: Rect) -> (u64, u64) {
        let left = i64::from(self.x).max(i64::from(other.x));
        let right =
            (i64::from(self.x) + i64::from(self.w)).min(i64::from(other.x) + i64::from(other.w));
        let top = i64::from(self.y).max(i64::from(other.y));
        let bottom =
            (i64::from(self.y) + i64::from(self.h)).min(i64::from(other.y) + i64::from(other.h));
        let width = u64::try_from(right - left).unwrap_or(0);
        let height = u64::try_from(bottom - top).unwrap_or(0);
        (width, height)
    }
}

/// Scale of the monitor holding most of the window.
fn dominant_scale(rect: Rect, screens: &[(Rect, f64)]) -> Option<f64> {
    screens
        .iter()
        .map(|&(screen, scale)| (rect.overlap_area(screen), scale))
        .filter(|&(area, _)| area > 0)
        .max_by_key(|&(area, _)| area)
        .map(|(_, scale)| scale)
}

/// Converts a physical-pixel size between monitor scales, preserving the logical size.
fn rescale_size((w, h): (u32, u32), from_scale: f64, to_scale: f64) -> (u32, u32) {
    if !(from_scale > 0.0 && to_scale > 0.0) {
        return (w, h);
    }
    let ratio = to_scale / from_scale;
    let scaled = |side: u32| {
        (f64::from(side) * ratio)
            .round()
            .clamp(1.0, f64::from(u32::MAX)) as u32
    };
    (scaled(w), scaled(h))
}

fn screens_of(monitors: &[Monitor]) -> Vec<(Rect, f64)> {
    monitors
        .iter()
        .map(|m| (monitor_rect(m), m.scale_factor()))
        .collect()
}

fn monitor_rect(m: &Monitor) -> Rect {
    Rect {
        x: m.position().x,
        y: m.position().y,
        w: m.size().width,
        h: m.size().height,
    }
}

fn work_area_rect(m: &Monitor) -> Rect {
    let wa = m.work_area();
    Rect {
        x: wa.position.x,
        y: wa.position.y,
        w: wa.size.width,
        h: wa.size.height,
    }
}

fn centered_on(m: &Monitor, w: u32, h: u32) -> Rect {
    let wa = work_area_rect(m);
    let w = w.min(wa.w);
    let h = h.min(wa.h);
    Rect {
        x: wa.x + ((wa.w - w) / 2) as i32,
        y: wa.y + ((wa.h - h) / 2) as i32,
        w,
        h,
    }
}

fn default_size(m: &Monitor) -> (u32, u32) {
    let scale = m.scale_factor();
    (
        (DEFAULT_LOGICAL_SIZE.0 * scale) as u32,
        (DEFAULT_LOGICAL_SIZE.1 * scale) as u32,
    )
}

fn read_saved_state(app: &AppHandle) -> Option<SavedWindowState> {
    // Fallback mirrors the plugin's own choice: config directory plus its default file name.
    let path = match crate::app_dirs::window_state_file() {
        Some(path) => path,
        None => app
            .path()
            .app_config_dir()
            .ok()?
            .join(tauri_plugin_window_state::DEFAULT_FILENAME),
    };
    let content = std::fs::read(path).ok()?;
    let map: std::collections::HashMap<String, SavedWindowState> =
        serde_json::from_slice(&content).ok()?;
    let state = map.get("main")?;
    (state.width > 0 && state.height > 0).then_some(*state)
}

fn cursor_monitor(app: &AppHandle) -> Option<Monitor> {
    let pos = app.cursor_position().ok()?;
    app.monitor_from_point(pos.x, pos.y).ok().flatten()
}

/// Target window geometry in physical pixels. Opening a file favors the cursor monitor; a bare
/// launch favors the saved position.
fn compute_window_rect(
    app: &AppHandle,
    saved: Option<&SavedWindowState>,
    open_with_file: bool,
) -> Option<Rect> {
    let monitors = app.available_monitors().unwrap_or_default();
    if monitors.is_empty() {
        return None;
    }

    let saved_rect = saved.map(|s| Rect {
        x: if s.maximized { s.prev_x } else { s.x },
        y: if s.maximized { s.prev_y } else { s.y },
        w: s.width,
        h: s.height,
    });

    let fallback = cursor_monitor(app)
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.first().cloned())?;

    let screens = screens_of(&monitors);
    let placed = placement(
        saved_rect,
        &screens,
        (monitor_rect(&fallback), fallback.scale_factor()),
        open_with_file,
    );
    Some(match placed {
        Placement::Saved(r) => r,
        Placement::Centered(w, h) => centered_on(&fallback, w, h),
        Placement::Default => {
            let (w, h) = default_size(&fallback);
            centered_on(&fallback, w, h)
        }
    })
}

#[derive(Debug, PartialEq)]
enum Placement {
    /// Saved geometry unchanged.
    Saved(Rect),
    /// Saved size rescaled for the fallback monitor, centered on it.
    Centered(u32, u32),
    /// Default size centered on the fallback monitor.
    Default,
}

/// Decides placement without querying the system: `screens` are monitor rectangles with scales,
/// `fallback` the cursor or primary monitor. A size from a vanished monitor is kept in pixels.
fn placement(
    saved: Option<Rect>,
    screens: &[(Rect, f64)],
    fallback: (Rect, f64),
    open_with_file: bool,
) -> Placement {
    let Some(r) = saved else {
        return Placement::Default;
    };
    let (fallback_rect, fallback_scale) = fallback;
    let stays = if open_with_file {
        r.title_bar_on(fallback_rect)
    } else {
        screens.iter().any(|&(screen, _)| r.title_bar_on(screen))
    };
    if stays {
        return Placement::Saved(r);
    }
    let (w, h) = match dominant_scale(r, screens) {
        Some(from) => rescale_size((r.w, r.h), from, fallback_scale),
        None => (r.w, r.h),
    };
    Placement::Centered(w, h)
}

fn resolve_theme(settings: &AppSettings) -> &'static str {
    match settings.appearance.theme {
        Theme::Dark => "dark",
        Theme::Light => "light",
        Theme::System => {
            if crate::system_theme::apps_use_dark_theme() {
                "dark"
            } else {
                "light"
            }
        }
    }
}

/// Whether the webview can load the file directly (the `load_image` fast path); it applies EXIF
/// rotation itself.
fn asset_fast_path_eligible(path: &str) -> bool {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    matches!(
        ext.as_str(),
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "ico" | "avif"
    )
}

/// Session key the page sets once it has taken the boot data. A reload of the document finds it.
const SEEN_MARKER: &str = "rinva.bootPayloadSeen";

/// Script run before HTML parsing: boot data, asset URL warm-up and the first-frame signal. The
/// page releases the warmed image when its own frame is loaded.
fn build_boot_script(boot_file: Option<&str>, theme: &str, settings: &AppSettings) -> String {
    let warm = boot_file.is_some_and(asset_fast_path_eligible);
    let payload = serde_json::json!({
        "file": boot_file,
        "warm": warm,
        "theme": theme,
        "settings": settings,
    });
    format!(
        r#"window.__RINVA_BOOT__ = {payload};
(function () {{
    var boot = window.__RINVA_BOOT__;
    try {{
        var reloaded = sessionStorage.getItem('{SEEN_MARKER}') !== null;
        if (!reloaded && boot.file && boot.warm && window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.convertFileSrc) {{
            var img = new Image();
            img.src = window.__TAURI_INTERNALS__.convertFileSrc(boot.file, 'asset');
            window.__RINVA_WARM__ = img;
        }}
    }} catch (e) {{}}
    function firstFrame() {{
        requestAnimationFrame(function () {{
            requestAnimationFrame(function () {{
                try {{ window.__TAURI_INTERNALS__.invoke('notify_first_frame'); }} catch (e) {{}}
            }});
        }});
    }}
    if (document.readyState === 'loading') {{
        document.addEventListener('DOMContentLoaded', firstFrame);
    }} else {{
        firstFrame();
    }}
}})();
"#
    )
}

/// Creates the main window hidden, already placed; it is shown on `notify_first_frame` or after
/// `SHOW_FALLBACK`.
pub fn create_main_window(
    app: &tauri::App,
    boot_file: Option<&str>,
    settings: &AppSettings,
) -> tauri::Result<WebviewWindow> {
    let handle = app.handle();

    let saved = read_saved_state(handle);
    let rect = compute_window_rect(handle, saved.as_ref(), boot_file.is_some());
    let script = build_boot_script(boot_file, resolve_theme(settings), settings);

    // No panic: `panic = "abort"` would kill the process windowless; an error reaches the log.
    let cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or_else(|| tauri::Error::WindowNotFound)?
        .clone();

    let mut builder =
        WebviewWindowBuilder::from_config(handle, &cfg)?.initialization_script(script);
    // Portable mode only: overriding it for installed copies would reset cache and localStorage.
    if let Some(dir) = crate::app_dirs::webview_dir() {
        builder = builder.data_directory(dir);
    }
    let window = builder.build()?;

    // Must run before the window is shown, or windows underneath freeze the frame.
    #[cfg(windows)]
    crate::window_native::set_see_through(&window, settings.appearance.window_opacity < 100);

    let _ = window.set_zoom(crate::interface_zoom::startup_zoom(
        settings,
        boot_file.is_some(),
    ));
    if let Some(r) = rect {
        let _ = window.set_position(PhysicalPosition::new(r.x, r.y));
        let _ = window.set_size(PhysicalSize::new(r.w, r.h));
    }
    // Maximized and fullscreen are exclusive (together the window draws only over the taskbar).
    if settings.window.start_maximized {
        let _ = window.maximize();
    } else if saved.is_some_and(|s| s.fullscreen) {
        let _ = crate::window_native::apply_fullscreen(&window, true);
    } else if saved.is_some_and(|s| s.maximized) {
        let _ = window.maximize();
    }

    let win = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHOW_FALLBACK).await;
        show_main_window(&win);
    });

    Ok(window)
}

pub fn show_main_window(window: &WebviewWindow) {
    let shown = window.app_handle().state::<MainWindowShown>();
    if !shown.0.swap(true, Ordering::SeqCst) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Moves a hidden window to the cursor monitor, as a cold start would.
pub fn move_hidden_window_to_cursor_monitor(window: &WebviewWindow) {
    if window.is_visible().unwrap_or(true)
        || window.is_maximized().unwrap_or(false)
        || window.is_fullscreen().unwrap_or(false)
    {
        return;
    }
    let app = window.app_handle();
    let Some(monitor) = cursor_monitor(app) else {
        return;
    };
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    let current = Rect {
        x: pos.x,
        y: pos.y,
        w: size.width,
        h: size.height,
    };
    if current.title_bar_on(monitor_rect(&monitor)) {
        return;
    }
    let (w, h) = match window.scale_factor() {
        Ok(from) => rescale_size((current.w, current.h), from, monitor.scale_factor()),
        Err(_) => (current.w, current.h),
    };
    let target = centered_on(&monitor, w, h);
    let _ = window.set_position(PhysicalPosition::new(target.x, target.y));
    let _ = window.set_size(PhysicalSize::new(target.w, target.h));
}

#[tauri::command]
pub fn notify_first_frame(window: WebviewWindow) {
    show_main_window(&window);
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEFT: Rect = Rect {
        x: 0,
        y: 0,
        w: 1920,
        h: 1080,
    };
    const RIGHT: Rect = Rect {
        x: 1920,
        y: 0,
        w: 3840,
        h: 2160,
    };
    /// A 1920×1080 monitor at 100% with a 4K one at 150% to its right.
    const SCREENS: [(Rect, f64); 2] = [(LEFT, 1.0), (RIGHT, 1.5)];

    fn window_at(x: i32, w: u32, h: u32) -> Rect {
        Rect { x, y: 100, w, h }
    }

    #[test]
    fn saved_window_on_a_connected_monitor_stays_as_is() {
        let saved = window_at(100, 1280, 800);
        assert_eq!(
            placement(Some(saved), &SCREENS, (RIGHT, 1.5), false),
            Placement::Saved(saved)
        );
    }

    #[test]
    fn file_opened_on_another_monitor_keeps_the_visible_size() {
        let saved = window_at(100, 1280, 800);
        assert_eq!(
            placement(Some(saved), &SCREENS, (RIGHT, 1.5), true),
            Placement::Centered(1920, 1200)
        );
    }

    #[test]
    fn scale_is_taken_from_the_monitor_holding_most_of_the_window() {
        let above = Rect {
            x: 0,
            y: -1080,
            w: 1920,
            h: 1080,
        };
        let screens = [(LEFT, 1.0), (RIGHT, 1.5), (above, 1.0)];
        let straddling = window_at(1800, 1000, 600);
        assert_eq!(
            placement(Some(straddling), &screens, (above, 1.0), true),
            Placement::Centered(667, 400)
        );
    }

    #[test]
    fn a_window_whose_title_bar_is_off_screen_is_centered() {
        let corner_only = Rect {
            x: -1270,
            y: -790,
            w: 1280,
            h: 800,
        };
        let below_the_title_bar = Rect {
            x: 100,
            y: 1070,
            w: 1280,
            h: 800,
        };
        let edge_strip = window_at(1910, 1280, 800);
        let screens = [(LEFT, 1.0)];

        for lost in [corner_only, below_the_title_bar, edge_strip] {
            assert_eq!(
                placement(Some(lost), &screens, (LEFT, 1.0), false),
                Placement::Centered(1280, 800),
                "{lost:?}"
            );
        }
        let mostly_off = window_at(1700, 1280, 800);
        assert_eq!(
            placement(Some(mostly_off), &screens, (LEFT, 1.0), false),
            Placement::Saved(mostly_off)
        );
    }

    #[test]
    fn window_of_a_disconnected_monitor_keeps_its_pixels() {
        let lost = window_at(-5000, 1280, 800);
        assert_eq!(
            placement(Some(lost), &SCREENS, (RIGHT, 1.5), false),
            Placement::Centered(1280, 800)
        );
    }

    #[test]
    fn first_start_uses_the_default_size() {
        assert_eq!(
            placement(None, &SCREENS, (LEFT, 1.0), true),
            Placement::Default
        );
    }
}
