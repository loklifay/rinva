//! Designer autosave draft.
//!
//! A folder, not a ZIP: `draft.json` plus one immutable file per surface in `surfaces/`, named
//! by a frontend-supplied id. Autosave therefore writes only the re-encoded surfaces.
//!
//! Write order survives a crash: surfaces first, then atomic publication of the description,
//! then removal of files it no longer references.

use crate::atomic_write::{Durability, write_file_atomic};
use crate::commands::envelope::{pack_reply_with, split_parts, unpack_call_checked};
use crate::commands::project::{
    BlobEntry, LoadProjectReply, check_container_limits, if_present, read_declared, read_project,
    safe_entry_name,
};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{File, Metadata};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::{Request, Response};

const DRAFT_NAME: &str = "draft.json";
const SURFACES_DIR: &str = "surfaces";
const SURFACE_EXTENSION: &str = ".png";
const DRAFT_VERSION: u32 = 1;
const MAX_SURFACE_ID_LEN: usize = 64;

/// Empty file in an aside slot whose draft did not open.
const UNOPENED_MARK: &str = "unopened";

/// Concurrent surface writes; each is synced to disk separately, so sequential syncs of a
/// large document are much slower than a ZIP.
const SURFACE_WRITERS: usize = 4;

/// Several names may refer to one file.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurfaceRef {
    pub name: String,
    pub id: String,
    pub len: usize,
}

/// `sent` lists the surfaces whose bytes are in the envelope tail, in tail order. The rest must
/// already be in the folder from earlier saves.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveDraftArgs {
    pub manifest: serde_json::Value,
    pub surfaces: Vec<SurfaceRef>,
    pub sent: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredDraft {
    version: u32,
    manifest: serde_json::Value,
    surfaces: Vec<SurfaceRef>,
}

/// Letters, digits and hyphen only, so the file name cannot leave the folder or collide with a
/// temporary sibling.
fn safe_surface_id(id: &str) -> CommandResult<&str> {
    let ok = !id.is_empty()
        && id.len() <= MAX_SURFACE_ID_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if !ok {
        return Err(CommandError::new(
            ErrorCode::PathNotAllowed,
            format!("Unsafe recovery surface id: {id}"),
        ));
    }
    Ok(id)
}

/// One file must have one length, or a name sharing it would be read with shifted bounds.
fn surface_lengths(surfaces: &[SurfaceRef]) -> CommandResult<HashMap<&str, usize>> {
    let mut lengths = HashMap::new();
    for surface in surfaces {
        safe_entry_name(&surface.name)?;
        let id = safe_surface_id(&surface.id)?;
        if *lengths.entry(id).or_insert(surface.len) != surface.len {
            return Err("Recovery surface declares two different lengths".into());
        }
    }
    Ok(lengths)
}

fn sent_surfaces<'a>(
    sent: &'a [String],
    lengths: &HashMap<&str, usize>,
    tail: &'a [u8],
) -> CommandResult<Vec<(&'a str, &'a [u8])>> {
    let sizes: Vec<usize> = sent
        .iter()
        .map(|id| lengths.get(id.as_str()).copied())
        .collect::<Option<_>>()
        .ok_or("Recovery payload carries a surface the draft does not use")?;
    let parts = split_parts(tail, sizes)?;
    Ok(sent.iter().map(String::as_str).zip(parts).collect())
}

/// What can be refused before the tail is copied. The description's own size counts later.
fn check_sent(args: &SaveDraftArgs, tail: &[u8]) -> CommandResult<()> {
    check_draft_limits(&args.surfaces, 0)?;
    sent_surfaces(&args.sent, &surface_lengths(&args.surfaces)?, tail).map(|_| ())
}

/// Same limits as the project container: a saved draft must be openable.
fn check_draft_limits(surfaces: &[SurfaceRef], draft_len: u64) -> CommandResult<()> {
    let total = surfaces.iter().fold(draft_len, |total, surface| {
        total.saturating_add(surface.len as u64)
    });
    check_container_limits(surfaces.len(), total, draft_len)
}

fn remove_if_present(path: &Path) -> std::io::Result<()> {
    if_present(std::fs::remove_file(path)).map(|_| ())
}

fn remove_dir_if_present(path: &Path) -> std::io::Result<()> {
    if_present(std::fs::remove_dir_all(path)).map(|_| ())
}

