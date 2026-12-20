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
/// Disabling leaves the registration of another provider or another copy of the app in place.
#[tauri::command]
pub fn set_svg_explorer_thumbnails(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let changed = if enabled {
            windows_impl::register(windows_impl::USER, &existing_dll()?).map(|()| true)
        } else {
            windows_impl::unregister(windows_impl::USER, &dll_path()?)
        }?;
        if changed {
            windows_impl::notify_shell();
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(())
    }
}

/// Syncs the registry with the setting at startup: the `InprocServer32` path is absolute and
/// changes with a reinstall elsewhere. A missing DLL is ignored, a registration taken over by
/// someone else stays.
#[cfg(windows)]
pub fn reconcile(enabled: bool) {
    if enabled
        && let Ok(dll) = existing_dll()
        && windows_impl::owner(windows_impl::USER, &dll) == Ok(Owner::This)
        && windows_impl::register(windows_impl::USER, &dll).is_ok()
    {
        windows_impl::notify_shell();
    }
}

/// Looks only next to `rinva.exe`; the current directory is controlled by whoever launched the app.
#[cfg(windows)]
fn dll_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|error| format!("current_exe: {error}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "no parent directory for the executable".to_string())?;
    dir.join(DLL_NAME)
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "DLL path is not valid text".to_string())
}

