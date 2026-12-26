//! "Set as desktop background" with undo.
//!
//! The previous wallpaper of every monitor and the fit mode are remembered for the current
//! run only.

use crate::atomic_write::{Durability, write_file_atomic};
use crate::commands::file_ops::{WHITE, without_unsupported_alpha};
use crate::error::{CommandError, CommandResult, ErrorCode};
use crate::utils::Orientation;
use image::ImageFormat;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// Formats every supported Windows version sets as wallpaper directly. WebP, HEIC, AVIF and JXL
/// need Store codecs that may be absent; RAW and SVG are never supported.
const NATIVE_EXTENSIONS: [&str; 7] = ["jpg", "jpeg", "jpe", "jfif", "png", "bmp", "dib"];

const COPY_PREFIX: &str = "wallpaper-";

/// Per-process copy counter; keeps names unique for two installs within one millisecond.
static COPY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WallpaperFit {
    Fill,
    Fit,
    Stretch,
    Center,
    Tile,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MonitorWallpaper {
    monitor: String,
    path: String,
}

/// Wallpaper before the last install. An empty path means a solid color.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PreviousWallpaper {
    monitors: Vec<MonitorWallpaper>,
    position: i32,
}

/// Undo target. The lock is held through the whole install or restore, so the two never
/// interleave, and the target is cleared only after a restore fully succeeds.
#[derive(Default)]
pub struct WallpaperState(Arc<Mutex<Option<PreviousWallpaper>>>);

/// Whether the system needs its own copy. Windows ignores the rotation tag for wallpapers, and
/// archive pages and clipboard snapshots live in a cache that cleanup may delete.
fn needs_copy(path: &Path, orientation: Orientation, cached: bool) -> bool {
    let native = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            NATIVE_EXTENSIONS
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
        });
    cached || orientation != Orientation::IDENTITY || !native
}

/// Deletable wallpaper copies: all except `keep` (the new copy and undo targets).
fn stale_copies(entries: impl IntoIterator<Item = PathBuf>, keep: &[&Path]) -> Vec<PathBuf> {
    let keep: Vec<String> = keep
        .iter()
        .map(|path| crate::utils::path_compare_key(path))
        .collect();
    entries
        .into_iter()
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(COPY_PREFIX))
        })
        .filter(|path| !keep.contains(&crate::utils::path_compare_key(path)))
        .collect()
}

fn copies_dir() -> CommandResult<PathBuf> {
    let root = crate::app_dirs::data_local_dir().ok_or_else(|| {
        CommandError::new(ErrorCode::Internal, "Application data directory is unknown")
    })?;
    Ok(crate::app_dirs::ensure(root.join("wallpaper"))?)
}

/// The file handed to the system. Copies always get a fresh name, since Windows treats a path
/// equal to the current wallpaper as the same picture and may show stale content. A transparent
/// picture is copied over white.
fn prepare_source(path: &str, copies: &Path) -> CommandResult<PathBuf> {
    let source = Path::new(path);
    let orientation = crate::commands::exif::read_orientation(source);
    if !needs_copy(source, orientation, crate::read_only::is_read_only(path)) {
        return Ok(source.to_path_buf());
    }

    let mut image = crate::commands::image::decode_oriented(path)?;
    // The copy carries no profile, so its pixels are read as sRGB.
    if let Some(profile) =
        crate::commands::image::embedded_profile(path).and_then(crate::icc::of_rgb_raster)
        && let Some(converted) = crate::icc::to_srgb(&image.to_rgba8(), &profile)
    {
        image = converted.into();
    }
    let pixels = without_unsupported_alpha(image, ImageFormat::Jpeg, || Ok(WHITE))?.into_rgb8();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default();
    let sequence = COPY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let destination = copies.join(format!("{COPY_PREFIX}{stamp}-{sequence}.jpg"));
    write_file_atomic(&destination, Durability::Synced, |writer| {
        image::codecs::jpeg::JpegEncoder::new_with_quality(writer, 95)
            .encode_image(&pixels)
            .map_err(CommandError::from)
    })?;
    Ok(destination)
}

