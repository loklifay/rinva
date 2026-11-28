//! Designer action set files (`.rinva-actions`).
//!
//! Only the frontend knows the JSON schema; the backend checks the size and writes atomically.

use crate::atomic_write::{Durability, write_file_atomic};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::utils::resolve_output_path;
use serde_json::Value;
use std::io::{BufReader, Read};
use std::path::Path;

/// A realistic set is tens of kilobytes; the cap rejects a foreign multi-gigabyte file before it
/// is read into memory.
pub const MAX_ACTIONS_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[tauri::command]
pub async fn save_actions_file(path: String, contents: Value) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    tokio::task::spawn_blocking(move || save_actions_file_at(&path, &contents))
        .await
        .context("Task error")?
}

#[tauri::command]
pub async fn load_actions_file(path: String) -> CommandResult<Value> {
    tokio::task::spawn_blocking(move || load_actions_file_at(Path::new(&path)))
        .await
        .context("Task error")?
}

pub fn save_actions_file_at(path: &str, contents: &Value) -> CommandResult<()> {
    let path = resolve_output_path(path)?;
    write_file_atomic(&path, Durability::Synced, |writer| {
        serde_json::to_writer_pretty(writer, contents).context("Failed to write actions file")
    })
}

pub fn load_actions_file_at(path: &Path) -> CommandResult<Value> {
    let file = std::fs::File::open(path).context("Failed to open actions file")?;
    let length = file
        .metadata()
        .context("Failed to read actions file")?
        .len();
    if length > MAX_ACTIONS_FILE_BYTES {
        return Err(CommandError::new(
            ErrorCode::FileTooLarge,
            format!("Actions file is {length} bytes (max {MAX_ACTIONS_FILE_BYTES})"),
        )
        .with("sizeBytes", length.to_string())
        .with("maxBytes", MAX_ACTIONS_FILE_BYTES.to_string()));
    }
    serde_json::from_reader(BufReader::new(file.take(MAX_ACTIONS_FILE_BYTES)))
        .context("Failed to parse actions file")
}
