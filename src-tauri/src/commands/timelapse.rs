//! Designer timelapse recording.
//!
//! The frontend sends frames one at a time, so a recording lives across commands (begin, frames,
//! finish or abort). The output goes to a temporary sibling and takes the destination name only
//! at the end, under the file edit lock, so a long recording does not block edits of that path.

use super::envelope::unpack_call;
use crate::atomic_write::{Durability, TempExtension, TempFile, publish_temp};
use crate::commands::file_ops::{
    ChosenDestination, ExistingDestination, claim_numbered_sibling, refuse_unclaimed_sidecar,
};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::FileEdit;
use crate::timelapse::{TimelapseEncoder, TimelapseFormat};
use crate::utils::resolve_output_path;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::Request;

/// The active recording, at most one. A new begin replaces it, which also drops a recording
/// abandoned by a reloaded WebView.
#[derive(Default)]
pub struct TimelapseState(Mutex<Option<Arc<Recording>>>);

struct Recording {
    id: u64,
    /// `None` once finished or aborted while a frame command still holds the recording.
    output: Mutex<Option<Output>>,
}

/// Field order matters: both handles close before [`TempFile`] deletes the partial file, and
/// Windows cannot delete an open file.
struct Output {
    encoder: TimelapseEncoder<BufWriter<File>>,
    /// Second handle for syncing to disk: the APNG encoder consumes its writer on finish.
    file: File,
    temp: TempFile,
    destination: PathBuf,
    /// Applied at publication, minutes after the save dialog: a file put under the name
    /// meanwhile is refused.
    existing: ExistingDestination,
}

impl Output {
    fn open(
        path: &str,
        existing: ExistingDestination,
        format: TimelapseFormat,
        width: u32,
        height: u32,
        frames: u32,
    ) -> CommandResult<Self> {
        let destination = resolve_output_path(path)?;
        refuse_unclaimed_sidecar(&destination)?;
        let temp = TempFile::beside(&destination, TempExtension::Service)?;
        let file = File::create(temp.path()).context("Failed to create file")?;
        let sync = file.try_clone().context("Failed to create file")?;
        let encoder = TimelapseEncoder::new(BufWriter::new(file), format, width, height, frames)?;
        Ok(Self {
            encoder,
            file: sync,
            temp,
            destination,
            existing,
        })
    }

    /// A recording is minutes of work, so a name taken meanwhile does not lose it: the file goes
    /// to the first free `name (N).ext` instead.
    fn publish(self) -> CommandResult<Published> {
        let Self {
            encoder,
            file,
            temp,
            destination,
            existing,
        } = self;
        encoder.finish().context("Failed to save image")?;
        let size = file.metadata().context("Failed to save image")?.len();
        match ChosenDestination::claim(&destination.to_string_lossy(), existing) {
            Ok(chosen) => {
                chosen.edit().publishing();
                publish_temp(temp, file, Durability::Synced, &destination)?;
                chosen.commit();
                Ok(Published {
                    path: destination.to_string_lossy().into_owned(),
                    size,
                    renamed: false,
                })
            }
            Err(error) if error.code() == ErrorCode::FileExists => {
                let reserved = claim_numbered_sibling(&destination)?;
                let path = reserved.path().to_string_lossy().into_owned();
                let _edit = FileEdit::begin(&path);
                publish_temp(temp, file, Durability::Synced, reserved.path())?;
                reserved.commit();
                Ok(Published {
                    path,
                    size,
                    renamed: true,
                })
            }
            Err(error) => Err(error),
        }
    }
}

/// Where a finished recording was published and its size in bytes.
#[derive(Debug, Serialize)]
pub struct Published {
    pub path: String,
    pub size: u64,
    /// The chosen name was taken during the recording, so `path` is a numbered sibling.
    pub renamed: bool,
}

fn not_recording() -> CommandError {
    CommandError::new(ErrorCode::Internal, "Timelapse recording is not active")
}

impl TimelapseState {
    fn current(&self, id: u64) -> CommandResult<Arc<Recording>> {
        self.0
            .lock()
            .as_ref()
            .filter(|recording| recording.id == id)
            .cloned()
            .ok_or_else(not_recording)
    }

    fn take(&self, id: u64) -> Option<Arc<Recording>> {
        let mut slot = self.0.lock();
        if slot.as_ref().is_some_and(|recording| recording.id == id) {
            slot.take()
        } else {
            None
        }
    }
}

/// Parameters of [`begin_timelapse`]. `frames` is the number of frames to come: APNG stores it in
/// the header.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelapseStart {
    id: u64,
    path: String,
    existing: ExistingDestination,
    format: TimelapseFormat,
    width: u32,
    height: u32,
    frames: u32,
}

