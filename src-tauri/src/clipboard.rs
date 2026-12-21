//! Clipboard image: whether one is present, when it changes and where its snapshot lives.
//!
//! The rest of the application works with file paths (as with [`crate::archive`]), so a pasted
//! image is written to the cache as PNG and opened as a regular read-only file
//! ([`crate::read_only`]).

use crate::atomic_write::{Durability, write_file_atomic};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::models::ImageEntry;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// Frontend event on a clipboard change; carries whether an image is present.
pub const CHANGED_EVENT: &str = "clipboard-changed";

/// Snapshots kept by cleanup; the spare ones cover operations still reading the previous one.
const KEEP_SNAPSHOTS: usize = 4;

static SNAPSHOT_ROOT: LazyLock<Option<PathBuf>> =
    LazyLock::new(|| Some(crate::app_dirs::data_local_dir()?.join("clipboard")));

/// Whether the path is a clipboard image snapshot.
#[must_use]
pub fn is_snapshot(path: &str) -> bool {
    SNAPSHOT_ROOT
        .as_deref()
        .is_some_and(|root| crate::utils::is_within(Path::new(path), root))
}

/// Writes the clipboard PNG as a snapshot and returns it as a folder entry.
pub fn save(png: &[u8]) -> CommandResult<ImageEntry> {
    let root = SNAPSHOT_ROOT.as_deref().ok_or_else(|| {
        CommandError::new(
            ErrorCode::Internal,
            "No place for the clipboard snapshot: application data directory is unavailable",
        )
    })?;
    save_at(png, root)
}

/// [`save`] with an explicit root. The name is a content hash, so re-pasting reuses the file.
pub fn save_at(png: &[u8], root: &Path) -> CommandResult<ImageEntry> {
    // Another process can put anything under the "PNG" format.
    let format = image::guess_format(png)
        .map_err(|e| CommandError::from(e).context("Clipboard image is not recognised"))?;
    if format != image::ImageFormat::Png {
        return Err(CommandError::new(
            ErrorCode::UnsupportedFormat,
            format!("Clipboard holds {format:?} under the PNG format"),
        ));
    }

    std::fs::create_dir_all(root).context("Failed to create clipboard snapshot directory")?;
    let name = format!("{:016x}.png", xxhash_rust::xxh3::xxh3_64(png));
    let destination = root.join(&name);

    let same_bytes_on_disk = std::fs::metadata(&destination)
        .is_ok_and(|metadata| metadata.len() == png.len() as u64)
        && std::fs::read(&destination).is_ok_and(|saved| saved == png);
    if same_bytes_on_disk {
        // Cleanup keeps the newest snapshots; the opened one must be among them.
        std::fs::set_times(
            &destination,
            std::fs::FileTimes::new().set_modified(std::time::SystemTime::now()),
        )
        .context("Failed to refresh clipboard snapshot")?;
    } else {
        write_file_atomic(&destination, Durability::Buffered, |writer| {
            std::io::Write::write_all(writer, png)
                .map_err(|e| CommandError::from(e).context("Failed to write clipboard snapshot"))
        })?;
    }

    prune(root, &destination);

    let metadata = std::fs::metadata(&destination).context("Failed to read clipboard snapshot")?;
    Ok(ImageEntry {
        path: destination.to_string_lossy().into_owned(),
        name,
        extension: "png".to_string(),
        size: metadata.len(),
        modified: crate::utils::modified_unix_secs(&metadata),
        created: crate::utils::created_unix_secs(&metadata),
        is_raw: false,
        is_archive: false,
    })
}