fn remove_stale_copies(copies: &Path, keep: &[&Path]) {
    let Ok(entries) = std::fs::read_dir(copies) else {
        return;
    };
    let paths = entries.filter_map(|entry| entry.ok().map(|entry| entry.path()));
    for stale in stale_copies(paths, keep) {
        if let Err(error) = std::fs::remove_file(&stale) {
            tracing::warn!(
                "the old wallpaper copy was not removed: {}: {error}",
                stale.display()
            );
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::{MonitorWallpaper, PreviousWallpaper, WallpaperFit};
    use crate::error::CommandResult;
    use std::path::Path;
    use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree};
    use windows::Win32::UI::Shell::{
        DESKTOP_WALLPAPER_POSITION, DWPOS_CENTER, DWPOS_FILL, DWPOS_FIT, DWPOS_STRETCH, DWPOS_TILE,
        DesktopWallpaper, IDesktopWallpaper,
    };
    use windows::core::{HSTRING, PCWSTR, PWSTR};

    /// A string the shell allocated with `CoTaskMemAlloc`.
    struct TaskString(PWSTR);

    impl TaskString {
        fn read(&self) -> String {
            if self.0.is_null() {
                return String::new();
            }
            // SAFETY: the pointer is non-null and came from the shell as a NUL-terminated string,
            // which stays alive as long as `self`.
            unsafe { self.0.to_string().unwrap_or_default() }
        }
    }

    impl Drop for TaskString {
        fn drop(&mut self) {
            // SAFETY: the string was allocated by `CoTaskMemAlloc` and is freed exactly once;
            // `CoTaskMemFree` accepts a null pointer.
            unsafe { CoTaskMemFree(Some(self.0.0 as *const core::ffi::c_void)) }
        }
    }

    fn position_of(fit: WallpaperFit) -> DESKTOP_WALLPAPER_POSITION {
        match fit {
            WallpaperFit::Fill => DWPOS_FILL,
            WallpaperFit::Fit => DWPOS_FIT,
            WallpaperFit::Stretch => DWPOS_STRETCH,
            WallpaperFit::Center => DWPOS_CENTER,
            WallpaperFit::Tile => DWPOS_TILE,
        }
    }

    /// The caller must hold an initialized COM apartment.
    fn desktop() -> CommandResult<IDesktopWallpaper> {
        // SAFETY: the CLSID is a constant from the Windows headers, the requested interface is
        // one the class implements, and the caller holds the COM apartment.
        Ok(unsafe { CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)? })
    }

    pub fn snapshot() -> CommandResult<PreviousWallpaper> {
        let desktop = desktop()?;
        // SAFETY: calls on a live COM object; shell-allocated strings pass at once to
        // `TaskString`, and the monitor id is passed back while it is alive.
        unsafe {
            let count = desktop.GetMonitorDevicePathCount()?;
            let mut monitors = Vec::with_capacity(count as usize);
            for index in 0..count {
                let monitor = TaskString(desktop.GetMonitorDevicePathAt(index)?);
                let path = TaskString(desktop.GetWallpaper(PCWSTR(monitor.0.0))?);
                monitors.push(MonitorWallpaper {
                    monitor: monitor.read(),
                    path: path.read(),
                });
            }
            let position = desktop.GetPosition()?.0;
            Ok(PreviousWallpaper { monitors, position })
        }
    }

    pub fn apply(path: &Path, fit: Option<WallpaperFit>) -> CommandResult<()> {
        let desktop = desktop()?;
        let wallpaper = HSTRING::from(path.as_os_str());
        // SAFETY: calls on a live COM object; `wallpaper` is a NUL-terminated string that lives to
        // the end of the block, and a null monitor id means "all monitors" by contract.
        unsafe {
            if let Some(fit) = fit {
                desktop.SetPosition(position_of(fit))?;
            }
            desktop.SetWallpaper(PCWSTR::null(), &wallpaper)?;
        }
        Ok(())
    }

    pub fn restore(previous: &PreviousWallpaper) -> CommandResult<()> {
        let desktop = desktop()?;
        // SAFETY: calls on a live COM object; the monitor and path strings become `HSTRING`s that
        // live to the end of each iteration.
        unsafe {
            desktop.SetPosition(DESKTOP_WALLPAPER_POSITION(previous.position))?;
            let mut restored_any = false;
            for monitor in &previous.monitors {
                if monitor.path.is_empty() {
                    continue;
                }
                let id = HSTRING::from(monitor.monitor.as_str());
                let path = HSTRING::from(monitor.path.as_str());
                desktop.SetWallpaper(&id, &path)?;
                restored_any = true;
            }
            if !restored_any {
                desktop.Enable(false)?;
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{PreviousWallpaper, WallpaperFit};
    use crate::error::{CommandError, CommandResult, ErrorCode};
    use std::path::Path;

    fn unsupported<T>() -> CommandResult<T> {
        Err(CommandError::new(
            ErrorCode::Internal,
            "Setting the desktop wallpaper is supported only on Windows",
        ))
    }

    pub fn snapshot() -> CommandResult<PreviousWallpaper> {
        unsupported()
    }

    pub fn apply(_path: &Path, _fit: Option<WallpaperFit>) -> CommandResult<()> {
        unsupported()
    }

    pub fn restore(_previous: &PreviousWallpaper) -> CommandResult<()> {
        unsupported()
    }
}

fn with_com<R>(work: impl FnOnce() -> R) -> R {
    #[cfg(windows)]
    {
        crate::explorer_sort::with_apartment_com(work)
    }
    #[cfg(not(windows))]
    {
        work()
    }
}

/// Without `fit` the system's current placement mode is kept.
#[tauri::command]
pub async fn set_wallpaper(
    path: String,
    fit: Option<WallpaperFit>,
    state: tauri::State<'_, WallpaperState>,
) -> CommandResult<()> {
    crate::archive::ensure_ready(&path).await?;

    let undo = Arc::clone(&state.0);
    crate::blocking::spawn(move || {
        install_with(&undo, &path, &copies_dir()?, |source, undo| {
            with_com(|| {
                let previous = imp::snapshot()?;
                if let Err(error) = imp::apply(source, fit) {
                    if imp::restore(&previous).is_err() {
                        *undo = Some(previous);
                    }
                    return Err(error);
                }
                Ok(previous)
            })
        })
    })
    .await?
}

/// `apply` sets the prepared picture and returns the replaced wallpaper. The lock covers the
/// preparation, or cleanup could delete a copy that another install has not set yet.
fn install_with(
    undo: &Mutex<Option<PreviousWallpaper>>,
    path: &str,
    copies: &Path,
    apply: impl FnOnce(&Path, &mut Option<PreviousWallpaper>) -> CommandResult<PreviousWallpaper>,
) -> CommandResult<()> {
    let mut undo = undo.lock();
    let source = prepare_source(path, copies)?;
    let previous = apply(&source, &mut undo)?;
    let mut keep: Vec<&Path> = previous
        .monitors
        .iter()
        .map(|monitor| Path::new(monitor.path.as_str()))
        .collect();
    keep.push(&source);
    remove_stale_copies(copies, &keep);
    *undo = Some(previous);
    Ok(())
}

#[tauri::command]
pub async fn restore_wallpaper(state: tauri::State<'_, WallpaperState>) -> CommandResult<()> {
    let undo = Arc::clone(&state.0);
    crate::blocking::spawn(move || {
        restore_with(&undo, |previous| with_com(|| imp::restore(previous)))
    })
    .await?
}

/// The undo target survives a failed restore, so the user can try again.
fn restore_with(
    undo: &Mutex<Option<PreviousWallpaper>>,
    restore: impl FnOnce(&PreviousWallpaper) -> CommandResult<()>,
) -> CommandResult<()> {
    let mut undo = undo.lock();
    let Some(previous) = undo.as_ref() else {
        return Err(CommandError::new(
            ErrorCode::NothingToRestore,
            "No wallpaper to restore",
        ));
    };
    restore(previous)?;
    *undo = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_formats_without_rotation_are_used_in_place() {
        for name in ["a.jpg", "a.JPEG", "a.png", "a.bmp", "a.jfif"] {
            assert!(
                !needs_copy(Path::new(name), Orientation::IDENTITY, false),
                "{name}"
            );
        }
    }

    #[test]
    fn formats_windows_may_not_read_are_copied() {
        for name in ["a.webp", "a.heic", "a.avif", "a.jxl", "a.svg", "a.cr2", "a"] {
            assert!(
                needs_copy(Path::new(name), Orientation::IDENTITY, false),
                "{name}"
            );
        }
    }

    #[test]
    fn rotation_tag_forces_a_copy() {
        assert!(needs_copy(
            Path::new("a.jpg"),
            Orientation::from_exif(6),
            false
        ));
    }

    #[test]
    fn archive_entry_forces_a_copy() {
        assert!(needs_copy(Path::new("a.jpg"), Orientation::IDENTITY, true));
    }

    #[test]
    fn a_transparent_picture_is_copied_over_white() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("logo.webp");
        image::RgbaImage::from_fn(32, 16, |x, _| {
            image::Rgba([10, 20, 30, if x < 16 { 255 } else { 0 }])
        })
        .save(&source)
        .expect("write webp");

        let copy = prepare_source(&source.to_string_lossy(), dir.path()).expect("copy");

        let copy = image::open(copy).expect("decode copy").into_rgb8();
        let near = |x: u32, expected: [u8; 3]| {
            let color = copy.get_pixel(x, 8).0;
            assert!(
                color.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 4),
                "{color:?} at {x} instead of {expected:?}"
            );
        };
        near(4, [10, 20, 30]);
        near(28, [255, 255, 255]);
    }

    #[test]
    fn stale_copies_spare_the_new_copy_and_the_undo_target() {
        let dir = Path::new("C:\\data\\wallpaper");
        let new = dir.join("wallpaper-3-0.jpg");
        let undo = dir.join("wallpaper-2-0.jpg");
        let old = dir.join("wallpaper-1-0.jpg");
        let foreign = dir.join("notes.txt");

        let stale = stale_copies(
            [new.clone(), undo.clone(), old.clone(), foreign],
            &[&new, &undo],
        );

        assert_eq!(stale, vec![old]);
    }

    #[test]
    fn concurrent_installs_keep_the_copies_in_use() {
        let dir = tempfile::tempdir().expect("tempdir");
        let copies = dir.path().join("wallpaper");
        std::fs::create_dir(&copies).expect("create copies dir");
        let picture = dir.path().join("picture.tif");
        image::RgbImage::new(8, 8)
            .save(&picture)
            .expect("write picture");
        let picture = picture.to_string_lossy();
        let undo = Mutex::new(None);
        let desktop = Mutex::new(String::new());
        let start = std::sync::Barrier::new(8);

        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    start.wait();
                    install_with(&undo, &picture, &copies, |source, _| {
                        assert!(source.is_file(), "the prepared copy must still be there");
                        let path =
                            std::mem::replace(&mut *desktop.lock(), source.display().to_string());
                        Ok(PreviousWallpaper {
                            monitors: vec![MonitorWallpaper {
                                monitor: "monitor".into(),
                                path,
                            }],
                            position: 0,
                        })
                    })
                    .expect("install");
                });
            }
        });

        assert!(Path::new(desktop.lock().as_str()).is_file());
        restore_with(&undo, |previous| {
            assert!(Path::new(&previous.monitors[0].path).is_file());
            Ok(())
        })
        .expect("restore");
    }

    #[test]
    fn a_failed_restore_keeps_the_undo_target() {
        let previous = PreviousWallpaper {
            monitors: vec![MonitorWallpaper {
                monitor: "monitor".into(),
                path: "C:\\old.jpg".into(),
            }],
            position: 0,
        };
        let undo = Mutex::new(Some(previous.clone()));

        let failed = restore_with(&undo, |_| {
            Err(CommandError::new(ErrorCode::Internal, "busy"))
        });
        assert!(failed.is_err());
        assert_eq!(undo.lock().as_ref(), Some(&previous));

        restore_with(&undo, |_| Ok(())).expect("restore");
        assert_eq!(*undo.lock(), None);
        let again = restore_with(&undo, |_| Ok(())).expect_err("nothing left to restore");
        assert_eq!(again.code(), ErrorCode::NothingToRestore);
    }

    /// Manual check of the COM bindings: reads this machine's real wallpapers without changing
    /// them. CI may have no desktop.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn snapshot_reads_every_monitor() {
        let previous = with_com(imp::snapshot).expect("snapshot");

        assert!(!previous.monitors.is_empty());
        assert!(previous.monitors.iter().all(|m| !m.monitor.is_empty()));
    }
}
