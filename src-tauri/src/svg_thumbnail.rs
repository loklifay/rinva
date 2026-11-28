//! Registration of the `.svg` thumbnail provider in Explorer.
//!
//! A separate DLL (`rinva_svg_thumb.dll`, crate `svg-thumbnailer`) renders thumbnails inside
//! Explorer's surrogate process. This module only writes and removes the `HKCU\Software\Classes`
//! keys pointing to it. The DLL is optional and is looked up only next to `rinva.exe`.

#[cfg(windows)]
const DLL_NAME: &str = "rinva_svg_thumb.dll";

/// Must equal `CLSID_SVG_THUMBNAIL` in the `svg-thumbnailer` crate.
#[cfg(windows)]
const CLSID: &str = "{10871F66-63CF-43E3-A90E-C51D31925724}";

#[cfg(windows)]
const THUMBNAIL_PROVIDER_IID: &str = "{E357FCCD-A995-4576-B01F-234630154E96}";

#[cfg(windows)]
const FRIENDLY_NAME: &str = "Rinva SVG Thumbnail Provider";

/// Enables or disables `.svg` thumbnails in Explorer. Enabling without the DLL is an error.
#[tauri::command]
pub fn set_svg_explorer_thumbnails(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        if enabled {
            let dll = dll_path()?;
            windows_impl::register(&dll)
        } else {
            windows_impl::unregister()
        }
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(())
    }
}

/// Syncs the registry with the setting at startup. The `InprocServer32` path is absolute, so it
/// must be rewritten after a reinstall elsewhere. A missing DLL is ignored.
#[cfg(windows)]
pub fn reconcile(enabled: bool) {
    if enabled && let Ok(dll) = dll_path() {
        let _ = windows_impl::register(&dll);
    }
}

/// Looks only next to `rinva.exe`; the current directory is controlled by whoever launched the app.
#[cfg(windows)]
fn dll_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|error| format!("current_exe: {error}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "no parent directory for the executable".to_string())?;
    let path = dir.join(DLL_NAME);
    if !path.exists() {
        return Err(format!("{DLL_NAME} not found next to the executable"));
    }
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "DLL path is not valid text".to_string())
}

#[cfg(windows)]
mod windows_impl {
    use super::{CLSID, FRIENDLY_NAME, THUMBNAIL_PROVIDER_IID};

    use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
        RegCreateKeyExW, RegDeleteTreeW, RegSetValueExW,
    };
    use windows::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};
    use windows::core::PCWSTR;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn write_key(
        subkey: &str,
        default_value: &str,
        extra: Option<(&str, &str)>,
    ) -> Result<(), String> {
        let subkey_wide = wide(subkey);
        let mut key = HKEY::default();

        // SAFETY: `subkey_wide` is a valid NUL-terminated string that lives for the whole call;
        // `key` receives an open handle that is closed below.
        unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_wide.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut key,
                None,
            )
        }
        .ok()
        .map_err(|error| format!("RegCreateKeyExW {subkey}: {error}"))?;

        let result = write_values(key, default_value, extra);

        // SAFETY: `key` was opened by the successful RegCreateKeyExW above.
        unsafe {
            let _ = RegCloseKey(key);
        }
        result
    }

    fn write_values(
        key: HKEY,
        default_value: &str,
        extra: Option<(&str, &str)>,
    ) -> Result<(), String> {
        set_string(key, PCWSTR::null(), default_value)?;
        if let Some((name, value)) = extra {
            let name_wide = wide(name);
            set_string(key, PCWSTR(name_wide.as_ptr()), value)?;
        }
        Ok(())
    }

    fn set_string(key: HKEY, name: PCWSTR, value: &str) -> Result<(), String> {
        let value_wide = wide(value);
        // SAFETY: `value_wide` is read as bytes: the length is twice the u16 count, u8 alignment
        // is weaker, and the slice does not outlive `value_wide`.
        let bytes = unsafe {
            std::slice::from_raw_parts(value_wide.as_ptr().cast::<u8>(), value_wide.len() * 2)
        };

        // SAFETY: `key` is valid; `name` is either null (the default value) or a NUL-terminated
        // string owned by the caller; `bytes` holds REG_SZ data.
        unsafe { RegSetValueExW(key, name, None, REG_SZ, Some(bytes)) }
            .ok()
            .map_err(|error| format!("RegSetValueExW: {error}"))
    }

    fn delete_tree(subkey: &str) -> Result<(), String> {
        let subkey_wide = wide(subkey);
        // SAFETY: `subkey_wide` is a NUL-terminated string that lives for the whole call.
        let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(subkey_wide.as_ptr())) };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        status
            .ok()
            .map_err(|error| format!("RegDeleteTreeW {subkey}: {error}"))
    }

    fn notify_shell() {
        // SAFETY: no item pointers are passed (SHCNF_IDLIST with None/None).
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }

    pub(super) fn register(dll_path: &str) -> Result<(), String> {
        let clsid_key = format!("Software\\Classes\\CLSID\\{CLSID}");
        write_key(&clsid_key, FRIENDLY_NAME, None)?;

        let inproc_key = format!("Software\\Classes\\CLSID\\{CLSID}\\InprocServer32");
        // The provider runs in the surrogate's STA, where GDI is safe.
        write_key(&inproc_key, dll_path, Some(("ThreadingModel", "Apartment")))?;

        let shellex_key = format!(
            "Software\\Classes\\SystemFileAssociations\\.svg\\ShellEx\\{THUMBNAIL_PROVIDER_IID}"
        );
        write_key(&shellex_key, CLSID, None)?;

        notify_shell();
        Ok(())
    }

    pub(super) fn unregister() -> Result<(), String> {
        let shellex_key = format!(
            "Software\\Classes\\SystemFileAssociations\\.svg\\ShellEx\\{THUMBNAIL_PROVIDER_IID}"
        );
        delete_tree(&shellex_key)?;

        let clsid_key = format!("Software\\Classes\\CLSID\\{CLSID}");
        delete_tree(&clsid_key)?;

        notify_shell();
        Ok(())
    }
}
