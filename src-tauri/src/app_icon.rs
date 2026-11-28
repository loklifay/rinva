use parking_lot::Mutex;
use tauri::image::Image;
use tauri::{AppHandle, Manager};

use crate::models::settings::AppIconStyle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IconTone {
    Light,
    Dark,
}

/// `Auto` picks the dark icon on a light taskbar and the light icon on a dark one.
pub fn resolve_tone(style: AppIconStyle, taskbar_is_light: bool) -> IconTone {
    match style {
        AppIconStyle::Light => IconTone::Light,
        AppIconStyle::Dark => IconTone::Dark,
        AppIconStyle::Auto if taskbar_is_light => IconTone::Dark,
        AppIconStyle::Auto => IconTone::Light,
    }
}

struct IconSelection {
    style: AppIconStyle,
    applied: IconTone,
}

/// Mutated on the main thread only; `TrayIcon::set_icon` under this lock from another thread can
/// deadlock.
pub struct AppIconState(Mutex<IconSelection>);

impl Default for AppIconState {
    /// The window is created with the exe resource icon, which is the light variant.
    fn default() -> Self {
        Self(Mutex::new(IconSelection {
            style: AppIconStyle::default(),
            applied: IconTone::Light,
        }))
    }
}

fn image_for(app: &AppHandle, tone: IconTone) -> Option<Image<'static>> {
    let light = || app.default_window_icon().cloned().map(Image::to_owned);
    match tone {
        IconTone::Light => light(),
        IconTone::Dark => dark_icon().or_else(light),
    }
}

#[cfg(windows)]
include!("dark_icon_resource.rs");

#[cfg(windows)]
const _: () = assert!(
    DARK_ICON_RESOURCE_ID > tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID,
    "the dark icon must follow the main one in the exe"
);

#[cfg(windows)]
fn system_metric(
    index: windows::Win32::UI::WindowsAndMessaging::SYSTEM_METRICS_INDEX,
    fallback: i32,
) -> i32 {
    // SAFETY: `GetSystemMetrics` takes no pointers and has no preconditions; on failure it
    // returns 0, which is replaced by the fallback size.
    match unsafe { windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(index) } {
        size if size > 0 => size,
        _ => fallback,
    }
}

/// Uses the same size Tauri uses to pick the default icon frame, so both tones are equally sharp.
#[cfg(windows)]
fn dark_icon() -> Option<Image<'static>> {
    use windows::Win32::UI::WindowsAndMessaging::{SM_CXICON, SM_CYICON};

    Image::from_icon_resource(
        DARK_ICON_RESOURCE_ID,
        system_metric(SM_CXICON, 32) as u32,
        system_metric(SM_CYICON, 32) as u32,
    )
    .inspect_err(|error| tracing::warn!("failed to load the dark icon: {error}"))
    .ok()
}

#[cfg(not(windows))]
fn dark_icon() -> Option<Image<'static>> {
    None
}

/// Sets the big and small window icons from exe resources; `WebviewWindow::set_icon` changes only
/// `ICON_SMALL`, while the taskbar and Alt+Tab show `ICON_BIG`.
#[cfg(windows)]
fn set_window_icons(window: &tauri::WebviewWindow, tone: IconTone) {
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_SHARED, LoadImageW, SM_CXICON, SM_CXSMICON, SM_CYICON,
        SM_CYSMICON, SendMessageW, WM_SETICON,
    };
    use windows::core::PCWSTR;

    let resource_id = match tone {
        IconTone::Light => tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID,
        IconTone::Dark => DARK_ICON_RESOURCE_ID,
    };
    let Ok(handle) = window.hwnd() else {
        tracing::warn!("no HWND for the main window: icon not changed");
        return;
    };
    // Tauri's `HWND` comes from a different version of the `windows` crate.
    let hwnd = HWND(handle.0);
    // SAFETY: `None` requests the process's own module, which stays loaded for the whole process
    // lifetime, so the returned handle needs no release.
    let module = match unsafe { GetModuleHandleW(None) } {
        Ok(module) => module,
        Err(error) => {
            tracing::warn!("no module handle for the window icon: {error}");
            return;
        }
    };

    let sizes = [
        (ICON_BIG, SM_CXICON, SM_CYICON, 32),
        (ICON_SMALL, SM_CXSMICON, SM_CYSMICON, 16),
    ];
    for (kind, width_index, height_index, fallback) in sizes {
        // SAFETY: the numeric resource ID is passed as `MAKEINTRESOURCE`, a pointer holding the
        // ID that `LoadImageW` does not dereference per its documentation; the module is valid.
        let icon = unsafe {
            LoadImageW(
                Some(module.into()),
                PCWSTR(resource_id as usize as *const u16),
                IMAGE_ICON,
                system_metric(width_index, fallback),
                system_metric(height_index, fallback),
                LR_SHARED,
            )
        };
        match icon {
            // SAFETY: the window belongs to this process and lives as long as `window`;
            // `WM_SETICON` keeps no pointers except the shared icon itself, which the system
            // holds until the process ends.
            Ok(icon) => unsafe {
                SendMessageW(
                    hwnd,
                    WM_SETICON,
                    Some(WPARAM(kind as usize)),
                    Some(LPARAM(icon.0 as isize)),
                );
            },
            Err(error) => tracing::warn!("failed to load the window icon: {error}"),
        }
    }
}

#[cfg(not(windows))]
fn set_window_icons(window: &tauri::WebviewWindow, tone: IconTone) {
    if let Some(image) = image_for(window.app_handle(), tone)
        && let Err(error) = window.set_icon(image)
    {
        tracing::warn!("failed to change the window icon: {error}");
    }
}

/// Icon for the tray, which is created after the window, in the tone currently applied.
pub fn current_image(app: &AppHandle) -> Option<Image<'static>> {
    let tone = app.state::<AppIconState>().0.lock().applied;
    image_for(app, tone)
}

fn apply(app: &AppHandle) {
    let tone = {
        let state = app.state::<AppIconState>();
        let mut selection = state.0.lock();
        let tone = resolve_tone(
            selection.style,
            crate::system_theme::taskbar_uses_light_theme(),
        );
        if tone == selection.applied {
            return;
        }
        selection.applied = tone;
        tone
    };
    if let Some(window) = app.get_webview_window("main") {
        set_window_icons(&window, tone);
    }
    if let Some(image) = image_for(app, tone) {
        crate::resident::set_tray_icon(app, image);
    }
}

/// Applies the saved style and starts watching the taskbar theme.
pub fn init(app: &AppHandle, style: AppIconStyle) {
    app.state::<AppIconState>().0.lock().style = style;
    apply(app);
    let handle = app.clone();
    crate::system_theme::watch(move || {
        let target = handle.clone();
        if let Err(error) = handle.run_on_main_thread(move || apply(&target)) {
            tracing::warn!("failed to update the icon for the Windows theme: {error}");
        }
    });
}

#[tauri::command]
pub fn set_app_icon(app: AppHandle, style: AppIconStyle) {
    app.state::<AppIconState>().0.lock().style = style;
    apply(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_follows_taskbar_and_explicit_styles_ignore_it() {
        let cases = [
            (AppIconStyle::Auto, true, IconTone::Dark),
            (AppIconStyle::Auto, false, IconTone::Light),
            (AppIconStyle::Light, true, IconTone::Light),
            (AppIconStyle::Dark, false, IconTone::Dark),
        ];
        for (style, taskbar_is_light, expected) in cases {
            assert_eq!(resolve_tone(style, taskbar_is_light), expected, "{style:?}");
        }
    }
}
