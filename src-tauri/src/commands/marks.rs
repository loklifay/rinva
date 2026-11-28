//! Commands for ratings and labels. Storage lives in [`crate::marks`].

use crate::commands::batch::read_ordered;
use crate::error::{CommandResult, ErrorContext};
use crate::marks::{Marks, read, write};

#[tauri::command]
pub async fn get_marks(path: String) -> CommandResult<Marks> {
    if crate::archive::is_archive_entry(&path) {
        return Ok(Marks::default());
    }
    tokio::task::spawn_blocking(move || read(&path))
        .await
        .context("Task failed")
}

#[tauri::command]
pub async fn set_marks(path: String, marks: Marks) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    tokio::task::spawn_blocking(move || write(&path, &marks))
        .await
        .context("Task failed")?
}

/// Marks for a batch of files in request order. Cancellable by `request_id`.
#[tauri::command]
pub async fn get_marks_batch(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    paths: Vec<String>,
) -> CommandResult<Vec<Marks>> {
    read_ordered(&cancel, request_id, paths, read).await
}
