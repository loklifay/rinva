//! Native main-window behavior on Windows on top of tao. Three concerns share one subclass
//! procedure and its state.
//!
//! ## Windows under a see-through window keep rendering
//!
//! Chromium (browsers, Electron, WebView2) stops painting a window fully covered by another
//! opaque window. It judges opacity only from window properties (`IsWindowVisibleAndFullyOpaque`),
//! which do not include the DWM transparency tao enables. `WS_EX_LAYERED` is the only suitable
//! flag with no side effects: `WS_EX_TRANSPARENT` passes the mouse through, `WS_EX_TOOLWINDOW`
//! hides the taskbar button, `SetWindowRgn` removes the shadow. tao rebuilds the extended style
//! on every window-flag change, so the subclass re-asserts the bit on `WM_STYLECHANGING`, and
//! only while the window is actually see-through.
//!
//! ## Native title bar on an undecorated window
//!
//! On Windows 11 tao leaves a non-client strip of `round(dpi / 96)` pixels on an undecorated
//! window, and Windows draws the native title bar there on activation changes, visible through a
//! transparent UI. The subclass suppresses this redraw via `WM_NCACTIVATE`. `WM_NCPAINT` cannot be
//! suppressed wholesale: the unpainted strip around a shadowed window glows as a bluish border.
//!
//! ## Fullscreen and maximized windows
//!
//! `tao::Window::set_fullscreen` does not clear the maximized flag, and tao's maximized branch
//! of `WM_NCCALCSIZE` clips the client area to the monitor work area, leaving a non-client strip
//! over the taskbar. So the maximized state is cleared during fullscreen, and the subclass gives
//! the whole window to the client area.

use tauri::WebviewWindow;

/// Tells the backend whether the window is see-through; the frontend calls it when opacity
/// changes, since opacity is drawn in CSS and invisible to Rust.
#[tauri::command]
pub fn set_window_see_through(window: WebviewWindow, see_through: bool) {
    #[cfg(windows)]
    windows_impl::set_see_through(&window, see_through);

    #[cfg(not(windows))]
    {
        let _ = (window, see_through);
    }
}

/// Enters or leaves fullscreen.
#[tauri::command]
pub fn set_window_fullscreen(window: WebviewWindow, fullscreen: bool) -> Result<(), String> {
    apply_fullscreen(&window, fullscreen).map_err(|e| e.to_string())
}

/// Toggles fullscreen and returns the new state.
#[tauri::command]
pub fn toggle_window_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    let next = !window.is_fullscreen().map_err(|e| e.to_string())?;
    apply_fullscreen(&window, next).map_err(|e| e.to_string())?;
    Ok(next)
}

/// Toggles the maximized state and returns the new one. From fullscreen it returns to maximized,
/// since maximized plus fullscreen is not allowed.
#[tauri::command]
pub fn toggle_window_maximize(window: WebviewWindow) -> Result<bool, String> {
    toggle_maximize(&window).map_err(|e| e.to_string())
}

fn toggle_maximize(window: &WebviewWindow) -> tauri::Result<bool> {
    if window.is_fullscreen()? {
        apply_fullscreen(window, false)?;
        if !window.is_maximized()? {
            window.maximize()?;
        }
        return Ok(true);
    }

    let maximized = window.is_maximized()?;
    if maximized {
        window.unmaximize()?;
    } else {
        window.maximize()?;
    }
    Ok(!maximized)
}

/// Sets fullscreen, clearing the maximized state on entry and restoring it on exit.
pub fn apply_fullscreen(window: &WebviewWindow, fullscreen: bool) -> tauri::Result<()> {
    if window.is_fullscreen()? == fullscreen {
        return Ok(());
    }

    if fullscreen {
        let maximized = window.is_maximized()?;
        RESTORE_MAXIMIZED.store(maximized, std::sync::atomic::Ordering::Relaxed);
        if maximized {
            window.unmaximize()?;
        }
        // Before the tao call: the mode change immediately sends WM_NCCALCSIZE to the subclass.
        set_fullscreen_flag(true);
        window.set_fullscreen(true)?;
    } else {
        set_fullscreen_flag(false);
        window.set_fullscreen(false)?;
        if RESTORE_MAXIMIZED.swap(false, std::sync::atomic::Ordering::Relaxed) {
            window.maximize()?;
        }
    }

    Ok(())
}

/// The window was maximized before entering fullscreen.
static RESTORE_MAXIMIZED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn set_fullscreen_flag(fullscreen: bool) {
    #[cfg(windows)]
    windows_impl::set_fullscreen_flag(fullscreen);

    #[cfg(not(windows))]
    {
        let _ = fullscreen;
    }
}

#[cfg(windows)]
pub use windows_impl::set_see_through;