/// Deletes snapshots beyond [`KEEP_SNAPSHOTS`], oldest first. The just-written one is kept even
/// if file system clocks are wrong.
fn prune(root: &Path, current: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut snapshots: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            metadata
                .is_file()
                .then(|| Some((metadata.modified().ok()?, entry.path())))
                .flatten()
        })
        .filter(|(_, path)| path.extension().is_some_and(|extension| extension == "png"))
        .collect();
    snapshots.sort_unstable_by_key(|(modified, _)| std::cmp::Reverse(*modified));

    let current = crate::utils::path_compare_key(current);
    for (_, path) in snapshots.into_iter().skip(KEEP_SNAPSHOTS) {
        if crate::utils::path_compare_key(&path) != current {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Closes the clipboard before converting, as no other program can use it while it is open.
#[cfg(windows)]
pub fn read_png() -> CommandResult<Vec<u8>> {
    match copy_image()? {
        CopiedImage::Png(png) => Ok(png),
        CopiedImage::Bitmap(bmp) => bitmap_to_png(&bmp),
    }
}

#[cfg(windows)]
enum CopiedImage {
    Png(Vec<u8>),
    Bitmap(Vec<u8>),
}

/// Tries `PNG` (lossless alpha) before the bitmap formats.
#[cfg(windows)]
fn copy_image() -> CommandResult<CopiedImage> {
    use clipboard_win::{Clipboard, Getter, formats, raw};

    let _clip = Clipboard::new_attempts(10).context("Failed to open clipboard")?;

    if let Some(png_format) = raw::register_format("PNG")
        && raw::is_format_avail(png_format.get())
    {
        let mut bytes = Vec::new();
        raw::get_vec(png_format.get(), &mut bytes).context("Failed to read PNG from clipboard")?;
        if !bytes.is_empty() {
            return Ok(CopiedImage::Png(bytes));
        }
    }

    let mut bmp = Vec::new();
    formats::Bitmap
        .read_clipboard(&mut bmp)
        .map_err(|_| CommandError::new(ErrorCode::ClipboardEmpty, "No image in the clipboard"))?;
    Ok(CopiedImage::Bitmap(bmp))
}

/// The DIB header comes from another process, so it is decoded under the shared limits.
#[cfg(windows)]
fn bitmap_to_png(bmp: &[u8]) -> CommandResult<Vec<u8>> {
    let img = crate::utils::decode_bytes(bmp)
        .map_err(|e| CommandError::from(e).context("Failed to decode clipboard bitmap"))?;
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|e| CommandError::from(e).context("Failed to encode clipboard PNG"))?;
    Ok(png)
}

#[cfg(not(windows))]
pub fn read_png() -> CommandResult<Vec<u8>> {
    Err(CommandError::new(
        ErrorCode::ClipboardUnsupported,
        "Raster clipboard is implemented on Windows only",
    ))
}

/// Whether the clipboard holds an image [`read_png`] can return. The clipboard is not opened, so
/// a writer is not disturbed.
#[cfg(windows)]
#[must_use]
pub fn has_image() -> bool {
    use clipboard_win::{formats, raw};

    raw::register_format("PNG").is_some_and(|png| raw::is_format_avail(png.get()))
        || raw::is_format_avail(formats::CF_DIB)
}

#[cfg(not(windows))]
#[must_use]
pub fn has_image() -> bool {
    false
}

/// Number that Windows increments on every clipboard change in the session, `None` without
/// access to the clipboard. Tells whether contents written earlier are still there.
#[cfg(windows)]
#[must_use]
pub fn sequence() -> Option<u32> {
    clipboard_win::raw::seq_num().map(std::num::NonZeroU32::get)
}

#[cfg(not(windows))]
#[must_use]
pub fn sequence() -> Option<u32> {
    None
}

/// Emits [`CHANGED_EVENT`] on every clipboard change via `AddClipboardFormatListener`. The
/// thread lives until the process ends.
#[cfg(windows)]
pub fn watch(app: tauri::AppHandle) {
    use tauri::Emitter;

    let spawned = std::thread::Builder::new()
        .name("clipboard-watch".into())
        .spawn(move || {
            // The message window belongs to the creating thread, so the monitor is built here.
            let mut monitor = match clipboard_win::Monitor::new() {
                Ok(monitor) => monitor,
                Err(error) => {
                    tracing::warn!("clipboard watching not started: {error}");
                    return;
                }
            };
            loop {
                match monitor.recv() {
                    Ok(true) => {
                        if let Err(error) = app.emit(CHANGED_EVENT, has_image()) {
                            tracing::warn!("failed to report a clipboard change: {error}");
                        }
                    }
                    Ok(false) => return,
                    Err(error) => {
                        tracing::warn!("clipboard watching stopped: {error}");
                        return;
                    }
                }
            }
        });
    if let Err(error) = spawned {
        tracing::warn!("failed to start clipboard watching: {error}");
    }
}

#[cfg(not(windows))]
pub fn watch(_app: tauri::AppHandle) {}