#[cfg(windows)]
fn existing_dll() -> Result<String, String> {
    let dll = dll_path()?;
    if !std::path::Path::new(&dll).exists() {
        return Err(format!("{DLL_NAME} not found next to the executable"));
    }
    Ok(dll)
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Owner {
    /// This copy of the app, nobody, or a copy whose DLL is gone.
    This,
    /// Another copy of the app with its DLL in place holds the class.
    OtherCopy,
    /// `.svg` files are handled by another provider. The class may still be ours.
    OtherProvider,
}

/// `handler` is the class that handles `.svg` thumbnails, `registered_dll` the server of our class.
#[cfg(windows)]
fn owner_of(handler: Option<&str>, registered_dll: Option<&str>, own_dll: &str) -> Owner {
    use std::path::Path;

    let same_file = |left: &str, right: &str| {
        crate::utils::path_compare_key(Path::new(left))
            == crate::utils::path_compare_key(Path::new(right))
    };
    if registered_dll.is_some_and(|dll| !same_file(dll, own_dll) && Path::new(dll).exists()) {
        return Owner::OtherCopy;
    }
    if handler.is_some_and(|handler| !handler.eq_ignore_ascii_case(CLSID)) {
        return Owner::OtherProvider;
    }
    Owner::This
}

#[cfg(windows)]
mod windows_impl {
    use super::{CLSID, FRIENDLY_NAME, Owner, THUMBNAIL_PROVIDER_IID, owner_of};

    use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegGetValueW, RegSetValueExW,
    };
    use windows::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};
    use windows::core::PCWSTR;

    use crate::utils::wide_null as wide;

    /// Root of the keys in the running app. Tests pass a private hive.
    pub(super) const USER: HKEY = HKEY_CURRENT_USER;

    fn class_key() -> String {
        format!("Software\\Classes\\CLSID\\{CLSID}")
    }

    fn server_key() -> String {
        format!("{}\\InprocServer32", class_key())
    }

    fn handler_key() -> String {
        format!(
            "Software\\Classes\\SystemFileAssociations\\.svg\\ShellEx\\{THUMBNAIL_PROVIDER_IID}"
        )
    }

    pub(super) fn default_value(root: HKEY, subkey: &str) -> Result<Option<String>, String> {
        let subkey_wide = wide(subkey);
        // Registry paths may exceed `MAX_PATH`, and this is the longest Windows path.
        let mut buffer = vec![0u16; 32_768];
        let mut size = (buffer.len() * 2) as u32;
        // SAFETY: `subkey_wide` is NUL-terminated and outlives the call, a null value name means the
        // default value, and `size` holds the byte length of `buffer`, which the call fills.
        let status = unsafe {
            RegGetValueW(
                root,
                PCWSTR(subkey_wide.as_ptr()),
                PCWSTR::null(),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut size),
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        status
            .ok()
            .map_err(|error| format!("RegGetValueW {subkey}: {error}"))?;
        Ok(Some(crate::utils::string_from_wide(&buffer)))
    }

    pub(super) fn owner(root: HKEY, own_dll: &str) -> Result<Owner, String> {
        let handler = default_value(root, &handler_key())?;
        let registered_dll = default_value(root, &server_key())?;
        Ok(owner_of(
            handler.as_deref(),
            registered_dll.as_deref(),
            own_dll,
        ))
    }

    fn write_key(
        root: HKEY,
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
                root,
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

    fn delete_tree(root: HKEY, subkey: &str) -> Result<(), String> {
        let subkey_wide = wide(subkey);
        // SAFETY: `subkey_wide` is a NUL-terminated string that lives for the whole call.
        let status = unsafe { RegDeleteTreeW(root, PCWSTR(subkey_wide.as_ptr())) };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        status
            .ok()
            .map_err(|error| format!("RegDeleteTreeW {subkey}: {error}"))
    }

    pub(super) fn notify_shell() {
        // SAFETY: no item pointers are passed (SHCNF_IDLIST with None/None).
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }

    pub(super) fn register(root: HKEY, dll_path: &str) -> Result<(), String> {
        write_key(root, &class_key(), FRIENDLY_NAME, None)?;
        // The provider runs in the surrogate's STA, where GDI is safe.
        write_key(
            root,
            &server_key(),
            dll_path,
            Some(("ThreadingModel", "Apartment")),
        )?;
        write_key(root, &handler_key(), CLSID, None)
    }

    /// `false` means the registration belongs to another copy.
    pub(super) fn unregister(root: HKEY, own_dll: &str) -> Result<bool, String> {
        let owner = owner(root, own_dll)?;
        if owner == Owner::OtherCopy {
            return Ok(false);
        }
        if owner == Owner::This {
            delete_tree(root, &handler_key())?;
        }
        delete_tree(root, &class_key())?;
        Ok(true)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows::Win32::System::Registry::{KEY_ALL_ACCESS, RegLoadAppKeyW};

        /// A registry hive in a temporary file, invisible to other processes.
        struct PrivateHive {
            root: HKEY,
            directory: tempfile::TempDir,
        }

        impl PrivateHive {
            fn new() -> Self {
                let directory = tempfile::tempdir().expect("tempdir");
                let file = wide(&directory.path().join("hive.dat").to_string_lossy());
                let mut root = HKEY::default();
                // SAFETY: `file` is a NUL-terminated path that outlives the call and `root`
                // receives a handle that is closed on drop.
                unsafe {
                    RegLoadAppKeyW(PCWSTR(file.as_ptr()), &mut root, KEY_ALL_ACCESS.0, 0, None)
                }
                .ok()
                .expect("load a private hive");
                Self { root, directory }
            }

            fn dll(&self, copy: &str) -> String {
                let path = self.directory.path().join(copy);
                std::fs::write(&path, b"dll").expect("write dll");
                path.to_string_lossy().into_owned()
            }

            fn keys(&self) -> (Option<String>, Option<String>) {
                let read = |key: &str| default_value(self.root, key).expect("read key");
                (read(&handler_key()), read(&server_key()))
            }
        }

        impl Drop for PrivateHive {
            fn drop(&mut self) {
                // SAFETY: `root` was opened by `RegLoadAppKeyW` and is closed once.
                unsafe {
                    let _ = RegCloseKey(self.root);
                }
            }
        }

        #[test]
        fn own_registration_is_removed_whole() {
            let hive = PrivateHive::new();
            let own = hive.dll("own.dll");
            register(hive.root, &own).expect("register");
            assert_eq!(hive.keys(), (Some(CLSID.to_string()), Some(own.clone())));

            assert_eq!(unregister(hive.root, &own.to_uppercase()), Ok(true));

            assert_eq!(hive.keys(), (None, None));
        }

        #[test]
        fn another_provider_keeps_its_handler() {
            let hive = PrivateHive::new();
            let own = hive.dll("own.dll");
            let other = "{11111111-2222-3333-4444-555555555555}";
            register(hive.root, &own).expect("register");
            write_key(hive.root, &handler_key(), other, None).expect("take the handler over");

            assert_eq!(owner(hive.root, &own), Ok(Owner::OtherProvider));
            assert_eq!(unregister(hive.root, &own), Ok(true));

            assert_eq!(hive.keys(), (Some(other.to_string()), None));
        }

        #[test]
        fn another_copy_keeps_its_registration_while_its_dll_exists() {
            let hive = PrivateHive::new();
            let own = hive.dll("own.dll");
            let other = hive.dll("other.dll");
            register(hive.root, &other).expect("register");

            assert_eq!(unregister(hive.root, &own), Ok(false));
            assert_eq!(hive.keys(), (Some(CLSID.to_string()), Some(other.clone())));

            std::fs::remove_file(&other).expect("remove the other dll");
            assert_eq!(unregister(hive.root, &own), Ok(true));
            assert_eq!(hive.keys(), (None, None));
        }
    }
}