fn epoch_millis(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(since) => since.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

/// Draft in `root`: the [`crate::app_dirs::RECOVERY_DIR`] folder, or the
/// [`crate::app_dirs::RECOVERY_FILE`] container while the folder has no description. Up to
/// [`crate::app_dirs::RECOVERY_ASIDE_DIRS`] more drafts wait aside, each moved by one rename.
pub struct RecoveryDraft {
    root: PathBuf,
    dir: PathBuf,
    legacy: PathBuf,
}

impl RecoveryDraft {
    pub fn in_data_dir(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            dir: root.join(crate::app_dirs::RECOVERY_DIR),
            legacy: root.join(crate::app_dirs::RECOVERY_FILE),
        }
    }

    /// The draft as one path to move, with the file that dates it. `None` without a draft, an
    /// error when its presence cannot be told.
    fn current(&self) -> CommandResult<Option<(PathBuf, Metadata)>> {
        for (file, moved) in [
            (self.draft_path(), &self.dir),
            (self.legacy.clone(), &self.legacy),
        ] {
            let found = if_present(std::fs::metadata(file))
                .context("Failed to check for a recovery draft")?;
            if let Some(metadata) = found {
                return Ok(Some((moved.clone(), metadata)));
            }
        }
        Ok(None)
    }

    fn aside_slots(&self) -> impl Iterator<Item = RecoveryDraft> + '_ {
        crate::app_dirs::RECOVERY_ASIDE_DIRS
            .iter()
            .map(|name| RecoveryDraft::in_data_dir(&self.root.join(name)))
    }

    /// Moves the draft into a free aside slot and returns whether there was one to move. A slot
    /// holding a draft is never reused: with both taken it fails and nothing moves.
    pub fn set_aside(&self) -> CommandResult<bool> {
        Ok(self.move_aside()?.is_some())
    }

    /// [`RecoveryDraft::set_aside`] for a draft that did not open: it is offered after the others.
    pub fn set_aside_unopened(&self) -> CommandResult<bool> {
        let Some(slot) = self.move_aside()? else {
            return Ok(false);
        };
        if let Err(error) = std::fs::write(slot.unopened_mark(), []) {
            tracing::warn!("aside draft not marked as unopened: {error}");
        }
        Ok(true)
    }

    fn unopened_mark(&self) -> PathBuf {
        self.root.join(UNOPENED_MARK)
    }

    fn move_aside(&self) -> CommandResult<Option<RecoveryDraft>> {
        let Some((source, _)) = self.current()? else {
            return Ok(None);
        };
        let slot = self
            .aside_slots()
            .find(|slot| matches!(slot.current(), Ok(None)))
            .ok_or("Both aside slots hold drafts the user has not decided about")?;
        // A slot without a draft holds at most leftovers of an interrupted move.
        remove_dir_if_present(&slot.root).context("Failed to free an aside draft slot")?;
        std::fs::create_dir_all(&slot.root).context("Failed to create an aside draft slot")?;
        let target = if source == self.dir {
            // A superseded container left behind would be offered in place of the moved draft.
            remove_if_present(&self.legacy).context("Failed to remove the superseded draft")?;
            &slot.dir
        } else {
            &slot.legacy
        };
        std::fs::rename(&source, target).context("Failed to set the recovery draft aside")?;
        Ok(Some(slot))
    }

    /// Brings the oldest aside draft back when there is no draft, so it is offered like one left by
    /// a crash. Drafts that did not open go last. A slot that cannot be read stays as it is.
    fn take_back_aside(&self) -> CommandResult<()> {
        if self.current()?.is_some() {
            return Ok(());
        }
        let mut waiting = Vec::new();
        for slot in self.aside_slots() {
            match slot.dated() {
                Ok(Some((source, saved_at))) => {
                    let unopened = slot.unopened_mark().exists();
                    waiting.push(((unopened, saved_at), source, slot));
                }
                Ok(None) => {}
                Err(error) => tracing::warn!("aside draft not checked: {error}"),
            }
        }
        let Some((_, source, oldest)) = waiting.into_iter().min_by_key(|(order, _, _)| *order)
        else {
            return Ok(());
        };
        // Without a description the folder holds only leftovers, which would block the rename.
        self.clear()?;
        let target = if source == oldest.dir {
            &self.dir
        } else {
            &self.legacy
        };
        std::fs::rename(&source, target).context("Failed to bring an aside draft back")?;
        if let Err(error) = remove_dir_if_present(&oldest.root) {
            tracing::warn!("emptied aside draft slot not removed: {error}");
        }
        Ok(())
    }

    /// Save time of the draft to offer. Without a draft the oldest aside one becomes it first.
    pub fn offered_at(&self) -> CommandResult<Option<i64>> {
        self.take_back_aside()?;
        self.saved_at()
    }

    fn draft_path(&self) -> PathBuf {
        self.dir.join(DRAFT_NAME)
    }

    fn surfaces_dir(&self) -> PathBuf {
        self.dir.join(SURFACES_DIR)
    }

    fn surface_path(&self, id: &str) -> PathBuf {
        self.surfaces_dir().join(format!("{id}{SURFACE_EXTENSION}"))
    }

    /// Returns ids of surfaces missing from both the tail and the folder; nothing is written
    /// while any are missing.
    pub fn save(&self, args: SaveDraftArgs, payload: &[u8]) -> CommandResult<Vec<String>> {
        let draft = StoredDraft {
            version: DRAFT_VERSION,
            manifest: args.manifest,
            surfaces: args.surfaces,
        };
        let draft_bytes = serde_json::to_vec(&draft)?;
        check_draft_limits(&draft.surfaces, draft_bytes.len() as u64)?;
        let lengths = surface_lengths(&draft.surfaces)?;

        let sent = sent_surfaces(&args.sent, &lengths, payload)?;
        let sent_ids: HashSet<&str> = sent.iter().map(|(id, _)| *id).collect();
        if sent_ids.len() != sent.len() {
            return Err("Recovery payload carries a surface twice".into());
        }

        let mut seen = HashSet::new();
        let missing: Vec<String> = draft
            .surfaces
            .iter()
            .filter(|surface| !sent_ids.contains(surface.id.as_str()))
            .filter(|surface| seen.insert(surface.id.as_str()))
            .filter(|surface| {
                !std::fs::metadata(self.surface_path(&surface.id))
                    .is_ok_and(|metadata| metadata.len() == surface.len as u64)
            })
            .map(|surface| surface.id.clone())
            .collect();
        if !missing.is_empty() {
            return Ok(missing);
        }

        std::fs::create_dir_all(self.surfaces_dir())
            .context("Failed to create the recovery draft directory")?;
        self.write_surfaces(&sent)?;
        write_file_atomic(self.draft_path(), Durability::Synced, |writer| {
            writer.write_all(&draft_bytes)?;
            Ok(())
        })?;

        if let Err(error) = remove_if_present(&self.legacy) {
            tracing::warn!("previous draft container not removed: {error}");
        }
        self.remove_unused_surfaces(&lengths);
        Ok(Vec::new())
    }

    fn write_surfaces(&self, sent: &[(&str, &[u8])]) -> CommandResult<()> {
        if sent.is_empty() {
            return Ok(());
        }
        let chunk = sent.len().div_ceil(SURFACE_WRITERS);
        std::thread::scope(|scope| {
            let workers: Vec<_> = sent
                .chunks(chunk)
                .map(|part| {
                    scope.spawn(move || {
                        part.iter().try_for_each(|(id, bytes)| {
                            write_file_atomic(self.surface_path(id), Durability::Synced, |writer| {
                                writer.write_all(bytes)?;
                                Ok(())
                            })
                        })
                    })
                })
                .collect();
            workers.into_iter().try_for_each(|worker| {
                worker
                    .join()
                    .map_err(|_| CommandError::from("Recovery surface writer failed"))?
            })
        })
    }

    /// Called only after the description is published; a cleanup failure does not fail the save.
    fn remove_unused_surfaces(&self, used: &HashMap<&str, usize>) {
        let Ok(entries) = std::fs::read_dir(self.surfaces_dir()) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let keep = name
                .to_str()
                .and_then(|name| name.strip_suffix(SURFACE_EXTENSION))
                .is_some_and(|id| used.contains_key(id));
            if !keep && let Err(error) = std::fs::remove_file(entry.path()) {
                tracing::warn!("extra draft file not removed: {error}");
            }
        }
    }

    pub fn load(&self) -> CommandResult<Vec<u8>> {
        match File::open(self.draft_path()) {
            Ok(file) => self.read_draft(file),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                read_project(&self.legacy.to_string_lossy())
            }
            Err(error) => {
                Err(CommandError::from(error).context("Failed to open the recovery draft"))
            }
        }
    }

    fn read_draft(&self, file: File) -> CommandResult<Vec<u8>> {
        let draft_len = file.metadata()?.len();
        check_container_limits(0, draft_len, draft_len)?;
        let mut bytes = Vec::new();
        read_declared(file, draft_len, &mut bytes)?;
        let draft: StoredDraft = serde_json::from_slice(&bytes)?;
        if draft.version != DRAFT_VERSION {
            return Err("Recovery draft has an unknown version".into());
        }
        check_draft_limits(&draft.surfaces, draft_len)?;
        surface_lengths(&draft.surfaces)?;

        let tail_len = draft
            .surfaces
            .iter()
            .try_fold(0usize, |total, surface| total.checked_add(surface.len))
            .ok_or("Recovery draft is too large to open")?;
        let reply = LoadProjectReply {
            manifest: draft.manifest,
            blobs: draft
                .surfaces
                .iter()
                .map(|surface| BlobEntry {
                    name: surface.name.clone(),
                    len: surface.len,
                })
                .collect(),
        };
        pack_reply_with(&reply, tail_len, |out| {
            for surface in &draft.surfaces {
                let file = File::open(self.surface_path(&surface.id))
                    .context("Failed to open a recovery draft surface")?;
                read_declared(file, surface.len as u64, out)?;
            }
            Ok(())
        })
    }

    /// Save time in epoch milliseconds, `None` without a draft. An unreadable one is an error:
    /// taken for absent, it would be overwritten by the next autosave.
    pub fn saved_at(&self) -> CommandResult<Option<i64>> {
        Ok(self.dated()?.map(|(_, saved_at)| saved_at))
    }

    fn dated(&self) -> CommandResult<Option<(PathBuf, i64)>> {
        let Some((path, metadata)) = self.current()? else {
            return Ok(None);
        };
        Ok(Some((path, epoch_millis(metadata.modified()?))))
    }

    /// Removal order: the container before the description so an older draft cannot resurface,
    /// the description before the surfaces so it never references deleted files.
    pub fn clear(&self) -> CommandResult<()> {
        remove_if_present(&self.legacy).context("Failed to clear the recovery draft")?;
        remove_if_present(&self.draft_path()).context("Failed to clear the recovery draft")?;
        remove_dir_if_present(&self.dir).context("Failed to clear the recovery draft")
    }
}

