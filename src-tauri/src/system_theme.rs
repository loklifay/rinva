//! Windows theme from the registry personalization key.
//!
//! The flags are independent: `AppsUseLightTheme` styles app windows, `SystemUsesLightTheme` the
//! taskbar and tray, so the taskbar icon cannot follow the window theme.

#[cfg(windows)]
pub use windows_impl::{apps_use_dark_theme, taskbar_uses_light_theme, watch};

#[cfg(not(windows))]
pub fn apps_use_dark_theme() -> bool {
    false
}

#[cfg(not(windows))]
pub fn taskbar_uses_light_theme() -> bool {
    false
}

#[cfg(not(windows))]
pub fn watch(_on_change: impl Fn() + Send + 'static) {}

#[cfg(windows)]
mod windows_impl {
    use windows::Win32::Foundation::WAIT_OBJECT_0;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_NOTIFY, REG_NOTIFY_CHANGE_LAST_SET, RRF_RT_REG_DWORD,
        RegGetValueW, RegNotifyChangeKeyValue, RegOpenKeyExW,
    };
    use windows::Win32::System::Threading::{CreateEventW, INFINITE, WaitForSingleObject};
    use windows::core::{Owned, PCWSTR, w};

    const PERSONALIZE_KEY: PCWSTR =
        w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");

    /// `None` when the value is absent (Windows older than 1903).
    fn read_light_flag(value_name: PCWSTR) -> Option<bool> {
        let mut data: u32 = 1;
        let mut size = size_of::<u32>() as u32;
        // SAFETY: the names are `w!` literals (NUL-terminated UTF-16, 'static). The buffer and
        // length describe one local `u32`, and `RRF_RT_REG_DWORD` prevents writing another type.
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PERSONALIZE_KEY,
                value_name,
                RRF_RT_REG_DWORD,
                None,
                Some(&mut data as *mut u32 as *mut core::ffi::c_void),
                Some(&mut size),
            )
        };
        status.is_ok().then_some(data != 0)
    }

    pub fn apps_use_dark_theme() -> bool {
        read_light_flag(w!("AppsUseLightTheme")) == Some(false)
    }

    pub fn taskbar_uses_light_theme() -> bool {
        read_light_flag(w!("SystemUsesLightTheme")) == Some(true)
    }

    /// Calls `on_change` from a background thread at start and after every write to the key.
    /// The registry is watched directly because Tauri misses taskbar-only theme changes.
    pub fn watch(on_change: impl Fn() + Send + 'static) {
        let spawned = std::thread::Builder::new()
            .name("system-theme-watch".into())
            .spawn(move || {
                if let Err(error) = watch_loop(&on_change) {
                    tracing::warn!("Windows theme watching stopped: {error}");
                }
            });
        if let Err(error) = spawned {
            tracing::warn!("failed to start Windows theme watching: {error}");
        }
    }

    fn watch_loop(on_change: &dyn Fn()) -> windows::core::Result<()> {
        let mut raw_key = HKEY::default();
        // SAFETY: the subkey name is a `w!` literal; `raw_key` receives an open handle whose
        // ownership passes at once to `Owned`, which closes it exactly once.
        let key = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PERSONALIZE_KEY,
                None,
                KEY_NOTIFY,
                &mut raw_key,
            )
            .ok()?;
            Owned::new(raw_key)
        };
        // SAFETY: the event has no name or security attributes; the handle goes straight to
        // `Owned`. Auto-reset clears the signal when the wait returns, so each firing is handled
        // once.
        let event = unsafe { Owned::new(CreateEventW(None, false, false, PCWSTR::null())?) };
        loop {
            // SAFETY: the key is open with `KEY_NOTIFY` and the event lives as long as the loop.
            // The asynchronous subscription is tied to this thread, which does not exit while
            // waiting for the event.
            unsafe {
                RegNotifyChangeKeyValue(*key, false, REG_NOTIFY_CHANGE_LAST_SET, Some(*event), true)
            }
            .ok()?;
            on_change();
            // SAFETY: the event handle is valid while `Owned` holds it.
            let waited = unsafe { WaitForSingleObject(*event, INFINITE) };
            if waited != WAIT_OBJECT_0 {
                return Err(windows::core::Error::from_thread());
            }
        }
    }
}
