//! Auto-update: checks the GitHub Releases manifest and installs.
//!
//! `tauri-plugin-updater` downloads and verifies the signature; progress goes to the frontend
//! as events.

use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::Emitter;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};

/// The update found by the last check, so that the release shown to the user is the one installed.
#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Arc<Update>>>);

/// Minimum gap between progress events; downloads deliver thousands of chunks.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateCheck {
    /// The build has no signature verification key; a build state, not a failure.
    NotConfigured,
    UpToDate,
    #[serde(rename_all = "camelCase")]
    Available {
        version: String,
        current_version: String,
        notes: Option<String>,
        /// The installer would put a second copy into the profile instead of updating this one,
        /// so a portable copy offers the release page.
        portable: bool,
    },
}

/// Whether `tauri.conf.json` has a non-empty updater `pubkey`; without it a swapped artifact
/// cannot be told from the real one.
fn update_channel_configured(app: &tauri::AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("pubkey"))
        .and_then(serde_json::Value::as_str)
        .is_some_and(|pubkey| !pubkey.trim().is_empty())
}

#[tauri::command]
pub async fn check_for_update(
    app: tauri::AppHandle,
    pending: tauri::State<'_, PendingUpdate>,
) -> CommandResult<UpdateCheck> {
    if !update_channel_configured(&app) {
        return Ok(UpdateCheck::NotConfigured);
    }

    let found = app.updater()?.check().await?;

    let Some(update) = found else {
        *pending.0.lock() = None;
        return Ok(UpdateCheck::UpToDate);
    };

    let check = UpdateCheck::Available {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        portable: crate::app_dirs::is_portable(),
    };
    *pending.0.lock() = Some(Arc::new(update));

    Ok(check)
}

/// On Windows success never returns: the plugin exits right after launching the installer, which
/// restarts the app (`installMode: passive`, `/P /R` for NSIS).
#[tauri::command]
pub async fn install_update(
    window: tauri::Window,
    pending: tauri::State<'_, PendingUpdate>,
) -> CommandResult<()> {
    if crate::app_dirs::is_portable() {
        return Err(CommandError::new(
            ErrorCode::Internal,
            "A portable copy is updated from the releases page, not by the installer",
        ));
    }
    let update = {
        let guard = pending.0.lock();
        guard.clone()
    }
    .ok_or_else(|| {
        CommandError::new(
            ErrorCode::Internal,
            "install_update called before a successful check",
        )
    })?;

    let mut downloaded: u64 = 0;
    let mut last_emit: Option<Instant> = None;

    let progress_window = window.clone();
    let on_chunk = move |chunk: usize, total: Option<u64>| {
        downloaded = downloaded.saturating_add(chunk as u64);
        // The last chunk is always emitted so the progress bar reaches the end.
        let done = total.is_some_and(|total| downloaded >= total);
        if !done && last_emit.is_some_and(|at| at.elapsed() < PROGRESS_INTERVAL) {
            return;
        }
        last_emit = Some(Instant::now());
        if let Err(e) = progress_window.emit(
            "update-download-progress",
            serde_json::json!({ "downloaded": downloaded, "total": total }),
        ) {
            tracing::warn!("Failed to emit update download progress: {}", e);
        }
    };

    let install_window = window.clone();
    let on_finish = move || {
        if let Err(e) = install_window.emit("update-install-started", ()) {
            tracing::warn!("Failed to emit update install start: {}", e);
        }
    };

    let bytes = update.download(on_chunk, on_finish).await?;
    tokio::task::spawn_blocking(move || {
        // The plugin exits the process without `RunEvent::Exit`.
        let _halted = crate::file_edit::halt(crate::file_edit::EXIT_WAIT);
        update.install(bytes)
    })
    .await
    .context("Task failed")??;

    Ok(())
}