fn recovery_draft() -> CommandResult<RecoveryDraft> {
    let dir = crate::app_dirs::data_local_dir()
        .ok_or("Could not determine the application data directory")?;
    let dir =
        crate::app_dirs::ensure(dir).context("Failed to create the application data directory")?;
    Ok(RecoveryDraft::in_data_dir(&dir))
}

/// [`RecoveryDraft::offered_at`].
#[tauri::command]
pub async fn designer_recovery_saved_at() -> CommandResult<Option<i64>> {
    crate::blocking::spawn(|| recovery_draft()?.offered_at()).await?
}

#[tauri::command]
pub async fn set_aside_designer_recovery(unopened: bool) -> CommandResult<bool> {
    crate::blocking::spawn(move || {
        let draft = recovery_draft()?;
        if unopened {
            draft.set_aside_unopened()
        } else {
            draft.set_aside()
        }
    })
    .await?
}

/// Returns the surfaces whose bytes must be sent ([`RecoveryDraft::save`]).
#[tauri::command]
pub async fn save_designer_recovery(request: Request<'_>) -> CommandResult<Vec<String>> {
    let (args, payload) = unpack_call_checked::<SaveDraftArgs>(&request, check_sent)?;
    crate::blocking::spawn(move || recovery_draft()?.save(args, &payload)).await?
}

#[tauri::command]
pub async fn load_designer_recovery() -> CommandResult<Response> {
    let bytes = crate::blocking::spawn(|| recovery_draft()?.load()).await??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn clear_designer_recovery() -> CommandResult<()> {
    crate::blocking::spawn(|| recovery_draft()?.clear()).await?
}
