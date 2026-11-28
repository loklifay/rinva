//! Archive browsing commands. The archive reader itself lives in [`crate::archive`].

use crate::error::{CommandResult, ErrorContext};
use crate::models::ImageEntry;

/// Lists the archive's images. Only the ZIP central directory is read; an entry is extracted on
/// first access, so the returned paths do not exist on disk yet.
#[tauri::command]
pub async fn list_archive_images(path: String) -> CommandResult<Vec<ImageEntry>> {
    tokio::task::spawn_blocking(move || crate::archive::open(&path))
        .await
        .context("Task failed")?
}

/// Extensions the app opens as a folder of images.
#[tauri::command]
#[must_use]
pub fn get_archive_extensions() -> Vec<String> {
    crate::archive::ARCHIVE_EXTENSIONS
        .iter()
        .map(|extension| (*extension).to_string())
        .collect()
}
