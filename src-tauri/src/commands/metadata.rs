//! Commands for descriptive metadata. Storage lives in [`crate::metadata`].

use crate::commands::batch::{FileFailure, edit_each, read_ordered};
use crate::commands::cancel::BatchCancelState;
use crate::error::{CommandResult, ErrorContext};
use crate::metadata::{Metadata, MetadataPatch, read, update};

#[tauri::command]
pub async fn get_metadata(path: String) -> CommandResult<Metadata> {
    crate::archive::ensure_ready(&path).await?;
    tokio::task::spawn_blocking(move || read(&path))
        .await
        .context("Task failed")
}

/// Takes only the edited fields: they are applied to the captions read under the file edit, so
/// a field another program changed since the editor read it keeps the new value.
#[tauri::command]
pub async fn set_metadata(path: String, patch: MetadataPatch) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    tokio::task::spawn_blocking(move || update(&path, &patch))
        .await
        .context("Task failed")?
}

/// Captions for a batch of files in request order. Archive entries come back empty:
/// reading them would unpack the whole archive.
#[tauri::command]
pub async fn get_metadata_batch(
    cancel: tauri::State<'_, BatchCancelState>,
    request_id: u64,
    paths: Vec<String>,
) -> CommandResult<Vec<Metadata>> {
    read_ordered(&cancel, request_id, paths, read).await
}

/// Applies an edit to each file of a batch and returns the files left unchanged, with reasons.
/// The frontend sends a selection in chunks under one `request_id`.
#[tauri::command]
pub async fn update_metadata(
    cancel: tauri::State<'_, BatchCancelState>,
    request_id: u64,
    paths: Vec<String>,
    patch: MetadataPatch,
) -> CommandResult<Vec<FileFailure>> {
    edit_each(&cancel, request_id, paths, move |path| update(path, &patch)).await
}