#[tauri::command]
pub async fn begin_timelapse(
    state: tauri::State<'_, TimelapseState>,
    start: TimelapseStart,
) -> CommandResult<()> {
    let TimelapseStart {
        id,
        path,
        existing,
        format,
        width,
        height,
        frames,
    } = start;
    crate::read_only::deny_write(&path)?;
    let output = tokio::task::spawn_blocking(move || {
        Output::open(&path, existing, format, width, height, frames)
    })
    .await
    .context("Task error")??;
    let recording = Arc::new(Recording {
        id,
        output: Mutex::new(Some(output)),
    });
    let replaced = state.0.lock().replace(recording);
    if let Some(replaced) = replaced {
        tokio::task::spawn_blocking(move || drop(replaced))
            .await
            .context("Task error")?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FrameArgs {
    id: u64,
    delay_ms: u32,
}

/// The envelope tail is RGBA at the clip size.
#[tauri::command]
pub async fn add_timelapse_frame(
    state: tauri::State<'_, TimelapseState>,
    request: Request<'_>,
) -> CommandResult<()> {
    let (args, rgba): (FrameArgs, Vec<u8>) = unpack_call(&request)?;
    let recording = state.current(args.id)?;
    tokio::task::spawn_blocking(move || {
        recording
            .output
            .lock()
            .as_mut()
            .ok_or_else(not_recording)?
            .encoder
            .push(&rgba, args.delay_ms)
    })
    .await
    .context("Task error")?
}

#[tauri::command]
pub async fn finish_timelapse(
    state: tauri::State<'_, TimelapseState>,
    id: u64,
) -> CommandResult<Published> {
    let recording = state.take(id).ok_or_else(not_recording)?;
    tokio::task::spawn_blocking(move || {
        let output = recording.output.lock().take().ok_or_else(not_recording)?;
        output.publish()
    })
    .await
    .context("Task error")?
}

#[tauri::command]
pub async fn abort_timelapse(
    state: tauri::State<'_, TimelapseState>,
    id: u64,
) -> CommandResult<()> {
    let Some(recording) = state.take(id) else {
        return Ok(());
    };
    tokio::task::spawn_blocking(move || drop(recording.output.lock().take()))
        .await
        .context("Task error")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();
        names
    }

    #[test]
    fn abandoned_recording_leaves_neither_temp_nor_destination() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("timelapse.gif");
        std::fs::write(&dest, b"previous").expect("write previous");

        let mut output = Output::open(
            &dest.to_string_lossy(),
            replacing(&dest),
            TimelapseFormat::Gif,
            4,
            4,
            1,
        )
        .expect("open");
        output.encoder.push(&[255; 64], 100).expect("frame");
        drop(output);

        assert_eq!(entries(dir.path()), ["timelapse.gif"]);
        assert_eq!(std::fs::read(&dest).expect("read"), b"previous");
    }

    fn replacing(path: &std::path::Path) -> ExistingDestination {
        ExistingDestination::Replace(crate::file_edit::FileRevision::of(path).expect("revision"))
    }

    #[test]
    fn published_recording_replaces_the_destination() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("timelapse.png");
        std::fs::write(&dest, b"previous").expect("write previous");

        let mut output = Output::open(
            &dest.to_string_lossy(),
            replacing(&dest),
            TimelapseFormat::Apng,
            4,
            4,
            1,
        )
        .expect("open");
        output.encoder.push(&[255; 64], 100).expect("frame");
        let published = output.publish().expect("publish");

        assert_eq!(entries(dir.path()), ["timelapse.png"]);
        assert!(!published.renamed);
        assert_eq!(
            std::fs::canonicalize(&published.path).expect("resolve published file"),
            std::fs::canonicalize(&dest).expect("resolve destination"),
        );
        let written = std::fs::read(&dest).expect("read");
        assert_eq!(written.len() as u64, published.size);
        assert!(written.starts_with(b"\x89PNG"));
    }

    /// A recording takes minutes, and another program may save under the chosen name meanwhile.
    #[test]
    fn a_file_saved_under_the_name_during_recording_is_not_replaced() {
        let dir = tempfile::tempdir().expect("tempdir");
        let free = dir.path().join("free.gif");
        let asked = dir.path().join("asked.gif");
        std::fs::write(&asked, b"asked about").expect("write asked");

        for (dest, existing) in [
            (&free, ExistingDestination::Refuse),
            (&asked, replacing(&asked)),
        ] {
            let mut output = Output::open(
                &dest.to_string_lossy(),
                existing,
                TimelapseFormat::Gif,
                4,
                4,
                1,
            )
            .expect("open");
            output.encoder.push(&[255; 64], 100).expect("frame");
            let newer = dir.path().join("newer.gif");
            std::fs::write(&newer, b"saved meanwhile").expect("write newer");
            std::fs::rename(&newer, dest).expect("save under the name");

            let published = output.publish().expect("the recording must not be lost");

            assert_eq!(std::fs::read(dest).expect("read"), b"saved meanwhile");
            let numbered = dest.with_file_name(format!(
                "{} (2).gif",
                dest.file_stem().expect("stem").to_string_lossy()
            ));
            assert!(published.renamed);
            assert_eq!(
                std::fs::canonicalize(&published.path).expect("resolve published file"),
                std::fs::canonicalize(&numbered).expect("resolve numbered file"),
            );
            let written = std::fs::read(&numbered).expect("read the recording");
            assert_eq!(written.len() as u64, published.size);
            assert!(written.starts_with(b"GIF89a"));
        }
        assert_eq!(
            entries(dir.path()),
            ["asked (2).gif", "asked.gif", "free (2).gif", "free.gif"]
        );
    }
}
