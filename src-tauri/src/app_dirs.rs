//! Where the application keeps its state: settings, thumbnail cache, log,
//! background-removal models and the designer draft.
//!
//! The layout is portable when the executable's name contains `portable` (the published
//! `rinva-portable.exe`) or the marker file `portable.txt` lies next to it (an installed copy).
//! Neither needs a command-line flag, which a file association would not pass. The layout is
//! resolved once per run.
//!
//! | Layout | Root |
//! |--------|------|
//! | regular | user profile (`%APPDATA%`, `%LOCALAPPDATA%`) |
//! | portable | `data` subfolder next to the executable |

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// Marker file name; its contents are not read.
const MARKER: &str = "portable.txt";

/// Part of the executable's file name, in any case, that selects the portable layout.
const PORTABLE_NAME: &str = "portable";

/// Keeps state apart from the binary and the ONNX plugin libraries.
const PORTABLE_SUBDIR: &str = "data";

static PORTABLE_ROOT: LazyLock<Option<PathBuf>> = LazyLock::new(|| {
    let exe = std::env::current_exe().ok()?;
    portable_root(&exe)
});

/// Portable storage root, if the executable is named portable or its folder holds the marker.
fn portable_root(exe: &Path) -> Option<PathBuf> {
    let exe_dir = exe.parent()?;
    let named_portable = exe.file_stem().is_some_and(|stem| {
        stem.to_string_lossy()
            .to_lowercase()
            .contains(PORTABLE_NAME)
    });
    (named_portable || exe_dir.join(MARKER).is_file()).then(|| exe_dir.join(PORTABLE_SUBDIR))
}

/// Whether state lives next to the executable instead of in the user profile.
pub fn is_portable() -> bool {
    PORTABLE_ROOT.is_some()
}

fn project_dirs() -> Option<directories::ProjectDirs> {
    directories::ProjectDirs::from("dev", "loklifay", "rinva")
}

/// The portable root, which serves all three addresses, or one profile directory.
fn resolve(
    root: Option<&Path>,
    in_profile: fn(&directories::ProjectDirs) -> &Path,
) -> Option<PathBuf> {
    match root {
        Some(root) => Some(root.to_path_buf()),
        None => project_dirs().map(|dirs| in_profile(&dirs).to_path_buf()),
    }
}

/// Settings. In the profile: `%APPDATA%\loklifay\rinva\config`.
pub fn config_dir() -> Option<PathBuf> {
    resolve(
        PORTABLE_ROOT.as_deref(),
        directories::ProjectDirs::config_dir,
    )
}

/// Data worth roaming with the profile: background-removal models.
/// In the profile: `%APPDATA%\loklifay\rinva\data`.
pub fn data_dir() -> Option<PathBuf> {
    resolve(PORTABLE_ROOT.as_deref(), directories::ProjectDirs::data_dir)
}

/// Machine-bound data: thumbnail cache, log, designer draft.
/// In the profile: `%LOCALAPPDATA%\loklifay\rinva\data`.
pub fn data_local_dir() -> Option<PathBuf> {
    resolve(
        PORTABLE_ROOT.as_deref(),
        directories::ProjectDirs::data_local_dir,
    )
}

fn webview_dir_in(root: &Path) -> PathBuf {
    root.join("webview")
}

/// WebView2 profile folder, set only for the portable layout so that no `EBWebView` folder is
/// left in the user profile. The regular layout keeps the default location.
pub fn webview_dir() -> Option<PathBuf> {
    PORTABLE_ROOT.as_deref().map(webview_dir_in)
}

/// The file name comes from the plugin, which looks for the same name on startup.
fn window_state_file_in(root: &Path) -> PathBuf {
    root.join(tauri_plugin_window_state::DEFAULT_FILENAME)
}

/// Window geometry file; `None` for the regular layout, where `tauri-plugin-window-state` uses
/// its default location.
pub fn window_state_file() -> Option<PathBuf> {
    PORTABLE_ROOT.as_deref().map(window_state_file_in)
}

/// Designer draft folder.
pub const RECOVERY_DIR: &str = "designer-recovery";

/// Legacy draft stored as a single project container. Read while [`RECOVERY_DIR`] has no manifest.
pub const RECOVERY_FILE: &str = "designer-recovery.rinva";

/// Folders for drafts the user has not yet restored or discarded, set aside so autosave can go
/// on. Each holds a [`RECOVERY_DIR`] or a [`RECOVERY_FILE`].
pub const RECOVERY_ASIDE_DIRS: [&str; 2] =
    ["designer-recovery.aside-1", "designer-recovery.aside-2"];

/// Designer library of user patterns and brush tips. Stored in [`data_dir`] so it roams with the
/// profile.
pub const LIBRARY_FILE: &str = "designer-library.rinva";

/// Creates the directory chain and returns the directory.
pub fn ensure(dir: PathBuf) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Where application state lives, for the diagnostics panel.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    pub portable: bool,
    /// Portable root or the profile's machine-data directory; empty if it cannot be determined.
    pub root: String,
    /// Name of the marker file that enables portable mode.
    pub marker: String,
}