#[cfg(windows)]
mod windows_impl {
    use std::sync::Once;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::WebviewWindow;
    use windows::Win32::Foundation::COLORREF;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GetWindowLongPtrW, LWA_ALPHA, STYLESTRUCT, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SetLayeredWindowAttributes, SetWindowLongPtrW,
        SetWindowPos, WINDOW_EX_STYLE, WM_NCACTIVATE, WM_NCCALCSIZE, WM_NCDESTROY,
        WM_STYLECHANGING, WS_EX_LAYERED,
    };

    /// Arbitrary; must differ from other subclass ids on the same window.
    const SUBCLASS_ID: usize = 0x5049_584f;

    static SUBCLASS_INSTALLED: Once = Once::new();
    static SEE_THROUGH: AtomicBool = AtomicBool::new(false);
    static FULLSCREEN: AtomicBool = AtomicBool::new(false);

    pub fn set_fullscreen_flag(fullscreen: bool) {
        FULLSCREEN.store(fullscreen, Ordering::Relaxed);
    }

    pub fn set_see_through(window: &WebviewWindow, see_through: bool) {
        let Ok(handle) = window.hwnd() else {
            tracing::warn!("no HWND for the main window: windows beneath it may freeze");
            return;
        };

        // Tauri builds against another version of the `windows` crate, so its HWND is a distinct
        // type; only the raw value is shared.
        let hwnd = HWND(handle.0);

        // The subclass reads this on every style change, so it is set before the style is edited.
        SEE_THROUGH.store(see_through, Ordering::Relaxed);

        install_subclass(hwnd);
        apply_style(hwnd, see_through);
    }

    /// Installed once for the window's lifetime: the subclass both holds the style and suppresses
    /// non-client painting, which is needed regardless of transparency.
    fn install_subclass(hwnd: HWND) {
        SUBCLASS_INSTALLED.call_once(|| {
            // SAFETY: `hwnd` belongs to the main window and lives until process exit; the
            // subclass procedure below does not panic and always either forwards the message via
            // DefSubclassProc or answers it itself.
            let installed =
                unsafe { SetWindowSubclass(hwnd, Some(main_window_proc), SUBCLASS_ID, 0) };
            if !installed.as_bool() {
                tracing::warn!("window subclass not installed: the style will be lost on restore");
            }
        });
    }

    /// Must be below 255: Chromium stops treating the window as covering by exactly this
    /// property. One step in 255 is invisible, and it multiplies with the DWM per-pixel alpha.
    const WINDOW_ALPHA: u8 = 254;

    fn apply_style(hwnd: HWND, see_through: bool) {
        let layered = WS_EX_LAYERED.0 as isize;

        // SAFETY: reads and writes the extended style of our own window through a valid HWND; no
        // pointers are passed out.
        unsafe {
            let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next = if see_through {
                current | layered
            } else {
                current & !layered
            };

            if next != current {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
            }
        }

        if see_through {
            // A layered window with neither attributes nor UpdateLayeredWindow is not drawn at all.
            // SAFETY: the window is already marked WS_EX_LAYERED above, as the call requires; the
            // HWND belongs to our window and is alive for the whole call.
            let applied =
                unsafe { SetLayeredWindowAttributes(hwnd, COLORREF(0), WINDOW_ALPHA, LWA_ALPHA) };
            if let Err(e) = applied {
                tracing::warn!("failed to set the window transparency: {e}");
            }
        }

        // Chromium recomputes occlusion on window events, which a style change does not raise.
        // SAFETY: neither position, size nor z-order changes; the only effect is that the system
        // broadcasts a window-change notification.
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    unsafe extern "system" fn main_window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _subclass_id: usize,
        _reference_data: usize,
    ) -> LRESULT {
        match message {
            WM_STYLECHANGING
                if wparam.0 as i32 == GWL_EXSTYLE.0 && SEE_THROUGH.load(Ordering::Relaxed) =>
            {
                let style = lparam.0 as *mut STYLESTRUCT;
                if !style.is_null() {
                    // SAFETY: for WM_STYLECHANGING lParam points to a STYLESTRUCT that the system
                    // keeps valid while the message is handled; the field is edited before the
                    // style is applied, as the message documentation prescribes.
                    unsafe {
                        (*style).styleNew |= WINDOW_EX_STYLE(WS_EX_LAYERED.0).0;
                    }
                }
            }

            // Replying with the rectangle unchanged gives the client area the whole window; tao's
            // handling is skipped because its maximized branch cuts out a taskbar strip.
            WM_NCCALCSIZE if wparam.0 != 0 && FULLSCREEN.load(Ordering::Relaxed) => {
                return LRESULT(0);
            }

            // lParam == -1 suppresses the title bar redraw without affecting activation; returning
            // zero would stop the window from activating.
            WM_NCACTIVATE => {
                // SAFETY: forwards the message to the next handler in the chain with the single
                // change of the documented lParam == -1.
                return unsafe { DefSubclassProc(hwnd, message, wparam, LPARAM(-1)) };
            }

            WM_NCDESTROY => {
                // SAFETY: removes our own subclass from the same window by the same id; after
                // WM_NCDESTROY the window receives no more messages, so the procedure cannot be
                // called again.
                unsafe {
                    let _ = RemoveWindowSubclass(hwnd, Some(main_window_proc), SUBCLASS_ID);
                }
            }

            _ => {}
        }

        // SAFETY: forwards the message with unchanged parameters to the next handler in the
        // subclass chain, as required.
        unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
    }
}
