//! Designer action set files (`.rinva-actions`).
//!
//! Only the frontend knows the JSON schema; the backend checks the size and writes atomically.

use crate::commands::file_ops::{ExistingDestination, write_chosen_file};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::utils::resolve_output_path;
use serde_json::Value;
use std::io::{BufReader, Read, Write};
use std::path::Path;

/// A realistic set is tens of kilobytes; the cap rejects a foreign multi-gigabyte file before it
/// is read into memory.
pub const MAX_ACTIONS_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[tauri::command]
pub async fn save_actions_file(
    path: String,
    existing: ExistingDestination,
    contents: Value,
) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    crate::blocking::spawn(move || save_actions_file_at(&path, existing, &contents))
        .await
        .context("Task error")?
}

#[tauri::command]
pub async fn load_actions_file(path: String) -> CommandResult<Value> {
    crate::blocking::spawn(move || load_actions_file_at(Path::new(&path)))
        .await
        .context("Task error")?
}

/// Refuses a set that [`load_actions_file_at`] would reject for its size.
pub fn save_actions_file_at(
    path: &str,
    existing: ExistingDestination,
    contents: &Value,
) -> CommandResult<()> {
    let path = resolve_output_path(path)?;
    let bytes = serde_json::to_vec_pretty(contents).context("Failed to serialize actions file")?;
    let length = bytes.len() as u64;
    if length > MAX_ACTIONS_FILE_BYTES {
        return Err(actions_file_too_large(length));
    }
    write_chosen_file(&path, existing, |writer| {
        writer
            .write_all(&bytes)
            .context("Failed to write actions file")
    })?;
    Ok(())
}

pub fn load_actions_file_at(path: &Path) -> CommandResult<Value> {
    let file = std::fs::File::open(path).context("Failed to open actions file")?;
    let length = file
        .metadata()
        .context("Failed to read actions file")?
        .len();
    if length > MAX_ACTIONS_FILE_BYTES {
        return Err(actions_file_too_large(length));
    }
    serde_json::from_reader(BufReader::new(file.take(MAX_ACTIONS_FILE_BYTES)))
        .context("Failed to parse actions file")
}

fn actions_file_too_large(length: u64) -> CommandError {
    CommandError::new(
        ErrorCode::FileTooLarge,
        format!("Actions file is {length} bytes (max {MAX_ACTIONS_FILE_BYTES})"),
    )
    .with("sizeBytes", length.to_string())
    .with("maxBytes", MAX_ACTIONS_FILE_BYTES.to_string())
}