#[tauri::command]
pub fn get_storage_info() -> StorageInfo {
    StorageInfo {
        portable: is_portable(),
        root: data_local_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .unwrap_or_default(),
        marker: MARKER.to_string(),
    }
}

/// [`describe`] with the root as a parameter, so both branches are testable on one machine.
fn describe_layout(root: Option<&Path>, in_profile: Option<PathBuf>) -> String {
    match root {
        Some(root) => format!("portable, {}", root.display()),
        None => match in_profile {
            Some(dir) => format!("in the profile, {}", dir.display()),
            None => "in the profile, directory unknown".to_string(),
        },
    }
}

/// Log and diagnostics line: the layout and its root.
pub fn describe() -> String {
    describe_layout(PORTABLE_ROOT.as_deref(), data_local_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_next_to_the_binary_turns_the_layout_portable() {
        let dir = tempfile::tempdir().expect("temp dir");
        std::fs::write(dir.path().join(MARKER), b"").expect("write marker");

        assert_eq!(
            portable_root(&dir.path().join("rinva.exe")),
            Some(dir.path().join(PORTABLE_SUBDIR))
        );
    }

    #[test]
    fn a_folder_without_the_marker_stays_on_the_profile() {
        let dir = tempfile::tempdir().expect("temp dir");

        assert_eq!(portable_root(&dir.path().join("rinva.exe")), None);
    }

    #[test]
    fn a_directory_named_like_the_marker_is_not_a_marker() {
        let dir = tempfile::tempdir().expect("temp dir");
        std::fs::create_dir(dir.path().join(MARKER)).expect("create directory");

        assert_eq!(portable_root(&dir.path().join("rinva.exe")), None);
    }

    /// The published portable executable has no marker beside it, only its name.
    #[test]
    fn an_executable_named_portable_turns_the_layout_portable_without_the_marker() {
        let dir = tempfile::tempdir().expect("temp dir");

        for name in [
            "rinva-portable.exe",
            "rinva portable (2).exe",
            "RINVA_PORTABLE.EXE",
        ] {
            assert_eq!(
                portable_root(&dir.path().join(name)),
                Some(dir.path().join(PORTABLE_SUBDIR)),
                "{name}"
            );
        }
    }

    #[test]
    fn a_portable_root_answers_for_every_address() {
        let root = PathBuf::from("E:/Rinva/data");

        for address in [
            directories::ProjectDirs::config_dir as fn(&directories::ProjectDirs) -> &Path,
            directories::ProjectDirs::data_dir,
            directories::ProjectDirs::data_local_dir,
        ] {
            assert_eq!(resolve(Some(&root), address), Some(root.clone()));
        }
    }

    #[test]
    fn profile_addresses_stay_apart() {
        let config = resolve(None, directories::ProjectDirs::config_dir).expect("config dir");
        let local = resolve(None, directories::ProjectDirs::data_local_dir).expect("data dir");

        assert_ne!(config, local);
    }

    #[test]
    fn portable_root_holds_the_browser_profile_and_the_window_state() {
        let root = PathBuf::from("E:/Rinva/data");

        assert_eq!(webview_dir_in(&root), root.join("webview"));
        assert_eq!(
            window_state_file_in(&root),
            root.join(tauri_plugin_window_state::DEFAULT_FILENAME)
        );
    }

    /// An empty path would write settings into the process working directory, which is the
    /// opened image's folder when launched through a file association.
    #[test]
    fn every_address_resolves_to_a_real_directory() {
        for dir in [config_dir(), data_dir(), data_local_dir()] {
            let dir = dir.expect("the directory must be resolvable");
            assert!(dir.is_absolute(), "{} is not absolute", dir.display());
        }
    }

    #[test]
    fn the_layout_flag_agrees_with_the_portable_only_addresses() {
        assert_eq!(is_portable(), window_state_file().is_some());
        assert_eq!(is_portable(), webview_dir().is_some());
    }

    #[test]
    fn the_layout_line_names_the_layout_and_its_root() {
        let portable = describe_layout(Some(Path::new("E:/Rinva/data")), None);
        assert!(portable.contains("portable"), "{portable}");
        assert!(portable.contains("Rinva"), "{portable}");

        let profile = describe_layout(None, Some(PathBuf::from("C:/Users/me/AppData/Local")));
        assert!(profile.contains("in the profile"), "{profile}");
        assert!(profile.contains("AppData"), "{profile}");

        // An empty string in the log would read as a write failure.
        let unknown = describe_layout(None, None);
        assert!(unknown.contains("unknown"), "{unknown}");
    }

    #[test]
    fn ensure_creates_the_whole_chain() {
        let dir = tempfile::tempdir().expect("temp dir");
        let nested = dir.path().join("data").join("logs");

        let created = ensure(nested.clone()).expect("create nested directory");

        assert_eq!(created, nested);
        assert!(nested.is_dir());
    }
}
