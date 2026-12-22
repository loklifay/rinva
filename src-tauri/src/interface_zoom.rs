//! Interface scale: WebView2 zoom on top of the Windows scale.
//!
//! The zoom applies to the whole webview, not CSS `zoom`, which keeps event coordinates and
//! `devicePixelRatio` consistent. The frontend decouples the image and canvas from it.

use tauri::WebviewWindow;

use crate::models::{AppSettings, ViewMode};

const MIN_ZOOM: f64 = 0.5;
const MAX_ZOOM: f64 = 3.0;

fn clamp_zoom(zoom: f64) -> f64 {
    if zoom.is_finite() {
        zoom.clamp(MIN_ZOOM, MAX_ZOOM)
    } else {
        1.0
    }
}

/// Zoom of the window before the frontend's first frame, to avoid a jump from 100%. Mirrors
/// `interfaceZoom` in the `uiScale` store. A launch with a file opens the viewer in any saved mode.
pub fn startup_zoom(settings: &AppSettings, open_with_file: bool) -> f64 {
    let appearance = &settings.appearance;
    let mode = match settings.view_mode {
        ViewMode::Gallery if !open_with_file => appearance.mode_scale.gallery,
        ViewMode::Gallery | ViewMode::Viewer | ViewMode::Designer => appearance.mode_scale.viewer,
    };
    clamp_zoom(f64::from(appearance.interface_scale) / 100.0 * f64::from(mode) / 100.0)
}

#[tauri::command]
pub fn set_interface_zoom(window: WebviewWindow, zoom: f64) -> Result<(), String> {
    window
        .set_zoom(clamp_zoom(zoom))
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(interface: u32, viewer: u32, gallery: u32, view_mode: ViewMode) -> AppSettings {
        let mut settings = AppSettings::default();
        settings.appearance.interface_scale = interface;
        settings.appearance.mode_scale.viewer = viewer;
        settings.appearance.mode_scale.gallery = gallery;
        settings.view_mode = view_mode;
        settings
    }

    #[test]
    fn startup_zoom_multiplies_interface_and_mode_scales() {
        assert_eq!(
            startup_zoom(&settings(150, 120, 80, ViewMode::Viewer), false),
            1.8
        );
        assert_eq!(
            startup_zoom(&settings(150, 120, 80, ViewMode::Gallery), false),
            1.2
        );
    }

    #[test]
    fn a_launch_with_a_file_starts_at_the_viewer_scale() {
        assert_eq!(
            startup_zoom(&settings(150, 120, 80, ViewMode::Gallery), true),
            1.8
        );
    }

    #[test]
    fn startup_zoom_stays_within_the_supported_range() {
        assert_eq!(
            startup_zoom(&settings(10, 10, 100, ViewMode::Viewer), false),
            MIN_ZOOM
        );
        assert_eq!(
            startup_zoom(&settings(1000, 1000, 100, ViewMode::Viewer), false),
            MAX_ZOOM
        );
    }

    #[test]
    fn non_finite_zoom_falls_back_to_one() {
        assert_eq!(clamp_zoom(f64::NAN), 1.0);
        assert_eq!(clamp_zoom(f64::INFINITY), 1.0);
    }
}
