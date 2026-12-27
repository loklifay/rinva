use crate::atomic_write::{
    Durability, TempExtension, TempFile, TempRole, create_temp_sibling, write_beside,
};
use crate::commands::batch::FileFailure;
use crate::commands::cancel::StopToken;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::{
    FileEdit, FileEditSet, FileRevision, OwnEdits, Replaces, file_name_param, name_taken,
};
use crate::frame_rewrite::{
    Encoding, ExactEdit, FrameEdit, frames_would_be_lost, replaces_frames,
    rewrite as rewrite_frames,
};
use crate::models::settings::CopyFormat;
use crate::pixel_source::{CarriedMetadata, MetadataEncoder, PixelSource};
use crate::utils::{
    apply_view_transform, canonicalize_normalized, ext_of, output_format, parse_hex_color,
    path_compare_key, resolve_output_path, validate_file_name,
};
use image::{DynamicImage, ImageFormat};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

fn validate_and_resolve_rename(path: &Path, new_name: &str) -> CommandResult<PathBuf> {
    validate_file_name(new_name)?;

    let parent = path
        .parent()
        .ok_or("Could not determine parent directory")?;
    let canonical_parent = canonicalize_normalized(parent)?;
    let new_path = canonical_parent.join(new_name);

    if new_path.parent() != Some(&canonical_parent) {
        return Err(CommandError::new(
            ErrorCode::PathNotAllowed,
            "Path traversal detected: new path escapes parent directory",
        ));
    }
    crate::read_only::deny_write(&new_path.to_string_lossy())?;

    Ok(new_path)
}

/// A name reserved with `create_new` (`O_EXCL`), since Windows `rename` silently replaces a file
/// that appears after an `exists()` check. Another program's file there is never replaced or
/// removed.
pub(crate) struct ReservedPath {
    path: PathBuf,
    committed: bool,
    /// The placeholder, then the file published over it. `None` if the version is unreadable.
    holds: Option<FileRevision>,
}

impl ReservedPath {
    /// Reserves the name. A taken name is an answer to the user ("a file with this name exists"),
    /// not a failure, so `AlreadyExists` carries a `name` param for the translated message.
    pub(crate) fn claim(path: PathBuf) -> CommandResult<Self> {
        let _own = crate::own_writes::begin([&path]);
        match File::create_new(&path) {
            Ok(placeholder) => Ok(Self {
                path,
                committed: false,
                holds: FileRevision::of_file(&placeholder).ok(),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(name_taken(&path)),
            Err(e) => Err(CommandError::from(e).context("Failed to reserve destination name")),
        }
    }

    /// Reserves the first free name among `candidates`, or fails with `exhausted` if none is
    /// free. A candidate with an unclaimed sidecar counts as taken ([`refuse_unclaimed_sidecar`]).
    pub(crate) fn claim_first_free(
        candidates: impl IntoIterator<Item = PathBuf>,
        exhausted: impl FnOnce() -> CommandError,
    ) -> CommandResult<Self> {
        for candidate in candidates {
            match refuse_unclaimed_sidecar(&candidate).and_then(|()| Self::claim(candidate)) {
                Ok(reserved) => return Ok(reserved),
                Err(e) if e.code() == ErrorCode::FileExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(exhausted())
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    fn placeholder(&self) -> Replaces {
        Replaces::Placeholder(self.holds)
    }

    /// The edit of the reserved name, which publishes only over the placeholder.
    pub(crate) fn edit(&self) -> FileEdit {
        FileEdit::begin(&self.path.to_string_lossy()).replacing(Some(self.placeholder()))
    }

    /// Publishes `staged` over the placeholder. Until [`ReservedPath::commit`] the reservation
    /// removes the published file on drop.
    fn publish(&mut self, staged: TempFile) -> CommandResult<()> {
        self.placeholder().ensure_held(&self.path)?;
        self.holds = staged.commit(&self.path)?;
        Ok(())
    }

    /// Fails unless the published file is still under the name. The file index is not compared,
    /// since some file systems renumber a file. A volume that never tells versions passes.
    fn ensure_published(&self) -> CommandResult<()> {
        let is_there = match (self.holds, FileRevision::of_existing(&self.path)) {
            (Some(holds), Ok(Some(current))) => current.looks_like(holds),
            (None, Err(_)) => true,
            _ => false,
        };
        if is_there {
            return Ok(());
        }
        if self.path.exists() {
            return Err(name_taken(&self.path));
        }
        Err(CommandError::new(
            ErrorCode::FileOutdated,
            format!("The copy at {} is gone", self.path.display()),
        )
        .with("name", file_name_param(&self.path)))
    }

    /// The result is in place, so there is nothing left to clean up.
    pub(crate) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for ReservedPath {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let is_own = match self.holds {
            Some(holds) => FileRevision::of_existing(&self.path).is_ok_and(|current| {
                current.is_some_and(|current| current == holds || holds.is_same_empty_file(current))
            }),
            // Only a placeholder is recognized without a version: it is empty.
            None => std::fs::metadata(&self.path).is_ok_and(|metadata| metadata.len() == 0),
        };
        if is_own {
            let _own = crate::own_writes::begin([&self.path]);
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// `sidecar` would land next to `neighbor`, another image with its stem.
fn sidecar_shared(neighbor: &Path, sidecar: &Path) -> CommandError {
    CommandError::new(
        ErrorCode::SidecarShared,
        format!(
            "{} would be shared with {}",
            sidecar.to_string_lossy(),
            neighbor.to_string_lossy()
        ),
    )
    .with("name", file_name_param(neighbor))
    .with("sidecar", file_name_param(sidecar))
}

/// Result of [`move_file`]: the moved file's version, for undoing the move, and the sidecars that
/// also remain at the old location ([`move_across_volumes`]).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    /// `None` if it could not be read: the file is moved, but the move cannot be undone.
    pub revision: Option<FileRevision>,
    pub sidecar_failures: Vec<FileFailure>,
}

/// With `expected`, a source that is no longer that version, or one made from it by this app's
/// own edits, is refused before anything moves.
#[tauri::command]
pub async fn move_file(
    from: String,
    to: String,
    expected: Option<FileRevision>,
) -> CommandResult<Moved> {
    crate::read_only::deny_write(&from)?;
    crate::read_only::deny_write(&to)?;

    crate::blocking::spawn(move || {
        let target = resolve_output_path(&to)?;
        let (_edit, moves) =
            locked_with_sidecars(&[(PathBuf::from(&from), target)], Transfer::Move)?;
        if let Some(expected) = expected {
            expected.ensure_current(Path::new(&from), OwnEdits::Accept)?;
        }
        match rename_together(&moves) {
            Ok(revisions) => Ok(Moved {
                revision: revisions.first().copied().flatten(),
                sidecar_failures: Vec::new(),
            }),
            Err(failure) if failure.across_volumes => move_across_volumes(moves),
            Err(failure) => Err(failure.into_error()),
        }
    })
    .await?
}

/// Result of [`copy_file`] and [`duplicate_file`]: the copy and its version, for undoing it.
#[derive(Debug, serde::Serialize)]
pub struct Copied {
    pub path: String,
    /// `None` if it could not be read: the copy exists, but the copying cannot be undone.
    pub revision: Option<FileRevision>,
}

fn is_cross_device(error: &std::io::Error) -> bool {
    const ERROR_NOT_SAME_DEVICE: i32 = 17;
    const EXDEV: i32 = 18;
    error.raw_os_error()
        == Some(if cfg!(windows) {
            ERROR_NOT_SAME_DEVICE
        } else {
            EXDEV
        })
}

/// Sources move to staging names on their volume first, so a file saved under a source name
/// meanwhile stays. If the image cannot be deleted, copies are removed and sources restored.
fn move_across_volumes(moves: Vec<(PathBuf, PathBuf)>) -> CommandResult<Moved> {
    let _own = crate::own_writes::begin(moves.iter().map(|(source, _)| source));
    let mut claimed = claim_targets(moves)?;
    let staged = stage_beside(claimed.iter().map(|(source, _)| source.as_path()))?;

    let copied = claimed
        .iter_mut()
        .zip(&staged)
        .try_for_each(|((_, reserved), (_, staging))| {
            copy_onto(staging, reserved, Durability::Synced)
        });
    finish_move(copied, claimed, staged)
}

/// Deletes the staged sources of a set once every copy is confirmed at its target, or undoes the
/// whole move.
fn finish_move(
    copied: CommandResult<()>,
    claimed: Vec<(PathBuf, ReservedPath)>,
    staged: Vec<(PathBuf, PathBuf)>,
) -> CommandResult<Moved> {
    let image_moved = copied
        .and_then(|()| {
            claimed
                .iter()
                .try_for_each(|(_, reserved)| reserved.ensure_published())
        })
        .and_then(|()| match staged.first() {
            Some((_, staging)) => std::fs::remove_file(staging).map_err(|e| {
                CommandError::from(e).context("Failed to remove the source after copying")
            }),
            None => Ok(()),
        });
    if let Err(error) = image_moved {
        drop(claimed);
        return Err(with_stranded(error, &restore_staged(&staged)));
    }

    let revision = commit_targets(claimed);
    let mut stranded = Vec::new();
    for (sidecar, staging) in staged.into_iter().skip(1) {
        if let Err(error) = std::fs::remove_file(&staging) {
            let left = if rename_onto_free_name(&staging, &sidecar).is_ok() {
                sidecar
            } else {
                staging
            };
            tracing::warn!(
                "sidecar copied next to the moved file but left at {}: {error}",
                left.display()
            );
            stranded.push(FileFailure {
                path: left.to_string_lossy().into_owned(),
                error: CommandError::from(error).context("Failed to remove the moved sidecar"),
            });
        }
    }
    Ok(Moved {
        revision,
        sidecar_failures: stranded,
    })
}

/// Renames each source to a staging name beside it, returning `(source, staging)` pairs. On a
/// failure the sources staged so far are restored.
fn stage_beside<'a>(
    sources: impl Iterator<Item = &'a Path>,
) -> CommandResult<Vec<(PathBuf, PathBuf)>> {
    let mut staged = Vec::new();
    for source in sources {
        let staging = create_temp_sibling(source, TempExtension::Service, TempRole::Staging)
            .and_then(|staging| match std::fs::rename(source, &staging) {
                Ok(()) => Ok(staging),
                Err(e) => {
                    let _ = std::fs::remove_file(&staging);
                    Err(CommandError::from(e)
                        .context(format!("Failed to stage '{}'", source.to_string_lossy())))
                }
            });
        match staging {
            Ok(staging) => staged.push((source.to_path_buf(), staging)),
            Err(error) => return Err(with_stranded(error, &restore_staged(&staged))),
        }
    }
    Ok(staged)
}

/// Returns staged files to their names, keeping files created there meanwhile. Returns the
/// staging paths of the files left.
fn restore_staged(staged: &[(PathBuf, PathBuf)]) -> Vec<PathBuf> {
    staged
        .iter()
        .rev()
        .filter(|(source, staging)| {
            rename_onto_free_name(staging, source)
                .inspect_err(|error| {
                    tracing::warn!(
                        "{} not restored, left as {}: {error}",
                        source.display(),
                        staging.display()
                    );
                })
                .is_err()
        })
        .map(|(_, staging)| staging.clone())
        .collect()
}

/// The reservation is not committed; the caller decides. The copy is reopened for writing since
/// Windows rejects `FlushFileBuffers` on a read-only handle.
fn copy_onto(
    source: &Path,
    reserved: &mut ReservedPath,
    durability: Durability,
) -> CommandResult<()> {
    let tmp = TempFile::beside(reserved.path(), TempExtension::Service)?;
    std::fs::copy(source, tmp.path())
        .map_err(|e| CommandError::from(e).context("Failed to copy file"))?;
    if matches!(durability, Durability::Synced) {
        std::fs::OpenOptions::new()
            .write(true)
            .open(tmp.path())
            .and_then(|copy| copy.sync_all())
            .map_err(|e| CommandError::from(e).context("Failed to sync the copy"))?;
    }
    reserved.publish(tmp)
}

#[derive(Debug, serde::Serialize)]
pub struct Renamed {
    pub path: String,
    pub revision: Option<FileRevision>,
}

/// `expected` works as in [`move_file`].
#[tauri::command]
pub async fn rename_file(
    path: String,
    new_name: String,
    expected: Option<FileRevision>,
) -> CommandResult<Renamed> {
    crate::read_only::deny_write(&path)?;
    crate::blocking::spawn(move || {
        let source = PathBuf::from(&path);
        let new_path = validate_and_resolve_rename(&source, &new_name)?;
        let (_edit, moves) =
            locked_with_sidecars(&[(source.clone(), new_path.clone())], Transfer::Move)?;
        if let Some(expected) = expected {
            expected.ensure_current(&source, OwnEdits::Accept)?;
        }
        let revisions = rename_together(&moves).map_err(RenameFailure::into_error)?;
        Ok(Renamed {
            path: new_path.to_string_lossy().into_owned(),
            revision: revisions.first().copied().flatten(),
        })
    })
    .await?
}

/// How many `(N)` numbers are tried when looking for a free copy name.
const COPY_NUMBER_ATTEMPTS: u32 = 10_000;

/// Splits off a ` (N)` suffix (default 1), so copies are numbered like Explorer does.
fn split_copy_number(stem: &str) -> (&str, u32) {
    if let Some(head) = stem.strip_suffix(')')
        && let Some((base, digits)) = head.rsplit_once(" (")
        && !base.is_empty()
        && !digits.is_empty()
        && digits.bytes().all(|byte| byte.is_ascii_digit())
        && let Ok(number) = digits.parse::<u32>()
    {
        return (base, number);
    }
    (stem, 1)
}

/// Candidate copy names next to `path`: `name (N).ext` with a number above the one in `path`.
fn numbered_siblings(path: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = path
        .extension()
        .map(|extension| format!(".{}", extension.to_string_lossy()))
        .unwrap_or_default();
    let (base, number) = split_copy_number(&stem);
    let base = base.to_owned();
    (number.saturating_add(1)..)
        .take(COPY_NUMBER_ATTEMPTS as usize)
        .map(move |candidate| path.with_file_name(format!("{base} ({candidate}){extension}")))
}

/// Reserves the first free `name (N).ext` next to `path`.
pub(crate) fn claim_numbered_sibling(path: &Path) -> CommandResult<ReservedPath> {
    ReservedPath::claim_first_free(numbered_siblings(path), || no_free_name(path))
}

fn no_free_name(path: &Path) -> CommandError {
    CommandError::new(
        ErrorCode::NoFreeName,
        format!("No free numbered name next to {}", path.to_string_lossy()),
    )
}

/// Reserves the set's targets in order. A failure on any of them releases those already
/// reserved: their reservations drop together with the vector.
fn claim_targets(moves: Vec<(PathBuf, PathBuf)>) -> CommandResult<Vec<(PathBuf, ReservedPath)>> {
    moves
        .into_iter()
        .map(|(source, target)| Ok((source, ReservedPath::claim(target)?)))
        .collect()
}

/// Reserves the first `name (N).ext` free for both the copy and its sidecar. The set lock is held
/// until copying ends so both come from one version.
fn claim_numbered_copy(source: &Path) -> CommandResult<NumberedCopy> {
    for candidate in numbered_siblings(source) {
        let claimed =
            locked_with_sidecars(&[(source.to_path_buf(), candidate.clone())], Transfer::Copy)
                .and_then(|(edit, moves)| Ok((edit, claim_targets(moves)?)));
        match claimed {
            Ok((edit, claimed)) => return Ok((candidate, claimed, edit)),
            Err(e) if matches!(e.code(), ErrorCode::FileExists | ErrorCode::SidecarShared) => {}
            Err(e) => return Err(e),
        }
    }
    Err(no_free_name(source))
}

/// The copy's name, the reserved targets of its set, and the lock on that set.
type NumberedCopy = (PathBuf, Vec<(PathBuf, ReservedPath)>, FileEditSet);

/// Copies the set all or nothing: reservations commit only after everything is published, and a
/// dropped reservation removes its copy. Returns the version of the image's copy.
fn copy_into(mut claimed: Vec<(PathBuf, ReservedPath)>) -> CommandResult<Option<FileRevision>> {
    for (source, reserved) in &mut claimed {
        copy_onto(source, reserved, Durability::Buffered)?;
    }
    Ok(commit_targets(claimed))
}

/// Returns the version published under the image's name, which goes first in a set.
fn commit_targets(claimed: Vec<(PathBuf, ReservedPath)>) -> Option<FileRevision> {
    let revision = claimed.first().and_then(|(_, reserved)| reserved.holds);
    for (_, reserved) in claimed {
        reserved.commit();
    }
    revision
}

/// Copies a file to `to`. A taken name, of the image or its sidecar, fails with `FileExists`;
/// the user decides how to resolve the conflict, not the command.
#[tauri::command]
pub async fn copy_file(from: String, to: String) -> CommandResult<Copied> {
    crate::read_only::deny_write(&to)?;
    crate::archive::ensure_ready(&from).await?;
    crate::blocking::spawn(move || {
        let target = resolve_output_path(&to)?;
        let (_edit, moves) =
            locked_with_sidecars(&[(PathBuf::from(&from), target.clone())], Transfer::Copy)?;
        Ok(Copied {
            revision: copy_into(claim_targets(moves)?)?,
            path: target.to_string_lossy().into_owned(),
        })
    })
    .await?
}

#[tauri::command]
pub async fn duplicate_file(path: String) -> CommandResult<Copied> {
    crate::read_only::deny_write(&path)?;
    crate::blocking::spawn(move || {
        let (target, claimed, _edit) = claim_numbered_copy(&resolve_output_path(&path)?)?;
        Ok(Copied {
            revision: copy_into(claimed)?,
            path: target.to_string_lossy().into_owned(),
        })
    })
    .await?
}

/// A free `name (N).ext` suggested on a rename conflict. Not reserved; numbers with an unclaimed
/// sidecar are skipped.
#[tauri::command]
pub async fn suggest_free_name(path: String) -> CommandResult<String> {
    crate::blocking::spawn(move || {
        let path = PathBuf::from(&path);
        numbered_siblings(&path)
            .find(|candidate| {
                !candidate.exists()
                    && crate::xmp::unclaimed_sidecar(&candidate.to_string_lossy()).is_none()
            })
            .and_then(|candidate| {
                candidate
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .ok_or_else(|| no_free_name(&path))
    })
    .await?
}

/// One in-progress entry of a rename permutation: the source path, the staging path the file
/// waits under, and the target.
type StagedRename = (PathBuf, PathBuf, PathBuf);

/// Rolls back in two passes, because one entry's target can be another's source, and returns the
/// files left unrestored. A file another program put at a target in `published` is left alone.
fn undo_renames(staged: &[StagedRename], published: &[Option<FileRevision>]) -> Vec<PathBuf> {
    let mut stuck = vec![false; staged.len()];

    for (i, ((_, tmp, target), version)) in staged.iter().zip(published).enumerate().rev() {
        let returned = version
            .map_or(Ok(()), |version| {
                version.ensure_current(target, OwnEdits::Refuse)
            })
            .and_then(|()| rename_onto_free_name(target, tmp));
        if let Err(error) = returned {
            tracing::warn!("{} not rolled back: {error}", target.display());
            stuck[i] = true;
        }
    }

    let mut stranded = Vec::new();
    for (i, (source, tmp, target)) in staged.iter().enumerate().rev() {
        if stuck[i] {
            stranded.push(target.clone());
        } else if let Err(error) = rename_onto_free_name(tmp, source) {
            tracing::warn!(
                "{} not restored, left as {}: {error}",
                source.display(),
                tmp.display()
            );
            stranded.push(tmp.clone());
        }
    }
    stranded
}

/// A plain Windows `rename` would replace a file another program may have created at `to`. Returns
/// the version of the renamed file.
fn rename_onto_free_name(from: &Path, to: &Path) -> CommandResult<Option<FileRevision>> {
    let reserved = ReservedPath::claim(to.to_path_buf())?;
    reserved.placeholder().ensure_held(to)?;
    let revision = FileRevision::across_rename(from, || std::fs::rename(from, reserved.path()))?;
    reserved.commit();
    Ok(revision)
}

/// Adds the paths of files a rollback left under other names to the error.
fn with_stranded(error: CommandError, stranded: &[PathBuf]) -> CommandError {
    if stranded.is_empty() {
        return error;
    }
    let paths: Vec<_> = stranded.iter().map(|path| path.to_string_lossy()).collect();
    error.context(format!(
        "rollback failed, files left as: {}",
        paths.join(", ")
    ))
}

/// A permutation failure and where the files that could not be restored to their original names
/// are left.
struct RenameFailure {
    error: CommandError,
    stranded: Vec<PathBuf>,
    /// The rename cannot cross a volume boundary and the directory is untouched; a move to such
    /// a destination is done by copying.
    across_volumes: bool,
}

impl RenameFailure {
    /// A failure before the first rename: the directory is untouched.
    fn untouched(error: CommandError) -> Self {
        Self {
            error,
            stranded: Vec::new(),
            across_volumes: false,
        }
    }

    fn after_undo(
        error: CommandError,
        staged: &[StagedRename],
        published: &[Option<FileRevision>],
    ) -> Self {
        Self {
            error,
            stranded: undo_renames(staged, published),
            across_volumes: false,
        }
    }

    fn into_error(self) -> CommandError {
        with_stranded(self.error, &self.stranded)
    }
}

/// Canonicalizes existing paths so verbatim or differently cased forms of one file compare equal.
fn existing_path_key(path: &Path) -> String {
    path_compare_key(&canonicalize_normalized(path).unwrap_or_else(|_| path.to_path_buf()))
}

/// Adds `.xmp` sidecars ([`crate::xmp::companions`]) to a set after its images. They travel in the
/// same permutation, so swaps `A → B`, `B → A` cannot clobber them. Refuses to hand a sidecar to
/// another image ([`SetLayout`]). Call under the path lock ([`locked_with_sidecars`]).
fn with_sidecars(
    moves: &[(PathBuf, PathBuf)],
    transfer: Transfer,
) -> CommandResult<Vec<(PathBuf, PathBuf)>> {
    let mut all = moves.to_vec();
    let mut carried_base_sidecars = Vec::new();
    for (source, target) in moves {
        let target_name = target.to_string_lossy();
        for (sidecar, naming) in crate::xmp::companions(&source.to_string_lossy()) {
            let destination = naming.path_for(&target_name);
            let unchanged = sidecar.file_name() == destination.file_name()
                && path_compare_key(&sidecar) == path_compare_key(&destination);
            if unchanged {
                continue;
            }
            if naming == crate::xmp::SidecarNaming::BaseName {
                carried_base_sidecars.push((target.as_path(), destination.clone()));
            }
            all.push((sidecar, destination));
        }
    }
    SetLayout::new(moves, &all, transfer).refuse_misplaced_sidecars(&carried_base_sidecars)?;
    Ok(all)
}

/// What a set leaves under its source names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Transfer {
    /// A rename or move: the sources are gone afterwards.
    Move,
    /// A copy or duplicate: the sources stay.
    Copy,
}

/// Names around the targets once a whole set is in place. Each folder is resolved and listed once.
/// Images share a `<stem>.xmp` when its [`SetLayout::key`] is the same.
struct SetLayout<'a> {
    moves: &'a [(PathBuf, PathBuf)],
    /// Keys of the images and sidecars that a move takes away. A copy takes nothing.
    leaving: HashSet<String>,
    canonical_folders: HashMap<PathBuf, PathBuf>,
}

impl<'a> SetLayout<'a> {
    fn new(
        moves: &'a [(PathBuf, PathBuf)],
        with_sidecars: &[(PathBuf, PathBuf)],
        transfer: Transfer,
    ) -> Self {
        let mut layout = Self {
            moves,
            leaving: HashSet::new(),
            canonical_folders: HashMap::new(),
        };
        if transfer == Transfer::Move {
            layout.leaving = with_sidecars
                .iter()
                .map(|(source, _)| layout.key(source))
                .collect();
        }
        layout
    }

    /// Equal for every spelling of the folder.
    fn key(&mut self, path: &Path) -> String {
        let Some((folder, name)) = path.parent().zip(path.file_name()) else {
            return path_compare_key(path);
        };
        let folder = self
            .canonical_folders
            .entry(folder.to_path_buf())
            .or_insert_with_key(|folder| {
                canonicalize_normalized(folder).unwrap_or_else(|_| folder.clone())
            });
        path_compare_key(&folder.join(name))
    }

    fn base_sidecar_key(&mut self, image: &Path) -> Option<String> {
        let sidecar = crate::xmp::base_sidecar_path(&image.to_string_lossy())?;
        Some(self.key(&sidecar))
    }

    fn stays(&mut self, path: &Path) -> bool {
        let key = self.key(path);
        !self.leaving.contains(&key) && path.is_file()
    }

    /// Fails before the first rename with `FileExists` if a target would take over a sidecar left
    /// in place, and with `SidecarShared` if a carried `<stem>.xmp` would land next to another
    /// image with its stem or would be the full-name sidecar of another image.
    fn refuse_misplaced_sidecars(mut self, carried: &[(&Path, PathBuf)]) -> CommandResult<()> {
        let mut arriving: HashMap<String, Vec<&(PathBuf, PathBuf)>> = HashMap::new();
        let mut left_in_place = Vec::new();
        for image_move in self.moves {
            let (source, target) = image_move;
            // An occupied target is refused by the operation itself, naming the image.
            let occupied = self.stays(target);
            let own = crate::xmp::sidecar_path(&target.to_string_lossy());
            let kept = crate::xmp::sidecar_path(&source.to_string_lossy());
            if !occupied && self.stays(&own) && self.key(&own) != self.key(&kept) {
                return Err(name_taken(&own));
            }
            let Some(base) = crate::xmp::base_sidecar_path(&target.to_string_lossy()) else {
                continue;
            };
            let key = self.key(&base);
            if !occupied && self.stays(&base) {
                left_in_place.push((key.clone(), base));
            }
            arriving.entry(key).or_default().push(image_move);
        }

        let contested = left_in_place
            .iter()
            .map(|(_, sidecar)| sidecar)
            .chain(carried.iter().map(|(_, sidecar)| sidecar));
        let staying = self.staying_images(contested)?;

        for (key, sidecar) in &left_in_place {
            let mut newcomers = arriving.get(key).into_iter().flatten();
            let keeps_an_image = staying.contains_key(key)
                || newcomers.any(|(source, _)| self.base_sidecar_key(source).as_ref() == Some(key));
            if !keeps_an_image {
                return Err(name_taken(sidecar));
            }
        }
        for (image, sidecar) in carried {
            let key = self.key(sidecar);
            let own = self.key(image);
            let newcomers = arriving
                .get(&key)
                .into_iter()
                .flatten()
                .map(|(_, target)| target)
                .filter(|target| crate::xmp::image_stem(target).is_some());
            let neighbor = staying
                .get(&key)
                .into_iter()
                .flatten()
                .chain(newcomers)
                .find(|path| self.key(path) != own);
            if let Some(neighbor) = neighbor {
                return Err(sidecar_shared(neighbor, sidecar));
            }
            if let Some(owner) = self.full_name_owner(sidecar) {
                return Err(sidecar_shared(&owner, sidecar));
            }
        }
        Ok(())
    }

    /// The image next to `sidecar` once the set is in place that reads it as `<file name>.xmp`:
    /// `a.tif` for the `a.tif.xmp` carried with `a.tif.png`.
    fn full_name_owner(&mut self, sidecar: &Path) -> Option<PathBuf> {
        let image = sidecar.with_extension("");
        crate::xmp::image_stem(&image)?;
        let key = self.key(&image);
        let moves = self.moves;
        let is_there =
            self.stays(&image) || moves.iter().any(|(_, target)| self.key(target) == key);
        is_there.then_some(image)
    }

    /// Images the set leaves next to the `<stem>.xmp` of `sidecars`, by the sidecar's key.
    fn staying_images<'s>(
        &mut self,
        sidecars: impl Iterator<Item = &'s PathBuf>,
    ) -> CommandResult<HashMap<String, Vec<PathBuf>>> {
        let mut stems_by_folder: HashMap<&Path, HashSet<String>> = HashMap::new();
        for sidecar in sidecars {
            if let Some((folder, stem)) = sidecar.parent().zip(sidecar.file_stem()) {
                stems_by_folder
                    .entry(folder)
                    .or_default()
                    .insert(stem.to_string_lossy().to_lowercase());
            }
        }

        let mut images: HashMap<String, Vec<PathBuf>> = HashMap::new();
        for (folder, stems) in stems_by_folder {
            let entries = std::fs::read_dir(folder).context("Failed to list the target folder")?;
            for entry in entries.flatten() {
                let is_wanted = crate::xmp::image_stem(Path::new(&entry.file_name()))
                    .is_some_and(|stem| stems.contains(&stem));
                let path = entry.path();
                if is_wanted
                    && self.stays(&path)
                    && let Some(key) = self.base_sidecar_key(&path)
                {
                    images.entry(key).or_default().push(path);
                }
            }
        }
        Ok(images)
    }
}

/// [`with_sidecars`] under a lock held while the [`FileEditSet`] lives. The lock covers every
/// possible sidecar name, including absent ones, so the plan sees concurrently published sidecars.
fn locked_with_sidecars(
    moves: &[(PathBuf, PathBuf)],
    transfer: Transfer,
) -> CommandResult<(FileEditSet, Vec<(PathBuf, PathBuf)>)> {
    let names = moves
        .iter()
        .flat_map(|(source, target)| [source, target])
        .flat_map(|path| with_sidecar_names(path));
    let edit = match transfer {
        Transfer::Move => FileEditSet::begin_renames(names),
        Transfer::Copy => FileEditSet::begin(names),
    };
    let planned = with_sidecars(moves, transfer)?;
    Ok((edit, planned))
}

/// The path and the names its sidecar may have.
pub(crate) fn with_sidecar_names(path: &Path) -> impl Iterator<Item = PathBuf> {
    let name = path.to_string_lossy();
    [
        Some(path.to_path_buf()),
        Some(crate::xmp::sidecar_path(&name)),
        crate::xmp::base_sidecar_path(&name),
    ]
    .into_iter()
    .flatten()
}

/// All or nothing. Files move to staging names first, since one target can be another's source. The
/// up-front check is an optimization, [`ReservedPath`] guarantees the target. Returns the versions
/// in the order of `moves`.
fn rename_together(
    moves: &[(PathBuf, PathBuf)],
) -> Result<Vec<Option<FileRevision>>, RenameFailure> {
    let sources: HashSet<String> = moves
        .iter()
        .map(|(source, _)| existing_path_key(source))
        .collect();

    let mut seen_targets = HashSet::new();
    for (_, target) in moves {
        let occupied_by_stranger = target.exists() && !sources.contains(&existing_path_key(target));
        if !seen_targets.insert(path_compare_key(target)) || occupied_by_stranger {
            return Err(RenameFailure::untouched(name_taken(target)));
        }
    }

    let _own = crate::own_writes::begin(
        moves
            .iter()
            .flat_map(|(source, target)| [source.as_path(), target.as_path()]),
    );
    let mut staged: Vec<StagedRename> = Vec::with_capacity(moves.len());
    for (source, target) in moves {
        let tmp = match create_temp_sibling(target, TempExtension::Service, TempRole::Staging) {
            Ok(tmp) => tmp,
            Err(e) => {
                return Err(RenameFailure::after_undo(
                    e.context("Failed to prepare rename"),
                    &staged,
                    &[],
                ));
            }
        };
        if let Err(e) = std::fs::rename(source, &tmp) {
            let _ = std::fs::remove_file(&tmp);
            if staged.is_empty() && is_cross_device(&e) {
                return Err(RenameFailure {
                    error: e.into(),
                    stranded: Vec::new(),
                    across_volumes: true,
                });
            }
            return Err(RenameFailure::after_undo(
                CommandError::from(e)
                    .context(format!("Failed to stage '{}'", source.to_string_lossy())),
                &staged,
                &[],
            ));
        }
        staged.push((source.clone(), tmp, target.clone()));
    }

    let mut published = Vec::with_capacity(staged.len());
    for (source, tmp, target) in &staged {
        match rename_onto_free_name(tmp, target) {
            Ok(revision) => published.push(revision),
            Err(e) => {
                return Err(RenameFailure::after_undo(
                    e.context(format!("Failed to rename '{}'", source.to_string_lossy())),
                    &staged,
                    &published,
                ));
            }
        }
    }
    Ok(published)
}

#[derive(serde::Deserialize)]
pub struct BatchRenameEntry {
    pub path: String,
    pub new_name: String,
    /// Refuses the whole batch unless the file is this version or one made from it by this app.
    #[serde(default)]
    pub expected: Option<FileRevision>,
}

#[derive(serde::Serialize)]
pub struct BatchRenameResult {
    pub old_path: String,
    pub new_path: String,
    pub success: bool,
    pub error: Option<String>,
    /// Version of the renamed file for undo, `None` when it failed or could not be read.
    pub revision: Option<FileRevision>,
}

#[tauri::command]
pub async fn batch_rename(entries: Vec<BatchRenameEntry>) -> CommandResult<Vec<BatchRenameResult>> {
    for entry in &entries {
        crate::read_only::deny_write(&entry.path)?;
    }

    crate::blocking::spawn(move || {
        let fail_all = |error: CommandError| -> Vec<BatchRenameResult> {
            let detail = error.to_string();
            entries
                .iter()
                .map(|e| BatchRenameResult {
                    old_path: e.path.clone(),
                    new_path: String::new(),
                    success: false,
                    error: Some(detail.clone()),
                    revision: None,
                })
                .collect()
        };

        let mut resolved: Vec<(PathBuf, PathBuf)> = Vec::with_capacity(entries.len());
        for entry in &entries {
            match validate_and_resolve_rename(Path::new(&entry.path), &entry.new_name) {
                Ok(target) => resolved.push((PathBuf::from(&entry.path), target)),
                Err(e) => {
                    return fail_all(e.context(format!("Invalid rename for '{}'", entry.path)));
                }
            }
        }

        let (_edit, moves) = match locked_with_sidecars(&resolved, Transfer::Move) {
            Ok(locked) => locked,
            Err(e) => return fail_all(e),
        };
        let current = entries
            .iter()
            .zip(&resolved)
            .filter_map(|(entry, (source, _))| Some((entry.expected?, source)))
            .try_for_each(|(expected, source)| expected.ensure_current(source, OwnEdits::Accept));
        if let Err(e) = current {
            return fail_all(e);
        }
        let revisions = match rename_together(&moves) {
            Ok(revisions) => revisions,
            Err(failure) => return fail_all(failure.into_error()),
        };

        entries
            .iter()
            .zip(resolved)
            .zip(revisions)
            .map(|((entry, (_, target)), revision)| BatchRenameResult {
                old_path: entry.path.clone(),
                revision,
                new_path: target.to_string_lossy().into_owned(),
                success: true,
                error: None,
            })
            .collect()
    })
    .await
    .context("Task failed")
}

/// Async so `is_dir` on a network or sleeping drive does not freeze the window.
#[tauri::command]
pub async fn is_directory(path: String) -> bool {
    crate::blocking::spawn(move || Path::new(&path).is_dir())
        .await
        .unwrap_or(false)
}

/// Unix seconds, negative before 1970.
#[derive(serde::Serialize)]
pub struct FileDates {
    pub created: Option<i64>,
    pub modified: Option<i64>,
}

#[tauri::command]
pub async fn get_file_dates(path: String) -> CommandResult<FileDates> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || {
        let metadata = std::fs::metadata(&path).context("Failed to get file metadata")?;
        Ok(FileDates {
            created: crate::utils::signed_unix_secs(metadata.created()),
            modified: crate::utils::signed_unix_secs(metadata.modified()),
        })
    })
    .await
    .context("Task failed")?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn set_file_dates(
    path: String,
    created: Option<i64>,
    modified: Option<i64>,
) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    crate::blocking::spawn(move || set_file_times_sync(&FileEdit::begin(&path), created, modified))
        .await??;

    Ok(())
}

/// Takes the held edit: a metadata publish restores the times it read before, so a change
/// outside the queue would be undone. Also keeps creation time across the EXIF writer's copy.
#[cfg(target_os = "windows")]
pub(crate) fn set_file_times_sync(
    edit: &FileEdit,
    created: Option<i64>,
    modified: Option<i64>,
) -> CommandResult<()> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Storage::FileSystem::SetFileTime;

    let to_file_time = |unix_secs: Option<i64>| {
        unix_secs
            .map(|secs| {
                crate::filetime::from_unix_secs(secs).ok_or_else(|| {
                    CommandError::new(
                        ErrorCode::Internal,
                        format!("File time {secs} is outside the range Windows can store"),
                    )
                })
            })
            .transpose()
    };
    let created_ft = to_file_time(created)?;
    let modified_ft = to_file_time(modified)?;

    let path = Path::new(edit.path());
    let _own = crate::own_writes::begin([path]);
    edit.publishing();
    // FILE_FLAG_BACKUP_SEMANTICS is required to open a handle on a directory.
    let file = OpenOptions::new()
        .write(true)
        .custom_flags(0x02000000)
        .open(path)
        .context("Failed to open file")?;
    let before = FileRevision::of_file(&file).ok();

    let handle = windows::Win32::Foundation::HANDLE(file.as_raw_handle() as _);

    // SAFETY: the handle belongs to `File`, which lives to the end of the function; the `FILETIME`
    // pointers point at local values and are needed only for the duration of the call.
    unsafe {
        SetFileTime(
            handle,
            created_ft.as_ref().map(|f| f as *const _),
            None,
            modified_ft.as_ref().map(|f| f as *const _),
        )
        .context("Failed to set file time")?;
    }
    edit.changed_in_place(before, &file);

    Ok(())
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn set_file_dates(
    path: String,
    _created: Option<i64>,
    modified: Option<i64>,
) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    use std::fs::FileTimes;
    use std::time::{Duration, UNIX_EPOCH};

    crate::blocking::spawn(move || {
        let Some(mtime) = modified else {
            return Ok(());
        };
        let offset = Duration::from_secs(mtime.unsigned_abs());
        let instant = if mtime >= 0 {
            UNIX_EPOCH.checked_add(offset)
        } else {
            UNIX_EPOCH.checked_sub(offset)
        }
        .ok_or_else(|| {
            CommandError::new(
                ErrorCode::Internal,
                format!("File time {mtime} is out of range"),
            )
        })?;

        let edit = FileEdit::begin(&path);
        let _own = crate::own_writes::begin([&path]);
        edit.publishing();
        let file = File::open(&path).context("Failed to open file")?;
        let before = FileRevision::of_file(&file).ok();
        let times = FileTimes::new().set_modified(instant);
        file.set_times(times).context("Failed to set file times")?;
        edit.changed_in_place(before, &file);

        Ok::<_, CommandError>(())
    })
    .await??;

    Ok(())
}

const CLIP_ROOT: &str = "rinva-clip";
/// How many copies survive pruning: a recipient can hold a file reference indefinitely, for
/// example an attachment in an unsent message.
const CLIP_KEEP: usize = 16;
const CLIP_TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

static CLIP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Deletes copies beyond the count or age limit. The file system refuses to delete a directory
/// the recipient is reading right now; such a copy goes at the next pruning.
fn prune_clipboard_copies(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };

    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            if !meta.is_dir() {
                return None;
            }
            Some((meta.modified().ok()?, entry.path()))
        })
        .collect();

    dirs.sort_unstable_by_key(|(modified, _)| *modified);

    let now = std::time::SystemTime::now();
    let excess = dirs.len().saturating_sub(CLIP_KEEP);

    for (index, (modified, dir)) in dirs.iter().enumerate() {
        let expired = now
            .duration_since(*modified)
            .is_ok_and(|age| age >= CLIP_TTL);
        if index < excess || expired {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// What the clipboard copy changes about the file.
#[derive(Clone, Copy)]
struct ClipCopyOptions<'a> {
    /// Names the copy `image.<ext>`.
    anonymize: bool,
    webp: Option<WebpCopyOptions<'a>>,
}

#[derive(Clone, Copy)]
struct WebpCopyOptions<'a> {
    /// 100 means lossless.
    quality: u8,
    /// Lowercase extensions to convert.
    formats: &'a [String],
    /// Keeps the original when WebP comes out no smaller.
    only_smaller: bool,
}

/// Copy fields of [`crate::models::settings::BehaviorSettings`] as they are on screen. The
/// settings file lags behind them until the autosave.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardCopySettings {
    anonymize_copy_name: bool,
    copy_format: CopyFormat,
    copy_webp_quality: u8,
    copy_webp_formats: Vec<String>,
    copy_webp_only_smaller: bool,
}

impl ClipboardCopySettings {
    fn options_for(&self, path: &str) -> ClipCopyOptions<'_> {
        let webp = (self.copy_format == CopyFormat::Webp)
            .then_some(WebpCopyOptions {
                quality: self.copy_webp_quality,
                formats: &self.copy_webp_formats,
                only_smaller: self.copy_webp_only_smaller,
            })
            .filter(|webp| webp.formats.contains(&crate::utils::ext_of(path)));
        ClipCopyOptions {
            anonymize: self.anonymize_copy_name,
            webp,
        }
    }
}

fn clip_root() -> PathBuf {
    std::env::temp_dir().join(CLIP_ROOT)
}

/// The files the clipboard points at: the originals, or temp copies when `settings` rename or
/// re-encode them. `decoded` holds the pixels of a single file to spare a second decode.
fn clipboard_files(
    root: &Path,
    paths: Vec<String>,
    decoded: Option<&DynamicImage>,
    settings: &ClipboardCopySettings,
) -> CommandResult<Vec<PathBuf>> {
    let mut copies: Option<ClipCopies> = None;
    paths
        .into_iter()
        .map(|path| {
            let options = settings.options_for(&path);
            if !options.anonymize && options.webp.is_none() {
                return Ok(PathBuf::from(path));
            }
            let copies = match &mut copies {
                Some(copies) => copies,
                None => {
                    prune_clipboard_copies(root);
                    copies.insert(ClipCopies::create(root)?)
                }
            };
            copies.add(Path::new(&path), decoded, options)
        })
        .collect()
}

/// Copies made for one clipboard write, pruned together. The directory is new each time, since
/// recipients read lazily, possibly after the next copy.
struct ClipCopies {
    dir: PathBuf,
    /// Lowercase names already given out.
    names: HashSet<String>,
}

impl ClipCopies {
    /// The directory name is unique across instances (pid) and within a millisecond (counter).
    fn create(root: &Path) -> CommandResult<Self> {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = CLIP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = root.join(format!("{:x}-{:x}-{:x}", std::process::id(), stamp, seq));
        std::fs::create_dir_all(&dir).context("Failed to create clip dir")?;
        Ok(Self {
            dir,
            names: HashSet::new(),
        })
    }

    fn add(
        &mut self,
        src: &Path,
        decoded: Option<&DynamicImage>,
        options: ClipCopyOptions<'_>,
    ) -> CommandResult<PathBuf> {
        let stem = match src.file_stem().and_then(|stem| stem.to_str()) {
            Some(stem) if !options.anonymize => stem,
            _ => "image",
        };

        if let Some(webp_options) = options.webp
            && let Some(webp) = clip_webp(src, decoded, webp_options)
        {
            let dst = self.free_path(&format!("{stem}.webp"))?;
            std::fs::write(&dst, webp).context("Failed to write WebP for clipboard")?;
            return Ok(dst);
        }

        let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("png");
        let dst = self.free_path(&format!("{stem}.{ext}"))?;
        std::fs::copy(src, &dst).context("Failed to copy for clipboard")?;
        Ok(dst)
    }

    fn free_path(&mut self, name: &str) -> CommandResult<PathBuf> {
        let wanted = self.dir.join(name);
        std::iter::once(wanted.clone())
            .chain(numbered_siblings(&wanted))
            .find(|path| {
                path.file_name()
                    .is_some_and(|name| self.names.insert(name.to_string_lossy().to_lowercase()))
            })
            .ok_or_else(|| no_free_name(&wanted))
    }
}

/// `None` leaves the file as is: its format is not chosen, it has several frames or pages,
/// exceeds the WebP side limit, fails to decode or encode, or would not shrink when that is
/// required.
fn clip_webp(
    src: &Path,
    decoded: Option<&DynamicImage>,
    options: WebpCopyOptions<'_>,
) -> Option<Vec<u8>> {
    let path = src.to_str()?;
    let ext = crate::utils::ext_of(path);
    if ext == "webp"
        || !options.formats.contains(&ext)
        || crate::frames::frame_info(path).map_or(true, |info| info.frame_count > 1)
    {
        return None;
    }

    let owned;
    let image = match decoded {
        Some(image) => image,
        None => match crate::commands::image::decode_oriented(path) {
            Ok(image) => {
                owned = image;
                &owned
            }
            Err(error) => {
                tracing::warn!("clipboard WebP: cannot decode {path}: {error}");
                return None;
            }
        },
    };
    let max_side = crate::pixel_source::WEBP_MAX_SIDE;
    if image.width() > max_side || image.height() > max_side {
        return None;
    }

    let encoded = if options.quality >= 100 {
        crate::pixel_source::encode_lossless_webp(image, webpx::Unstoppable)
    } else {
        crate::pixel_source::encode_lossy_webp(image, options.quality, webpx::Unstoppable)
    };
    let profile =
        crate::commands::image::embedded_profile(path).and_then(crate::icc::of_rgb_raster);
    let webp = encoded
        .and_then(|webp| match profile {
            Some(profile) => webpx::embed_icc(&webp, &profile).context("Failed to embed profile"),
            None => Ok(webp),
        })
        .inspect_err(|error| tracing::warn!("clipboard WebP: cannot encode {path}: {error}"))
        .ok()?;

    let original_size = std::fs::metadata(src).map_or(u64::MAX, |meta| meta.len());
    let shrinks = (webp.len() as u64) < original_size;
    (shrinks || !options.only_smaller).then_some(webp)
}

#[cfg(target_os = "windows")]
/// Clipboard raster side limit: 16384×16384 at 32 bits is a gigabyte in the receiver's memory.
const MAX_CLIPBOARD_DIMENSION: u32 = 8192;

#[cfg(target_os = "windows")]
/// The first 40 bytes of BITMAPINFOHEADER and BITMAPV5HEADER are identical. A positive height
/// means rows run bottom-up: row zero in the buffer is the bottom row on screen.
fn write_bitmap_info(
    out: &mut Vec<u8>,
    header_size: u32,
    (width, height): (u32, u32),
    bit_count: u16,
    compression: u32,
    image_size: usize,
) {
    out.extend_from_slice(&header_size.to_le_bytes());
    out.extend_from_slice(&(width as i32).to_le_bytes());
    out.extend_from_slice(&(height as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    out.extend_from_slice(&bit_count.to_le_bytes());
    out.extend_from_slice(&compression.to_le_bytes());
    out.extend_from_slice(&(image_size as u32).to_le_bytes()); // biSizeImage
    out.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    out.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant
}

#[cfg(target_os = "windows")]
/// Rows of an RGBA frame in DIB order, bottom-up.
fn rows_bottom_up(img: &image::RgbaImage) -> impl Iterator<Item = &[u8]> {
    // `chunks_exact(0)` panics, and an empty frame has no rows at any step.
    let row_len = (img.width() as usize * 4).max(1);
    img.as_raw().chunks_exact(row_len).rev()
}

#[cfg(target_os = "windows")]
/// CF_DIB: BGR without alpha, flattened onto white, since receivers may read a 32-bit CF_DIB as
/// black where transparent. Rows are padded to 4 bytes.
fn cf_dib(img: &image::RgbaImage) -> Vec<u8> {
    let (width, height) = img.dimensions();
    let row_bytes = width as usize * 3;
    let stride = row_bytes.div_ceil(4) * 4;
    let image_size = stride * height as usize;

    let mut out = Vec::with_capacity(40 + image_size);
    write_bitmap_info(&mut out, 40, (width, height), 24, 0, image_size); // BI_RGB
    for row in rows_bottom_up(img) {
        for &pixel in row.as_chunks::<4>().0 {
            let [red, green, blue] = crate::utils::composite_over(pixel, [255, 255, 255]);
            out.extend_from_slice(&[blue, green, red]);
        }
        out.resize(out.len() + stride - row_bytes, 0);
    }
    out
}

#[cfg(target_os = "windows")]
/// CF_DIBV5: BITMAPV5HEADER + BGRA pixels. The only clipboard raster format that defines alpha
/// explicitly (`bV5AlphaMask`), so pasting into an editor keeps transparency.
fn cf_dibv5(img: &image::RgbaImage) -> Vec<u8> {
    let (width, height) = img.dimensions();
    let image_size = img.as_raw().len();

    let mut out = Vec::with_capacity(124 + image_size);
    write_bitmap_info(&mut out, 124, (width, height), 32, 3, image_size); // BI_BITFIELDS
    // The masks describe BGRA byte order in memory: the lowest byte is blue.
    out.extend_from_slice(&0x00FF_0000u32.to_le_bytes()); // bV5RedMask
    out.extend_from_slice(&0x0000_FF00u32.to_le_bytes()); // bV5GreenMask
    out.extend_from_slice(&0x0000_00FFu32.to_le_bytes()); // bV5BlueMask
    out.extend_from_slice(&0xFF00_0000u32.to_le_bytes()); // bV5AlphaMask
    out.extend_from_slice(&0x7352_4742u32.to_le_bytes()); // bV5CSType = LCS_sRGB
    out.extend_from_slice(&[0u8; 36]); // bV5Endpoints, ignored for sRGB
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5GammaRed
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5GammaGreen
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5GammaBlue
    out.extend_from_slice(&4u32.to_le_bytes()); // bV5Intent = LCS_GM_IMAGES
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5ProfileData
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5ProfileSize
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5Reserved
    for row in rows_bottom_up(img) {
        for &[red, green, blue, alpha] in row.as_chunks::<4>().0 {
            out.extend_from_slice(&[blue, green, red, alpha]);
        }
    }
    out
}

#[cfg(target_os = "windows")]
/// CF_HDROP: a DROPFILES structure with a UTF-16 list of null-terminated paths and one more null
/// at the end. `fWide = 1` is required, or the receiver reads the paths as ANSI.
fn cf_hdrop<P: AsRef<std::ffi::OsStr>>(paths: &[P]) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;

    const DROPFILES_SIZE: u32 = 20;
    let list_wide: Vec<u16> = paths
        .iter()
        .flat_map(|path| path.as_ref().encode_wide().chain([0]))
        .chain([0])
        .collect();

    let mut out = Vec::with_capacity(DROPFILES_SIZE as usize + list_wide.len() * 2);
    out.extend_from_slice(&DROPFILES_SIZE.to_le_bytes()); // pFiles
    out.extend_from_slice(&0i32.to_le_bytes()); // pt.x
    out.extend_from_slice(&0i32.to_le_bytes()); // pt.y
    out.extend_from_slice(&0u32.to_le_bytes()); // fNC
    out.extend_from_slice(&1u32.to_le_bytes()); // fWide
    for word in list_wide {
        out.extend_from_slice(&word.to_le_bytes());
    }
    out
}

#[cfg(target_os = "windows")]
fn ensure_fits_clipboard(width: u32, height: u32) -> CommandResult<()> {
    if width.max(height) <= MAX_CLIPBOARD_DIMENSION {
        return Ok(());
    }
    Err(crate::utils::image_too_large(
        width,
        height,
        format!("Image {width}x{height} exceeds the clipboard limit of {MAX_CLIPBOARD_DIMENSION}"),
    ))
}

/// Refuses by the header when it tells the size.
#[cfg(target_os = "windows")]
fn decode_for_clipboard(path: &str) -> CommandResult<DynamicImage> {
    if let Some((width, height)) = crate::commands::image::decoded_dimensions(path, 0) {
        ensure_fits_clipboard(width, height)?;
    }
    let image = crate::commands::image::decode_oriented(path)?;
    ensure_fits_clipboard(image.width(), image.height())?;
    Ok(image)
}

/// The raster in every clipboard representation. PNG carries the profile, the DIB formats are
/// read as sRGB and get converted pixels.
#[cfg(target_os = "windows")]
struct ClipboardRaster {
    png: Vec<u8>,
    dibv5: Vec<u8>,
    dib: Vec<u8>,
}

#[cfg(target_os = "windows")]
impl ClipboardRaster {
    fn new(rgba: &image::RgbaImage, profile: Option<Vec<u8>>) -> CommandResult<Self> {
        use image::ImageEncoder;

        let converted = profile.as_ref().and_then(|profile| {
            let converted = crate::icc::to_srgb(rgba, profile);
            if converted.is_none() {
                tracing::warn!("clipboard DIB: the color profile cannot be applied");
            }
            converted
        });
        let srgb = converted.as_ref().unwrap_or(rgba);

        let mut png = Vec::new();
        let mut encoder = image::codecs::png::PngEncoder::new(&mut png);
        if let Some(profile) = profile {
            let _ = encoder.set_icc_profile(profile);
        }
        encoder
            .write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| CommandError::from(e).context("Failed to encode clipboard PNG"))?;
        Ok(Self {
            png,
            dibv5: cf_dibv5(srgb),
            dib: cf_dib(srgb),
        })
    }
}

/// Puts the raster on the clipboard in three representations at once and, for a known file, a
/// reference to it. Returns the clipboard sequence number. The caller has checked the size with
/// [`ensure_fits_clipboard`]. `profile` is the RGB profile of the pixels, sRGB without it.
#[cfg(target_os = "windows")]
fn write_image_to_clipboard(
    rgba: &image::RgbaImage,
    profile: Option<Vec<u8>>,
    file: Option<&str>,
) -> CommandResult<Option<u32>> {
    use clipboard_win::{Clipboard, formats, raw};

    let ClipboardRaster { png, dibv5, dib } = ClipboardRaster::new(rgba, profile)?;

    let _clip = Clipboard::new_attempts(10).context("Failed to open clipboard")?;
    // `raw::set` clears the clipboard on every call and would erase earlier formats.
    raw::empty().context("Failed to empty clipboard")?;

    if let Some(png_format) = raw::register_format("PNG") {
        raw::set_without_clear(png_format.get(), &png)
            .context("Failed to write PNG to clipboard")?;
    }
    raw::set_without_clear(formats::CF_DIBV5, &dibv5)
        .context("Failed to write CF_DIBV5 to clipboard")?;
    raw::set_without_clear(formats::CF_DIB, &dib).context("Failed to write CF_DIB to clipboard")?;
    if let Some(file) = file {
        raw::set_without_clear(formats::CF_HDROP, &cf_hdrop(&[file]))
            .context("Failed to write CF_HDROP to clipboard")?;
    }
    // Read while the clipboard is still open, so no other writer can slip in between.
    Ok(crate::clipboard::sequence())
}

/// Raster as `PNG`, `CF_DIBV5` (alpha) and `CF_DIB` (Paint, Word), then `CF_HDROP` last so
/// messengers send the file itself. The name is anonymized as in [`copy_files_to_clipboard`].
#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn copy_image_to_clipboard(
    path: String,
    settings: ClipboardCopySettings,
) -> CommandResult<()> {
    crate::archive::ensure_ready(&path).await?;

    crate::blocking::spawn(move || -> CommandResult<()> {
        let img = decode_for_clipboard(&path)?;
        let profile =
            crate::commands::image::embedded_profile(&path).and_then(crate::icc::of_rgb_raster);
        let files = clipboard_files(&clip_root(), vec![path], Some(&img), &settings)?;
        let file = files.first().map(|file| file.to_string_lossy());
        write_image_to_clipboard(&img.into_rgba8(), profile, file.as_deref()).map(drop)
    })
    .await?
}

/// Puts a ready raster on the clipboard: the designer's cut-out of the selection. Returns the
/// clipboard sequence number of the written contents ([`crate::clipboard::sequence`]).
#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn copy_png_to_clipboard(request: tauri::ipc::Request<'_>) -> CommandResult<Option<u32>> {
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err("copy_png_to_clipboard expects raw PNG bytes".into());
    };
    let png = body.clone();

    crate::blocking::spawn(move || -> CommandResult<Option<u32>> {
        let img = crate::utils::decode_bytes(&png).context("Failed to decode clipboard image")?;
        ensure_fits_clipboard(img.width(), img.height())?;
        write_image_to_clipboard(&img.into_rgba8(), None, None)
    })
    .await?
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn copy_png_to_clipboard(request: tauri::ipc::Request<'_>) -> CommandResult<Option<u32>> {
    let _ = request;
    Err(CommandError::new(
        ErrorCode::ClipboardUnsupported,
        "Raster clipboard is implemented on Windows only",
    ))
}

/// Returns the clipboard image as PNG, for pasting in the designer.
#[tauri::command]
pub async fn read_clipboard_image() -> CommandResult<tauri::ipc::Response> {
    let png = crate::blocking::spawn(crate::clipboard::read_png).await??;
    Ok(tauri::ipc::Response::new(png))
}

/// Saves the clipboard image as a snapshot file and returns it as a directory entry, which the
/// viewer then opens like any file.
#[tauri::command]
pub async fn open_clipboard_image() -> CommandResult<crate::models::ImageEntry> {
    crate::blocking::spawn(|| crate::clipboard::save(&crate::clipboard::read_png()?)).await?
}

/// Whether the clipboard holds an image. Later changes are reported by the
/// [`crate::clipboard::CHANGED_EVENT`] event.
#[tauri::command]
#[must_use]
pub fn clipboard_has_image() -> bool {
    crate::clipboard::has_image()
}

/// The current clipboard sequence number ([`crate::clipboard::sequence`]).
#[tauri::command]
#[must_use]
pub fn clipboard_sequence() -> Option<u32> {
    crate::clipboard::sequence()
}

/// The raster clipboard is implemented on Windows only, the one platform the app is built and
/// tested for.
#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn copy_image_to_clipboard(
    path: String,
    settings: ClipboardCopySettings,
) -> CommandResult<()> {
    let _ = (path, settings);
    Err(CommandError::new(
        ErrorCode::ClipboardUnsupported,
        "Raster clipboard is implemented on Windows only",
    ))
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn copy_files_to_clipboard(
    paths: Vec<String>,
    settings: ClipboardCopySettings,
) -> CommandResult<()> {
    crate::blocking::spawn(move || -> CommandResult<()> {
        use clipboard_win::{Clipboard, Setter, formats};

        if paths.is_empty() {
            return Err("No files to copy".into());
        }
        // Unpacking later archive pages must not evict the earlier ones.
        let _pages = paths
            .iter()
            .map(|path| crate::archive::hold_blocking(path))
            .collect::<CommandResult<Vec<_>>>()?;
        let files = clipboard_files(&clip_root(), paths, None, &settings)?;

        let _clip = Clipboard::new_attempts(10).context("Failed to open clipboard")?;
        formats::RawData(formats::CF_HDROP)
            .write_clipboard(&cf_hdrop(&files))
            .context("Failed to write to clipboard")?;
        Ok(())
    })
    .await
    .context("Task join error")?
}

/// The files a cut hands to Explorer, which moves only what is listed: each image, then its
/// sidecars when `with_sidecars` is set. Cache copies are refused ([`crate::read_only`]).
pub fn files_to_cut(paths: &[String], with_sidecars: bool) -> CommandResult<Vec<PathBuf>> {
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        crate::read_only::deny_write(path)?;
        files.push(PathBuf::from(path));
        if with_sidecars {
            files.extend(
                crate::xmp::companions(path)
                    .into_iter()
                    .map(|(sidecar, _)| sidecar),
            );
        }
    }
    Ok(files)
}

/// Puts the files on the clipboard as cut: Explorer moves them on paste. The originals are listed
/// regardless of the copy settings, which would substitute a temporary copy.
#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn cut_files_to_clipboard(paths: Vec<String>, with_sidecars: bool) -> CommandResult<()> {
    crate::blocking::spawn(move || -> CommandResult<()> {
        use clipboard_win::{Clipboard, formats, raw};

        /// `DROPEFFECT_MOVE` under `CFSTR_PREFERREDDROPEFFECT`: what makes a paste a move.
        const DROPEFFECT_MOVE: u32 = 2;

        let files = files_to_cut(&paths, with_sidecars)?;
        if files.is_empty() {
            return Err("No files to cut".into());
        }
        let drop_effect = raw::register_format("Preferred DropEffect")
            .ok_or("Failed to register the Preferred DropEffect clipboard format")?;

        let _clip = Clipboard::new_attempts(10).context("Failed to open clipboard")?;
        // `raw::set` clears the clipboard on every call and would erase the file list.
        raw::empty().context("Failed to empty clipboard")?;
        raw::set_without_clear(formats::CF_HDROP, &cf_hdrop(&files))
            .context("Failed to write CF_HDROP to clipboard")?;
        raw::set_without_clear(drop_effect.get(), &DROPEFFECT_MOVE.to_le_bytes())
            .context("Failed to write the drop effect to clipboard")?;
        Ok(())
    })
    .await?
}

/// Cutting relies on Explorer's move-on-paste convention, which exists on Windows only.
#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn cut_files_to_clipboard(paths: Vec<String>, with_sidecars: bool) -> CommandResult<()> {
    let _ = (paths, with_sidecars);
    Err(CommandError::new(
        ErrorCode::ClipboardUnsupported,
        "Cutting files to the clipboard is implemented on Windows only",
    ))
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn copy_files_to_clipboard(
    paths: Vec<String>,
    settings: ClipboardCopySettings,
) -> CommandResult<()> {
    crate::blocking::spawn(move || copy_files_to_clipboard_sync(paths, &settings))
        .await
        .context("Task join error")?
}

#[cfg(not(target_os = "windows"))]
fn copy_files_to_clipboard_sync(
    paths: Vec<String>,
    settings: &ClipboardCopySettings,
) -> CommandResult<()> {
    let files = clipboard_files(&clip_root(), paths, None, settings)?;

    #[cfg(target_os = "macos")]
    {
        let [file] = files.as_slice() else {
            return Err(CommandError::new(
                ErrorCode::ClipboardUnsupported,
                "Only one file at a time can be copied on macOS",
            ));
        };
        let path = file.to_string_lossy();
        let script = format!(
            "set the clipboard to POSIX file \"{}\"",
            path.replace('\\', "\\\\").replace('"', "\\\"")
        );
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .context("Failed to run osascript")?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy_owned(output.stderr).into());
        }
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        use std::io::Write;

        let uri = files.iter().fold("copy".to_string(), |list, file| {
            format!("{list}\nfile://{}", file.to_string_lossy())
        });
        let mut child = std::process::Command::new("xclip")
            .args([
                "-selection",
                "clipboard",
                "-t",
                "x-special/gnome-copied-files",
            ])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .context("Failed to run xclip")?;

        child
            .stdin
            .take()
            .ok_or_else(|| "Failed to access stdin of xclip process".to_string())?
            .write_all(uri.as_bytes())
            .context("Failed to write to xclip")?;

        let status = child.wait().context("xclip failed")?;
        if !status.success() {
            return Err("xclip exited with error".into());
        }
        return Ok(());
    }

    #[allow(unreachable_code)]
    Err(CommandError::new(
        ErrorCode::ClipboardUnsupported,
        "File clipboard operations are not supported on this platform",
    ))
}

fn get_format_from_path(path: &str) -> CommandResult<ImageFormat> {
    output_format(&ext_of(path))
}

/// [`crate::atomic_write::write_file_atomic`] under a held [`FileEdit`], which must be taken before
/// reading the source: it may be the destination, and a metadata edit could restore old pixels.
pub(crate) fn write_image_atomic<F>(
    edit: &FileEdit,
    stop: Option<&StopToken>,
    encode: F,
) -> CommandResult<()>
where
    F: FnOnce(&mut BufWriter<File>) -> CommandResult<()>,
{
    let staged = write_beside(Path::new(edit.path()), Durability::Synced, encode)?;
    stop.map_or(Ok(()), StopToken::interrupted)?;
    edit.publish(staged)
}

/// Atomic write of an image with the source's metadata: ICC, EXIF and XMP carry over where the
/// container keeps them (see [`crate::pixel_source`]).
pub(crate) fn save_image_with_metadata(
    img: &DynamicImage,
    edit: &FileEdit,
    format: ImageFormat,
    metadata: &CarriedMetadata,
) -> CommandResult<()> {
    write_image_atomic(edit, None, |writer| metadata.encode(img, format, writer))
}

/// Saves `frame` (page or animation frame, zero when `None`) as the viewer shows it. Over its own
/// source with several frames or pages, every one of them is transformed instead.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn save_image_as(
    source_path: String,
    dest_path: String,
    existing: ExistingDestination,
    rotation: i32,
    flip_horizontal: bool,
    flip_vertical: bool,
    invert: bool,
    frame: Option<u32>,
) -> CommandResult<()> {
    crate::archive::ensure_ready(&source_path).await?;
    crate::read_only::deny_write(&dest_path)?;

    crate::blocking::spawn(move || {
        let dest_path = resolve_output_path(&dest_path)?
            .to_string_lossy()
            .to_string();
        let destination = ChosenDestination::claim(&dest_path, existing, Some(&source_path))?;
        let turn = crate::utils::Orientation::from_view(rotation, flip_horizontal, flip_vertical);
        if replaces_frames(&source_path, destination.edit())? {
            let transform = |image| {
                Ok(apply_view_transform(
                    image,
                    rotation,
                    flip_horizontal,
                    flip_vertical,
                    invert,
                ))
            };
            let change = FrameEdit {
                turn,
                exact: Some(ExactEdit { invert, crop: None }),
                frame: &transform,
                same_size_pages: false,
            };
            rewrite_frames(
                &source_path,
                destination.edit(),
                &change,
                Encoding::default(),
                None,
            )?;
            destination.commit();
            return Ok(());
        }
        let frame = frame.unwrap_or(0);

        if frame == 0
            && save_jpeg_losslessly(
                &source_path,
                destination.edit(),
                rotation,
                flip_horizontal,
                flip_vertical,
                invert,
            )?
        {
            destination.commit();
            return Ok(());
        }

        // The angle is relative to the frame already rotated by EXIF.
        let PixelSource { image, metadata } = crate::pixel_source::read_frame(&source_path, frame)?;
        metadata.refuse_xmp_loss(destination.edit())?;
        let metadata = metadata.turned(turn);
        let img = apply_view_transform(image, rotation, flip_horizontal, flip_vertical, invert);

        let format = get_format_from_path(&dest_path)?;

        let final_img = without_unsupported_alpha(img, format, || Ok(WHITE))?;

        save_image_with_metadata(&final_img, destination.edit(), format, &metadata)?;
        destination.commit();
        Ok::<_, CommandError>(())
    })
    .await??;

    Ok(())
}

/// Rotates and flips a JPEG by changing only the EXIF orientation tag; `true` means written.
/// Not used for inversion or EXIF that [`open_for_write`] cannot parse. The destination edit is
/// held before the orientation is read, so parallel in-place rotations do not overwrite each other.
///
/// [`open_for_write`]: crate::commands::exif::open_for_write
fn save_jpeg_losslessly(
    source_path: &str,
    edit: &FileEdit,
    rotation: i32,
    flip_horizontal: bool,
    flip_vertical: bool,
    invert: bool,
) -> CommandResult<bool> {
    use crate::utils::Orientation;

    let dest_path = edit.path();
    let jpeg = |path: &str| matches!(ext_of(path).as_str(), "jpg" | "jpeg");
    if invert || !jpeg(source_path) || !jpeg(dest_path) || rotation % 90 != 0 {
        return Ok(false);
    }

    let source = Path::new(source_path);
    let Ok(block) = crate::commands::exif::open_for_write(source) else {
        return Ok(false);
    };
    let requested = Orientation::from_view(rotation, flip_horizontal, flip_vertical);
    let combined = requested.after(crate::commands::exif::read_orientation(source));

    crate::commands::exif::write_orientation(source, block, edit, combined)?;
    Ok(true)
}

/// The resized sides, relative to the sides of the frame as the viewer shows it.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ResizeTarget {
    /// Fitted into the box with the aspect ratio kept.
    Fit {
        width: u32,
        height: u32,
    },
    Exact {
        width: u32,
        height: u32,
    },
    /// The height follows the aspect ratio.
    Width {
        width: u32,
    },
    /// The width follows the aspect ratio.
    Height {
        height: u32,
    },
    Scale {
        percent: u32,
    },
}

impl ResizeTarget {
    /// Sides for a frame of `source` sides. The resize dialog mirrors this arithmetic.
    #[must_use]
    pub fn sides(self, source: (u32, u32)) -> (u32, u32) {
        let (source_w, source_h) = (f64::from(source.0.max(1)), f64::from(source.1.max(1)));
        // `as` saturates, and the limit check rejects the result.
        let side = |length: f64| (length.round() as u32).max(1);
        match self {
            Self::Exact { width, height } => (width.max(1), height.max(1)),
            Self::Fit { width, height } => {
                let scale =
                    (f64::from(width.max(1)) / source_w).min(f64::from(height.max(1)) / source_h);
                (side(source_w * scale), side(source_h * scale))
            }
            Self::Width { width } => (width.max(1), side(f64::from(width) * source_h / source_w)),
            Self::Height { height } => {
                (side(f64::from(height) * source_w / source_h), height.max(1))
            }
            Self::Scale { percent } => {
                let percent = f64::from(percent);
                (
                    side(source_w * percent / 100.0),
                    side(source_h * percent / 100.0),
                )
            }
        }
    }
}

/// `target` is relative to the frame as `shown` (`None`: the first frame, untransformed).
/// Over its own multi-frame source, every frame is transformed and resized.
#[tauri::command]
pub async fn resize_image(
    source_path: String,
    dest_path: String,
    existing: ExistingDestination,
    target: ResizeTarget,
    shown: Option<crate::utils::ShownFrame>,
) -> CommandResult<()> {
    let shown = shown.unwrap_or_default();
    crate::archive::ensure_ready(&source_path).await?;
    crate::read_only::deny_write(&dest_path)?;

    crate::blocking::spawn(move || {
        if let ResizeTarget::Exact { width, height } = target {
            ensure_resize_fits(width, height, 4)?;
        }

        let dest_path = resolve_output_path(&dest_path)?
            .to_string_lossy()
            .to_string();
        let destination = ChosenDestination::claim(&dest_path, existing, Some(&source_path))?;
        if replaces_frames(&source_path, destination.edit())? {
            let resize = |image| resized(shown.apply(image), target);
            let change = FrameEdit {
                turn: shown.turn(),
                exact: None,
                frame: &resize,
                same_size_pages: false,
            };
            rewrite_frames(
                &source_path,
                destination.edit(),
                &change,
                Encoding::default(),
                None,
            )?;
            destination.commit();
            return Ok(());
        }

        // The sizes are for the frame already rotated by EXIF.
        let PixelSource { image, metadata } =
            crate::pixel_source::read_frame(&source_path, shown.frame)?;
        metadata.refuse_xmp_loss(destination.edit())?;
        let metadata = metadata.turned(shown.turn());
        let resized = resized(shown.apply(image), target)?;

        let format = get_format_from_path(&dest_path)?;
        let final_img = without_unsupported_alpha(resized, format, || Ok(WHITE))?;

        save_image_with_metadata(&final_img, destination.edit(), format, &metadata)?;
        destination.commit();
        Ok(())
    })
    .await?
}

fn resized(image: DynamicImage, target: ResizeTarget) -> CommandResult<DynamicImage> {
    use fast_image_resize as fir;

    let (width, height) = target.sides((image.width(), image.height()));
    ensure_resize_fits(width, height, u64::from(image.color().bytes_per_pixel()))?;

    // Not via RGBA8: 16-bit channels would be cut to eight.
    let mut resized = DynamicImage::new(width, height, image.color());
    let options = fir::ResizeOptions::new()
        .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Lanczos3));
    let (source, target) = (&image, &mut resized);
    match image.color() {
        image::ColorType::L8 => resize_frame::<fir::pixels::U8>(source, target, &options),
        image::ColorType::La8 => resize_frame::<fir::pixels::U8x2>(source, target, &options),
        image::ColorType::Rgb8 => resize_frame::<fir::pixels::U8x3>(source, target, &options),
        image::ColorType::Rgba8 => resize_frame::<fir::pixels::U8x4>(source, target, &options),
        image::ColorType::L16 => resize_frame::<fir::pixels::U16>(source, target, &options),
        image::ColorType::La16 => resize_frame::<fir::pixels::U16x2>(source, target, &options),
        image::ColorType::Rgb16 => resize_frame::<fir::pixels::U16x3>(source, target, &options),
        image::ColorType::Rgba16 => resize_frame::<fir::pixels::U16x4>(source, target, &options),
        image::ColorType::Rgb32F => resize_frame::<fir::pixels::F32x3>(source, target, &options),
        image::ColorType::Rgba32F => resize_frame::<fir::pixels::F32x4>(source, target, &options),
        _ => Err(fir::ImageError::UnsupportedPixelType.into()),
    }
    .context("Failed to resize")?;
    Ok(resized)
}

/// Typed resize for one pixel type, so the binary holds only the types a [`DynamicImage`] can
/// carry instead of every type of the dynamic [`fast_image_resize::Resizer::resize`].
fn resize_frame<P: fast_image_resize::PixelTrait>(
    image: &DynamicImage,
    resized: &mut DynamicImage,
    options: &fast_image_resize::ResizeOptions,
) -> Result<(), fast_image_resize::ResizeError> {
    use fast_image_resize::{IntoImageView, IntoImageViewMut};

    let (Some(source), Some(mut target)) = (image.image_view::<P>(), resized.image_view_mut::<P>())
    else {
        return Err(fast_image_resize::ResizeError::PixelTypesAreDifferent);
    };
    fast_image_resize::Resizer::new().resize_typed(&source, &mut target, options)
}

/// Applies the decode limit before allocating, since an allocation failure aborts the process.
fn ensure_resize_fits(width: u32, height: u32, bytes_per_pixel: u64) -> CommandResult<()> {
    let bytes = u64::from(width)
        .checked_mul(u64::from(height))
        .and_then(|area| area.checked_mul(bytes_per_pixel));
    let fits = !crate::utils::exceeds_max_dimensions(width, height)
        && bytes.is_some_and(|bytes| bytes <= crate::utils::MAX_DECODE_ALLOC);
    if fits {
        Ok(())
    } else {
        Err(crate::utils::dimensions_too_large(width, height))
    }
}

#[tauri::command]
pub async fn open_url(app: tauri::AppHandle, url: String) -> CommandResult<()> {
    use tauri_plugin_opener::OpenerExt;

    // The opener plugin scope does not apply to direct calls from Rust.
    let scheme_allowed = url.starts_with("https://") || url.starts_with("http://");
    if !scheme_allowed {
        return Err(CommandError::new(
            ErrorCode::UrlNotAllowed,
            format!("Only http and https URLs can be opened: {url}"),
        ));
    }

    crate::blocking::spawn(move || {
        app.opener()
            .open_url(url, None::<&str>)
            .context("Failed to open URL")
    })
    .await??;
    Ok(())
}

#[tauri::command]
pub async fn open_with_default(app: tauri::AppHandle, path: String) -> CommandResult<()> {
    use tauri_plugin_opener::OpenerExt;

    crate::blocking::spawn(move || {
        let path = ensure_openable(&path)?;
        app.opener()
            .open_path(path, None::<&str>)
            .context("Failed to open with default app")
    })
    .await??;
    Ok(())
}

/// The system "Open with" dialog. It runs on its own STA thread: Tokio pool threads are in the
/// MTA (`windows_thumbnail`) and must not hold a dialog.
#[tauri::command]
pub async fn open_with_chooser(window: tauri::WebviewWindow, path: String) -> CommandResult<()> {
    let path = crate::blocking::spawn(move || {
        let path = ensure_openable(&path)?;
        if Path::new(&path).is_dir() {
            return Err(CommandError::new(
                ErrorCode::UnsupportedFormat,
                format!("Not an image: {path}"),
            ));
        }
        Ok(path)
    })
    .await??;

    #[cfg(windows)]
    {
        let owner = window.hwnd().ok().map(|handle| handle.0 as isize);
        let (reply, answer) = tokio::sync::oneshot::channel();
        std::thread::Builder::new()
            .name("open-with".to_string())
            .spawn(move || {
                let result = crate::explorer_sort::with_apartment_com(|| {
                    open_with_dialog::show(&path, owner)
                });
                let _ = reply.send(result);
            })?;
        answer.await.map_err(|_| {
            CommandError::new(
                ErrorCode::Internal,
                "Open With dialog thread ended without an answer",
            )
        })?
    }
    #[cfg(not(windows))]
    {
        let _ = (window, path);
        Err(CommandError::new(
            ErrorCode::Internal,
            "The Open With dialog is supported only on Windows",
        ))
    }
}

#[cfg(windows)]
mod open_with_dialog {
    use crate::error::CommandResult;
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::UI::Shell::{
        OAIF_ALLOW_REGISTRATION, OAIF_EXEC, OAIF_REGISTER_EXT, OPENASINFO, SHOpenWithDialog,
    };
    use windows::core::{HRESULT, HSTRING, PCWSTR};

    /// `owner` is the raw HWND value: Tauri's HWND type comes from a different version of the
    /// `windows` crate and is not passed between threads.
    pub(super) fn show(path: &str, owner: Option<isize>) -> CommandResult<()> {
        let file = HSTRING::from(path);
        let info = OPENASINFO {
            pcszFile: PCWSTR(file.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: OAIF_ALLOW_REGISTRATION | OAIF_REGISTER_EXT | OAIF_EXEC,
        };
        let owner = owner.map(|raw| HWND(raw as *mut core::ffi::c_void));
        // SAFETY: `info` and the path string `pcszFile` points to live until the synchronous call
        // returns; the COM apartment is held by the caller's `with_apartment_com`. `owner` is the
        // main window's HWND, which is not destroyed during the modal dialog.
        let result = unsafe { SHOpenWithDialog(owner, &info) };
        match result {
            Err(error) if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) => Ok(()),
            other => Ok(other?),
        }
    }
}

/// Allows only supported images and directories: the opener scope does not cover our commands,
/// and the shell would also launch `.exe` or `.lnk`.
fn ensure_openable(path: &str) -> CommandResult<String> {
    let resolved = crate::utils::canonicalize_normalized(std::path::Path::new(path))?;
    if resolved.is_dir() {
        return Ok(resolved.to_string_lossy().into_owned());
    }
    let extension = resolved
        .extension()
        .map(|e| e.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !crate::utils::is_supported_extension(&extension) {
        return Err(CommandError::new(
            ErrorCode::UnsupportedFormat,
            format!("Not a supported image or folder: {path}"),
        ));
    }
    Ok(resolved.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn open_in_explorer(path: String) -> CommandResult<()> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        crate::blocking::spawn(move || {
            Command::new("explorer")
                .arg("/select,")
                .arg(&path)
                .spawn()
                .context("Failed to open explorer")
        })
        .await??;
    }

    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .context("Failed to open Finder")?;
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let folder = std::path::Path::new(&path)
            .parent()
            .unwrap_or(std::path::Path::new(&path));
        Command::new("xdg-open")
            .arg(folder)
            .spawn()
            .context("Failed to open file manager")?;
    }

    Ok(())
}

/// What to do when a file already exists under the destination name. A free name is always
/// reserved ([`ReservedPath`]), so a file created during the write is refused.
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ExistingDestination {
    /// Replace the version the save dialog asked about ([`destination_revision`]) or the
    /// designer opened, also after this app's edits. Any other file fails with `FileExists`.
    Replace(FileRevision),
    /// Replace whatever file is there: a write over its own source or the designer's document.
    Overwrite,
    /// Fail with `FileExists`, leaving the file alone.
    Refuse,
}

/// Version of the file under a name chosen in the system save dialog, `None` if the name is
/// free. Taken right after the dialog closes and passed back as [`ExistingDestination::Replace`].
#[tauri::command]
pub async fn destination_revision(path: String) -> CommandResult<Option<FileRevision>> {
    crate::blocking::spawn(move || FileRevision::of_existing(&resolve_output_path(&path)?))
        .await
        .context("Task failed")?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertOptions {
    pub source_path: String,
    pub dest_path: String,
    pub existing: ExistingDestination,
    pub format: String,
    pub quality: Option<u8>,
    pub png_compression: Option<u8>,
    pub background_color: Option<String>,
    /// Frame or page number of the source; without it the whole file is used.
    pub frame: Option<u32>,
    pub svg_width: Option<u32>,
    pub svg_height: Option<u32>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceOptions {
    pub source_path: String,
    pub dest_path: String,
    pub existing: ExistingDestination,
    pub color_mode: Option<String>,
    pub hierarchical: Option<String>,
    pub filter_speckle: Option<usize>,
    pub color_precision: Option<i32>,
    pub layer_difference: Option<i32>,
    pub corner_threshold: Option<i32>,
    pub length_threshold: Option<f64>,
    pub splice_threshold: Option<i32>,
    pub path_precision: Option<u32>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Converted {
    /// The chosen frame was ignored: the result replaced its own multi-frame source, which keeps
    /// every frame.
    pub kept_every_frame: bool,
}

#[tauri::command]
pub async fn convert_image(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    options: ConvertOptions,
) -> CommandResult<Converted> {
    let guard = cancel.begin(request_id);
    convert_image_cancellable(options, guard.token()).await
}

/// The command's work without the Tauri plumbing: `tauri::State` cannot be built outside the app,
/// and this path is the one that needs testing.
pub async fn convert_image_cancellable(
    options: ConvertOptions,
    token: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<Converted> {
    crate::archive::ensure_ready(&options.source_path).await?;
    crate::read_only::deny_write(&options.dest_path)?;

    let stop = crate::commands::cancel::StopToken::new(token);
    let source_path = options.source_path.clone();
    let format = options.format.to_lowercase();

    crate::blocking::spawn(move || -> CommandResult<Converted> {
        stop.interrupted()?;
        let target_format = output_format(&format)?;

        let dest_path = resolve_output_path(&options.dest_path)?
            .to_string_lossy()
            .to_string();
        let destination =
            ChosenDestination::claim(&dest_path, options.existing, Some(&source_path))?;
        let several_frames = crate::frames::frame_info(&source_path)?.frame_count > 1;
        let keeps_container = crate::frame_rewrite::keeps_container(&source_path, target_format);
        // Only frames that the rewriter can page through survive a write over their own source.
        if replaces_frames(&source_path, destination.edit())?
            && !(several_frames && keeps_container)
        {
            return Err(frames_would_be_lost(&source_path));
        }
        // Over its own source the whole file is converted, whatever frame the dialog showed.
        let replaces = several_frames && destination.edit().targets(&source_path);
        let all_frames = several_frames && options.frame.is_none();
        let encoding = Encoding {
            webp_quality: Some(options.quality.unwrap_or(80)),
            png_compression: match options.png_compression.unwrap_or(6) {
                0..=2 => png::Compression::Fast,
                3..=6 => png::Compression::Balanced,
                _ => png::Compression::High,
            },
        };
        if keeps_container && (replaces || all_frames) {
            let unchanged: fn(DynamicImage) -> CommandResult<DynamicImage> = Ok;
            let change = FrameEdit {
                turn: crate::utils::Orientation::IDENTITY,
                exact: Some(ExactEdit::UNCHANGED),
                frame: &unchanged,
                same_size_pages: false,
            };
            rewrite_frames(
                &source_path,
                destination.edit(),
                &change,
                encoding,
                Some(&stop),
            )?;
            destination.commit();
            return Ok(Converted {
                kept_every_frame: replaces && options.frame.is_some(),
            });
        }
        let as_asked = Converted {
            kept_every_frame: false,
        };
        if all_frames && crate::frame_rewrite::converts_animation(&source_path, target_format) {
            crate::frame_rewrite::convert_animation(
                &source_path,
                destination.edit(),
                target_format,
                encoding,
                Some(&stop),
            )?;
            destination.commit();
            return Ok(as_asked);
        }
        let source_ext = ext_of(&source_path);

        let PixelSource {
            image: img,
            metadata,
        } = if source_ext == "svg" {
            PixelSource {
                image: render_svg_to_image(&source_path, options.svg_width, options.svg_height)?,
                metadata: CarriedMetadata::default(),
            }
        } else if let Some(frame) = options.frame {
            crate::pixel_source::read_listed_frame(&source_path, frame)?
        } else {
            crate::pixel_source::read(&source_path)?
        };
        metadata.refuse_xmp_loss(destination.edit())?;

        stop.interrupted()?;

        let final_img = without_unsupported_alpha(img, target_format, || {
            options
                .background_color
                .as_deref()
                .map_or(Ok(WHITE), parse_hex_color)
                .map_err(CommandError::from)
        })?;

        write_image_atomic(destination.edit(), Some(&stop), |writer| {
            match target_format {
                ImageFormat::Jpeg => metadata.encode_with(
                    &final_img,
                    MetadataEncoder::Jpeg {
                        quality: Some(options.quality.unwrap_or(95).clamp(1, 100)),
                    },
                    writer,
                )?,
                ImageFormat::Png => metadata.encode_with(
                    &final_img,
                    MetadataEncoder::Png {
                        compression: match options.png_compression.unwrap_or(6) {
                            0..=2 => image::codecs::png::CompressionType::Fast,
                            3..=6 => image::codecs::png::CompressionType::Default,
                            _ => image::codecs::png::CompressionType::Best,
                        },
                        filter: image::codecs::png::FilterType::Adaptive,
                    },
                    writer,
                )?,
                ImageFormat::WebP => {
                    let encoded = crate::pixel_source::encode_lossy_webp(
                        &final_img,
                        options.quality.unwrap_or(80),
                        &stop,
                    )?;
                    let encoded =
                        metadata.embed_in_webp(encoded, (final_img.width(), final_img.height()))?;
                    writer.write_all(&encoded).context("Failed to write WebP")?;
                }
                ImageFormat::Ico => {
                    let ico_img = if final_img.width() > 256 || final_img.height() > 256 {
                        final_img.resize(256, 256, image::imageops::FilterType::Lanczos3)
                    } else {
                        final_img
                    };
                    ico_img
                        .write_to(writer, ImageFormat::Ico)
                        .context("Failed to encode ICO")?;
                }
                _ => metadata.encode(&final_img, target_format, writer)?,
            }
            Ok(())
        })?;
        destination.commit();
        Ok(as_asked)
    })
    .await?
}

/// Fails with `FileExists` if only an unclaimed `.xmp` sidecar has this name. Call before
/// reserving: the placeholder itself counts as an image with the same stem.
pub(crate) fn refuse_unclaimed_sidecar(path: &Path) -> CommandResult<()> {
    if !path.exists()
        && let Some(orphan) = crate::xmp::unclaimed_sidecar(&path.to_string_lossy())
    {
        return Err(name_taken(&orphan));
    }
    Ok(())
}

/// Replacing an image is allowed (the system dialog confirmed it), but an unclaimed sidecar
/// still refuses ([`refuse_unclaimed_sidecar`]). `source` as in [`FileEdit::made_from`].
pub(crate) fn edit_destination(path: &str, source: Option<&str>) -> CommandResult<FileEdit> {
    let edit = FileEdit::begin(path).made_from(source);
    refuse_unclaimed_sidecar(Path::new(path))?;
    Ok(edit)
}

impl ExistingDestination {
    /// Reserves the destination name unless a file to replace is already there. The second value
    /// is what the publication, which can come much later, may replace.
    pub(crate) fn reserve(
        self,
        path: &Path,
    ) -> CommandResult<(Option<ReservedPath>, Option<Replaces>)> {
        match self {
            Self::Overwrite if path.exists() => return Ok((None, None)),
            Self::Replace(asked) if path.exists() => {
                let replaces = Replaces::Version(asked);
                replaces.ensure_held(path)?;
                return Ok((None, Some(replaces)));
            }
            Self::Overwrite | Self::Replace(_) | Self::Refuse => {}
        }
        let reserved = ReservedPath::claim(path.to_path_buf())?;
        let placeholder = reserved.placeholder();
        Ok((Some(reserved), Some(placeholder)))
    }
}

/// Writes a file that has no sidecars, such as a project or exported settings, under a name from
/// the save dialog. Returns the version written, `None` if it cannot be read back.
pub(crate) fn write_chosen_file<F>(
    path: &Path,
    existing: ExistingDestination,
    encode: F,
) -> CommandResult<Option<FileRevision>>
where
    F: FnOnce(&mut BufWriter<File>) -> CommandResult<()>,
{
    // Declared before the reservation, so a failure removes the placeholder under the edit.
    let mut edit = FileEdit::begin(&path.to_string_lossy()).made_from(None);
    let (reserved, replaces) = existing.reserve(path)?;
    edit = edit.replacing(replaces);
    write_image_atomic(&edit, None, encode)?;
    if let Some(reserved) = reserved {
        reserved.commit();
    }
    Ok(edit.published())
}

/// A destination name under a held [`FileEdit`], reserved per [`ExistingDestination`]. Dropped
/// without [`ChosenDestination::commit`], it removes its placeholder.
pub(crate) struct ChosenDestination {
    // Declared first so the placeholder goes before the edit is released.
    reserved: Option<ReservedPath>,
    edit: FileEdit,
}

/// Refuses a single-frame result over its own source when the source has several pages or
/// animation frames. Checked under the held edit, before any pixels are read.
pub(crate) fn refuse_frame_loss(source: &str, edit: &FileEdit) -> CommandResult<()> {
    if replaces_frames(source, edit)? {
        return Err(frames_would_be_lost(source));
    }
    Ok(())
}

/// [`refuse_frame_loss`] before the edit is taken, to fail before slow or paid work. Only
/// preliminary: the file may change until the check under the edit.
pub(crate) fn refuse_frame_loss_early(source: &str, destination: &Path) -> CommandResult<()> {
    let targets_source = crate::file_edit::same_file(Path::new(source), destination);
    if crate::frame_rewrite::replaces_frames_of(source, targets_source)? {
        return Err(frames_would_be_lost(source));
    }
    Ok(())
}

impl ChosenDestination {
    pub(crate) fn claim(
        path: &str,
        existing: ExistingDestination,
        source: Option<&str>,
    ) -> CommandResult<Self> {
        let edit = edit_destination(path, source)?;
        let (reserved, replaces) = existing.reserve(Path::new(path))?;
        Ok(Self {
            reserved,
            edit: edit.replacing(replaces),
        })
    }

    pub(crate) fn edit(&self) -> &FileEdit {
        &self.edit
    }

    /// The result is published under the name.
    pub(crate) fn commit(self) {
        if let Some(reserved) = self.reserved {
            reserved.commit();
        }
    }
}

#[tauri::command]
pub async fn get_frame_info(path: String) -> CommandResult<crate::frames::FrameInfo> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || crate::frames::frame_info(&path))
        .await
        .context("Task failed")?
}

/// The source as the conversion dialog sees it before a frame is chosen.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertSource {
    #[serde(flatten)]
    pub frames: crate::frames::FrameInfo,
    /// Judged from the header: the background of a format without alpha may show through.
    pub has_alpha: bool,
}

#[tauri::command]
pub async fn get_convert_source(path: String) -> CommandResult<ConvertSource> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || {
        Ok(ConvertSource {
            frames: crate::frames::frame_info(&path)?,
            has_alpha: crate::frame_geometry::may_have_alpha(&path),
        })
    })
    .await
    .context("Task failed")?
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FramePreview {
    /// A PNG data URL: the preview only lives while the dialog is open.
    pub data_url: String,
    /// The frame has a pixel that is not fully opaque.
    pub transparent: bool,
}

/// A newer preview of the same dialog cancels this one by `request_id`.
#[tauri::command]
pub async fn get_frame_preview(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    path: String,
    frame_index: u32,
    max_size: u32,
) -> CommandResult<FramePreview> {
    let guard = cancel.begin(request_id);
    frame_preview_cancellable(path, frame_index, max_size, guard.token()).await
}

/// [`get_frame_preview`] without the Tauri plumbing, for tests.
pub async fn frame_preview_cancellable(
    path: String,
    frame_index: u32,
    max_size: u32,
    token: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<FramePreview> {
    crate::archive::ensure_ready(&path).await?;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::io::Cursor;

    let stop = crate::commands::cancel::StopToken::new(token);
    crate::blocking::spawn(move || -> CommandResult<FramePreview> {
        let frame = crate::frames::extract_frame_within(&path, frame_index, max_size, Some(&stop))?;
        let transparent = match frame.as_rgba8() {
            Some(pixels) => pixels.pixels().any(|pixel| pixel[3] < u8::MAX),
            None => frame.color().has_alpha(),
        };

        let preview = if frame.width() > max_size || frame.height() > max_size {
            frame.resize(max_size, max_size, image::imageops::FilterType::Triangle)
        } else {
            frame
        };

        let mut buffer = Cursor::new(Vec::new());
        preview
            .write_to(&mut buffer, ImageFormat::Png)
            .context("Failed to encode preview")?;

        Ok(FramePreview {
            data_url: format!(
                "data:image/png;base64,{}",
                STANDARD.encode(buffer.into_inner())
            ),
            transparent,
        })
    })
    .await?
}

/// Traces a raster to SVG from the frame already rotated by EXIF
/// ([`crate::pixel_source::read`]).
#[tauri::command]
pub async fn trace_to_svg(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    options: TraceOptions,
) -> CommandResult<()> {
    let guard = cancel.begin(request_id);
    trace_to_svg_cancellable(options, guard.token()).await
}

/// The command's work without the Tauri plumbing: `tauri::State` cannot be built outside the app,
/// and this path is the one that needs testing.
pub(crate) async fn trace_to_svg_cancellable(
    options: TraceOptions,
    token: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<()> {
    crate::archive::ensure_ready(&options.source_path).await?;
    crate::read_only::deny_write(&options.dest_path)?;

    use crate::trace::{ColorMode, Hierarchical, TraceConfig};
    use visioncortex::ColorImage;

    crate::blocking::spawn(move || {
        let safe_dest = resolve_output_path(&options.dest_path)?;
        let destination = ChosenDestination::claim(
            &safe_dest.to_string_lossy(),
            options.existing,
            Some(&options.source_path),
        )?;

        let color_mode = match options.color_mode.as_deref() {
            Some("binary") => ColorMode::Binary,
            _ => ColorMode::Color,
        };

        let hierarchical = match options.hierarchical.as_deref() {
            Some("cutout") => Hierarchical::Cutout,
            _ => Hierarchical::Stacked,
        };

        let config = TraceConfig {
            color_mode,
            hierarchical,
            filter_speckle: options.filter_speckle.unwrap_or(4),
            color_precision: options.color_precision.unwrap_or(6),
            layer_difference: options.layer_difference.unwrap_or(16),
            corner_threshold: options.corner_threshold.unwrap_or(60),
            length_threshold: options.length_threshold.unwrap_or(4.0),
            splice_threshold: options.splice_threshold.unwrap_or(45),
            path_precision: options.path_precision,
            ..Default::default()
        };

        let rgba = crate::pixel_source::read(&options.source_path)?
            .image
            .into_rgba8();
        let source = ColorImage {
            width: rgba.width() as usize,
            height: rgba.height() as usize,
            pixels: rgba.into_raw(),
        };

        let svg = crate::trace::trace(source, &config, &token)?;

        let stop = StopToken::new(token);
        write_image_atomic(destination.edit(), Some(&stop), |writer| {
            write!(writer, "{svg}")
                .map_err(|e| CommandError::from(e).context("Failed to write SVG"))
        })?;
        destination.commit();
        Ok::<_, CommandError>(())
    })
    .await??;
    Ok(())
}

#[tauri::command]
pub async fn get_svg_info(path: String) -> CommandResult<(u32, u32)> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || {
        let size = crate::utils::read_svg_tree(&path)?.size();
        Ok::<_, CommandError>((size.width() as u32, size.height() as u32))
    })
    .await?
}

fn render_svg_to_image(
    path: &str,
    width: Option<u32>,
    height: Option<u32>,
) -> CommandResult<DynamicImage> {
    let tree = crate::utils::read_svg_tree(path)?;
    let original_size = tree.size();

    let (target_width, target_height) = match (width, height) {
        (Some(w), Some(h)) => (w.max(1), h.max(1)),
        (Some(w), None) => {
            let w = w.max(1);
            let ratio = original_size.height() / original_size.width();
            (w, ((w as f32 * ratio).round() as u32).max(1))
        }
        (None, Some(h)) => {
            let h = h.max(1);
            let ratio = original_size.width() / original_size.height();
            (((h as f32 * ratio).round() as u32).max(1), h)
        }
        (None, None) => (
            (original_size.width() as u32).max(1),
            (original_size.height() as u32).max(1),
        ),
    };

    let max = crate::utils::MAX_IMAGE_DIMENSIONS;
    let clamp = (max as f32 / target_width as f32)
        .min(max as f32 / target_height as f32)
        .min(1.0);
    let target_width = ((target_width as f32 * clamp) as u32).clamp(1, max);
    let target_height = ((target_height as f32 * clamp) as u32).clamp(1, max);

    let scale_x = target_width as f32 / original_size.width();
    let scale_y = target_height as f32 / original_size.height();
    let pixmap = crate::utils::render_svg(
        &tree,
        target_width,
        target_height,
        resvg::tiny_skia::Transform::from_scale(scale_x, scale_y),
    )?;

    crate::utils::svg_pixmap_to_image(pixmap)
}

pub(crate) const WHITE: [u8; 4] = [255, 255, 255, 255];

/// Flattens alpha onto the background for formats without it. The background is evaluated lazily,
/// so a bad color does not block other formats. The frontend's `supportsTransparency` mirrors
/// the format list; `tests/file_ops.rs` checks both.
pub(crate) fn without_unsupported_alpha(
    img: DynamicImage,
    format: ImageFormat,
    background: impl FnOnce() -> CommandResult<[u8; 4]>,
) -> CommandResult<DynamicImage> {
    if matches!(format, ImageFormat::Jpeg | ImageFormat::Bmp) && img.color().has_alpha() {
        Ok(flatten_alpha(&img, background()?))
    } else {
        Ok(img)
    }
}

fn flatten_alpha(img: &DynamicImage, bg: [u8; 4]) -> DynamicImage {
    use image::{GenericImageView, RgbImage};
    use rayon::prelude::*;

    let (width, height) = img.dimensions();
    let rgba = img.to_rgba8();
    let background = [bg[0], bg[1], bg[2]];

    let mut rgb_data = vec![0u8; (width as usize) * (height as usize) * 3];
    rgb_data
        .as_chunks_mut::<3>()
        .0
        .par_iter_mut()
        .zip(rgba.as_raw().as_chunks::<4>().0.par_iter())
        .for_each(|(dst, &src)| *dst = crate::utils::composite_over(src, background));

    RgbImage::from_raw(width, height, rgb_data)
        .map(DynamicImage::ImageRgb8)
        .unwrap_or_else(|| img.to_rgb8().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageFormat;

    /// A 2×2 frame whose pixels are told apart by channels: opaque red, opaque green, opaque blue
    /// and fully transparent black. It reveals both channel order and row order.
    #[cfg(target_os = "windows")]
    fn sample_rgba() -> image::RgbaImage {
        image::RgbaImage::from_fn(2, 2, |x, y| match (x, y) {
            (0, 0) => image::Rgba([255, 0, 0, 255]),
            (1, 0) => image::Rgba([0, 255, 0, 255]),
            (0, 1) => image::Rgba([0, 0, 255, 255]),
            _ => image::Rgba([0, 0, 0, 0]),
        })
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn dib_rows_go_bottom_up_and_channels_are_bgra() {
        let dibv5 = cf_dibv5(&sample_rgba());
        let rows = &dibv5[124..];
        assert_eq!(
            &rows[0..4],
            &[255, 0, 0, 255],
            "lower-left pixel is blue, B first"
        );
        assert_eq!(
            &rows[4..8],
            &[0, 0, 0, 0],
            "lower-right pixel is transparent"
        );
        assert_eq!(&rows[8..12], &[0, 0, 255, 255], "upper-left pixel is red");
        assert_eq!(
            &rows[12..16],
            &[0, 255, 0, 255],
            "upper-right pixel is green"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn dib_24bit_rows_are_padded_to_four_bytes() {
        // Three pixels of 3 bytes make 9 bytes, which must be padded to 12.
        let img = image::RgbaImage::from_pixel(3, 2, image::Rgba([1, 2, 3, 255]));
        let dib = cf_dib(&img);
        let rows = &dib[40..];
        assert_eq!(rows.len(), 12 * 2);
        assert_eq!(&rows[0..3], &[3, 2, 1], "channels are in BGR order");
        assert_eq!(&rows[9..12], &[0, 0, 0], "the row tail is padding");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cf_hdrop_lists_wide_paths() {
        let hdrop = cf_hdrop(&["C:\\ф.webp", "C:\\ф.webp.xmp"]);
        assert_eq!(u32::from_le_bytes(hdrop[0..4].try_into().unwrap()), 20);
        assert_eq!(
            u32::from_le_bytes(hdrop[16..20].try_into().unwrap()),
            1,
            "fWide"
        );
        let path: Vec<u16> = hdrop[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&bytes| u16::from_le_bytes(bytes))
            .collect();
        let expected: Vec<u16> = "C:\\ф.webp\0C:\\ф.webp.xmp"
            .encode_utf16()
            .chain([0, 0])
            .collect();
        assert_eq!(
            path, expected,
            "paths are separated by a zero and the list ends with two zeros"
        );
    }

    /// Pixel data is cut off, so a refusal for the size shows that nothing was decoded.
    #[cfg(target_os = "windows")]
    #[test]
    fn an_image_too_large_for_the_clipboard_is_refused_by_its_header() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("strip.png");
        let decode_truncated = |width| {
            image::RgbaImage::new(width, 64).save(&path).expect("save");
            let bytes = std::fs::read(&path).expect("read");
            std::fs::write(&path, &bytes[..64]).expect("truncate");
            decode_for_clipboard(&path.to_string_lossy())
                .expect_err("truncated file")
                .code()
        };

        assert_eq!(
            decode_truncated(MAX_CLIPBOARD_DIMENSION + 1),
            ErrorCode::ImageTooLarge
        );
        assert_ne!(
            decode_truncated(MAX_CLIPBOARD_DIMENSION),
            ErrorCode::ImageTooLarge
        );

        image::RgbaImage::new(MAX_CLIPBOARD_DIMENSION, 1)
            .save(&path)
            .expect("save");
        let fits = decode_for_clipboard(&path.to_string_lossy()).expect("largest image");
        assert_eq!(fits.width(), MAX_CLIPBOARD_DIMENSION);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cf_dib_header_describes_the_frame() {
        let dib = cf_dib(&sample_rgba());
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 24);
        assert_eq!(
            u32::from_le_bytes(dib[16..20].try_into().unwrap()),
            0,
            "BI_RGB"
        );
        assert_eq!(
            u32::from_le_bytes(dib[20..24].try_into().unwrap()) as usize,
            dib.len() - 40
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cf_dibv5_header_declares_alpha() {
        let dibv5 = cf_dibv5(&sample_rgba());
        assert_eq!(u32::from_le_bytes(dibv5[0..4].try_into().unwrap()), 124);
        assert_eq!(u16::from_le_bytes(dibv5[14..16].try_into().unwrap()), 32);
        assert_eq!(
            u32::from_le_bytes(dibv5[16..20].try_into().unwrap()),
            3,
            "BI_BITFIELDS, otherwise the masks are not read"
        );
        assert_eq!(
            u32::from_le_bytes(dibv5[40..44].try_into().unwrap()),
            0x00FF_0000
        );
        assert_eq!(
            u32::from_le_bytes(dibv5[44..48].try_into().unwrap()),
            0x0000_FF00
        );
        assert_eq!(
            u32::from_le_bytes(dibv5[48..52].try_into().unwrap()),
            0x0000_00FF
        );
        assert_eq!(
            u32::from_le_bytes(dibv5[52..56].try_into().unwrap()),
            0xFF00_0000
        );
        assert_eq!(
            u32::from_le_bytes(dibv5[56..60].try_into().unwrap()),
            0x7352_4742,
            "LCS_sRGB"
        );
        assert_eq!(dibv5.len(), 124 + 2 * 2 * 4);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn flatten_puts_transparent_pixels_on_white() {
        let dib = cf_dib(&sample_rgba());
        // A row of 2×3 bytes is padded to 8; the bottom row comes first.
        let (bottom, top) = dib[40..].split_at(8);
        assert_eq!(&bottom[3..6], &[255, 255, 255], "transparent became white");
        assert_eq!(&top[0..3], &[0, 0, 255], "opaque stayed unchanged");
    }

    /// A cancellation flag nobody raises.
    fn not_cancelled() -> std::sync::Arc<std::sync::atomic::AtomicBool> {
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false))
    }

    fn tmp_leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.contains(".rinva_tmp"))
            .collect()
    }

    const ANONYMOUS: ClipCopyOptions<'static> = ClipCopyOptions {
        anonymize: true,
        webp: None,
    };

    fn webp_options(quality: u8, formats: &[String], only_smaller: bool) -> WebpCopyOptions<'_> {
        WebpCopyOptions {
            quality,
            formats,
            only_smaller,
        }
    }

    /// Black and white noise: about a bit per pixel in PNG, while lossy WebP spends far more.
    fn noise_png(path: &Path) {
        let mut state = 0x2545_f491_u32;
        image::GrayImage::from_fn(64, 64, |_, _| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            image::Luma([if state & 1 == 0 { 0 } else { 255 }])
        })
        .save(path)
        .expect("write noise png");
    }

    #[test]
    fn the_copy_follows_the_settings_sent_with_the_command() {
        let settings: ClipboardCopySettings = serde_json::from_value(serde_json::json!({
            "anonymizeCopyName": true,
            "copyFormat": "webp",
            "copyWebpQuality": 75,
            "copyWebpFormats": ["png"],
            "copyWebpOnlySmaller": true,
        }))
        .expect("settings from the frontend");

        let chosen = settings.options_for(r"D:\Photos\a.PNG");
        let other = settings.options_for(r"D:\Photos\a.jpg");

        assert!(chosen.anonymize);
        assert!(
            chosen
                .webp
                .is_some_and(|webp| webp.quality == 75 && webp.only_smaller)
        );
        assert!(other.anonymize);
        assert!(other.webp.is_none(), "the format is not chosen");
    }

    fn make_clip_copy(
        root: &Path,
        src: &Path,
        decoded: Option<&DynamicImage>,
        options: ClipCopyOptions<'_>,
    ) -> CommandResult<PathBuf> {
        ClipCopies::create(root)?.add(src, decoded, options)
    }

    #[test]
    fn copies_of_one_selection_have_own_names_and_survive_pruning_together() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        let sources: Vec<PathBuf> = (0..CLIP_KEEP + 4)
            .map(|index| dir.path().join(format!("{index}.png")))
            .collect();
        for (index, source) in sources.iter().enumerate() {
            std::fs::write(source, index.to_string()).expect("write source");
        }
        let settings = ClipboardCopySettings {
            anonymize_copy_name: true,
            copy_format: CopyFormat::Original,
            copy_webp_quality: 80,
            copy_webp_formats: Vec::new(),
            copy_webp_only_smaller: false,
        };
        let paths = |sources: &[PathBuf]| {
            sources
                .iter()
                .map(|source| source.to_string_lossy().into_owned())
                .collect()
        };

        let files = clipboard_files(&root, paths(&sources), None, &settings).expect("files");
        clipboard_files(&root, paths(&sources[..1]), None, &settings).expect("next copy");

        let contents: Vec<String> = files
            .iter()
            .map(|file| std::fs::read_to_string(file).expect("read copy"))
            .collect();
        let expected: Vec<String> = (0..sources.len()).map(|index| index.to_string()).collect();
        assert_eq!(contents, expected);
        assert_eq!(files[0].file_name(), Some("image.png".as_ref()));
        assert_eq!(files[1].file_name(), Some("image (2).png".as_ref()));
    }

    #[test]
    fn anonymous_copies_do_not_share_a_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        std::fs::create_dir_all(&root).expect("root");

        let first_src = dir.path().join("first.png");
        let second_src = dir.path().join("second.png");
        std::fs::write(&first_src, b"first").expect("write first");
        std::fs::write(&second_src, b"second").expect("write second");

        let first = make_clip_copy(&root, &first_src, None, ANONYMOUS).expect("first copy");
        let second = make_clip_copy(&root, &second_src, None, ANONYMOUS).expect("second copy");

        assert_ne!(first, second, "the second copy overwrote the first");
        assert_eq!(first.file_name(), Some("image.png".as_ref()));
        assert_eq!(second.file_name(), Some("image.png".as_ref()));
        assert_eq!(std::fs::read(&first).expect("read first"), b"first");
        assert_eq!(std::fs::read(&second).expect("read second"), b"second");
    }

    #[test]
    fn lossless_webp_copy_keeps_the_name_and_pixels() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        std::fs::create_dir_all(&root).expect("root");
        let src = dir.path().join("photo.png");
        let pixels = image::RgbaImage::from_fn(5, 3, |x, y| {
            image::Rgba([x as u8 * 40, y as u8 * 80, 7, 200])
        });
        pixels.save(&src).expect("write png");

        let formats = ["png".to_string()];
        let options = ClipCopyOptions {
            anonymize: false,
            webp: Some(webp_options(100, &formats, false)),
        };
        let copy = make_clip_copy(&root, &src, None, options).expect("copy");

        assert_eq!(copy.file_name(), Some("photo.webp".as_ref()));
        let decoded = image::open(&copy).expect("decode copy").into_rgba8();
        assert_eq!(decoded, pixels);
    }

    #[test]
    fn webp_copy_keeps_the_profile_and_no_other_metadata() {
        use image::{ImageDecoder, ImageEncoder};

        let dir = tempfile::tempdir().expect("tempdir");
        let src = dir.path().join("photo.png");
        let profile = moxcms::ColorProfile::new_adobe_rgb()
            .encode()
            .expect("encode profile");
        let mut encoder =
            image::codecs::png::PngEncoder::new(std::fs::File::create(&src).expect("create png"));
        encoder
            .set_icc_profile(profile.clone())
            .expect("set profile");
        encoder
            .set_exif_metadata(b"II*\0\x08\0\0\0\0\0\0\0\0\0".to_vec())
            .expect("set exif");
        encoder
            .write_image(&[200, 100, 50, 255], 1, 1, image::ExtendedColorType::Rgba8)
            .expect("write png");

        let formats = ["png".to_string()];
        let webp = clip_webp(&src, None, webp_options(100, &formats, false)).expect("copy");

        let mut decoder =
            image::codecs::webp::WebPDecoder::new(std::io::Cursor::new(webp)).expect("decoder");
        assert_eq!(decoder.icc_profile().expect("profile"), Some(profile));
        assert_eq!(decoder.exif_metadata().expect("exif"), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_clipboard_raster_keeps_its_profile_in_png_and_is_srgb_in_dib() {
        use image::ImageDecoder;

        let profile = moxcms::ColorProfile::new_adobe_rgb()
            .encode()
            .expect("encode profile");
        let pixels = image::RgbaImage::from_pixel(1, 1, image::Rgba([200, 100, 50, 255]));

        let raster = ClipboardRaster::new(&pixels, Some(profile.clone())).expect("raster");

        let mut decoder = image::codecs::png::PngDecoder::new(std::io::Cursor::new(&raster.png))
            .expect("decoder");
        assert_eq!(
            decoder.icc_profile().expect("profile"),
            Some(profile.clone())
        );
        assert_eq!(
            crate::utils::decode_bytes(&raster.png)
                .expect("decode png")
                .into_rgba8(),
            pixels
        );
        let srgb = crate::icc::to_srgb(&pixels, &profile).expect("convert");
        assert_ne!(srgb, pixels);
        assert_eq!(raster.dibv5, cf_dibv5(&srgb));
        assert_eq!(raster.dib, cf_dib(&srgb));
    }

    #[test]
    fn webp_copy_keeps_the_original_unless_it_shrinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        std::fs::create_dir_all(&root).expect("root");
        let src = dir.path().join("noise.png");
        noise_png(&src);
        let formats = ["png".to_string()];

        let forced = webp_options(99, &formats, false);
        let webp = clip_webp(&src, None, forced).expect("forced conversion");
        let png_size = std::fs::metadata(&src).expect("png size").len();
        assert!(
            webp.len() as u64 >= png_size,
            "noise shrank: {} < {png_size}",
            webp.len()
        );

        let options = ClipCopyOptions {
            anonymize: false,
            webp: Some(webp_options(99, &formats, true)),
        };
        let copy = make_clip_copy(&root, &src, None, options).expect("copy");

        assert_eq!(copy.file_name(), Some("noise.png".as_ref()));
    }

    #[test]
    fn webp_copy_skips_formats_that_are_not_chosen() {
        let dir = tempfile::tempdir().expect("tempdir");
        let src = dir.path().join("noise.png");
        noise_png(&src);
        let formats = ["jpg".to_string()];

        assert!(clip_webp(&src, None, webp_options(80, &formats, false)).is_none());
    }

    #[test]
    fn webp_source_is_copied_without_reencoding() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        std::fs::create_dir_all(&root).expect("root");
        let src = dir.path().join("photo.webp");
        let image = DynamicImage::ImageRgba8(image::RgbaImage::new(4, 4));
        let bytes = crate::pixel_source::encode_lossy_webp(&image, 50, webpx::Unstoppable)
            .expect("encode source");
        std::fs::write(&src, &bytes).expect("write webp");

        let formats = ["webp".to_string()];
        let options = ClipCopyOptions {
            anonymize: true,
            webp: Some(webp_options(80, &formats, false)),
        };
        let copy = make_clip_copy(&root, &src, None, options).expect("copy");

        assert_eq!(copy.file_name(), Some("image.webp".as_ref()));
        assert_eq!(std::fs::read(&copy).expect("read copy"), bytes);
    }

    #[test]
    fn clipboard_prune_keeps_the_last_copies() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        let src = dir.path().join("src.png");
        std::fs::create_dir_all(&root).expect("root");
        std::fs::write(&src, b"payload").expect("write src");

        for _ in 0..CLIP_KEEP {
            make_clip_copy(&root, &src, None, ANONYMOUS).expect("copy");
        }
        prune_clipboard_copies(&root);

        assert_eq!(
            std::fs::read_dir(&root).expect("read root").count(),
            CLIP_KEEP,
            "cleanup must not touch copies within the limit"
        );
    }

    #[test]
    fn clipboard_prune_caps_copy_count() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("clip");
        let src = dir.path().join("src.png");
        std::fs::create_dir_all(&root).expect("root");
        std::fs::write(&src, b"payload").expect("write src");

        for _ in 0..CLIP_KEEP + 8 {
            make_clip_copy(&root, &src, None, ANONYMOUS).expect("copy");
        }
        prune_clipboard_copies(&root);

        assert_eq!(
            std::fs::read_dir(&root).expect("read root").count(),
            CLIP_KEEP
        );
    }

    /// A free name is reserved against another program saving there before the result is
    /// published, even by a write allowed to replace a file.
    #[test]
    fn a_replacing_write_reserves_a_name_that_was_free() {
        let dir = tempfile::tempdir().expect("tempdir");
        let free = dir.path().join("free.png");

        let destination = ChosenDestination::claim(
            &free.to_string_lossy(),
            ExistingDestination::Overwrite,
            None,
        )
        .expect("claim");

        assert_eq!(
            File::create_new(&free).map_err(|error| error.kind()).err(),
            Some(std::io::ErrorKind::AlreadyExists),
            "another program must not create the file before the result is published"
        );
        drop(destination);
        assert!(!free.exists(), "an unpublished reservation must not stay");
    }

    /// The source name is freed while the file waits under its staging name, and another program
    /// may take it before a failed rename is rolled back.
    #[test]
    fn a_rollback_keeps_a_file_created_at_the_source_name_meanwhile() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("photo.png");
        let staging = dir.path().join(".photo.png.rinva_tmp1_0");
        std::fs::write(&staging, b"moved aside").expect("write staged file");
        std::fs::write(&source, b"created meanwhile").expect("write new file");

        let stranded = undo_renames(
            &[(
                source.clone(),
                staging.clone(),
                dir.path().join("renamed.png"),
            )],
            &[],
        );

        assert_eq!(stranded, std::slice::from_ref(&staging));
        assert_eq!(
            std::fs::read(&source).expect("read source"),
            b"created meanwhile"
        );
        assert_eq!(
            std::fs::read(&staging).expect("read staged file"),
            b"moved aside"
        );
    }

    /// Saves under `path` the way editors do, by a rename of a new file.
    fn save_outside(path: &Path, content: &[u8]) {
        let saved = path.with_file_name("saved-outside");
        std::fs::write(&saved, content).expect("write outside");
        std::fs::rename(&saved, path).expect("replace outside");
    }

    #[test]
    fn a_rollback_does_not_move_a_file_saved_at_a_target_meanwhile() {
        let dir = tempfile::tempdir().expect("tempdir");
        let in_dir = |name: &str| dir.path().join(name);
        for name in ["b.png", "d.png"] {
            std::fs::write(in_dir(name), b"renamed").expect("write renamed file");
        }
        let published = ["b.png", "d.png"].map(|name| FileRevision::of(&in_dir(name)).ok());
        save_outside(&in_dir("b.png"), b"saved outside");

        let stranded = undo_renames(
            &[
                (in_dir("a.png"), in_dir(".tmp_a"), in_dir("b.png")),
                (in_dir("c.png"), in_dir(".tmp_c"), in_dir("d.png")),
            ],
            &published,
        );

        assert_eq!(stranded, [in_dir("b.png")]);
        assert_eq!(
            std::fs::read(in_dir("b.png")).expect("read the saved file"),
            b"saved outside"
        );
        assert!(!in_dir("a.png").exists());
        assert_eq!(
            std::fs::read(in_dir("c.png")).expect("read the restored file"),
            b"renamed"
        );
    }

    #[test]
    fn a_cancelled_write_does_not_make_an_outside_replacement_its_own() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("photo.png");
        std::fs::write(&dest, b"original bytes").expect("write original");
        let copied = FileRevision::of(&dest).expect("revision");
        let token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop = StopToken::new(token.clone());

        let edit = FileEdit::begin(dest.to_str().expect("dest"));
        write_image_atomic(&edit, Some(&stop), |writer| {
            writer.write_all(b"encoded").context("write")?;
            save_outside(&dest, b"saved outside");
            token.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(())
        })
        .expect_err("a stop must prevent publishing");
        drop(edit);

        let error = copied
            .ensure_current(&dest, OwnEdits::Accept)
            .expect_err("the replacement is not this app's edit");
        assert_eq!(error.code(), ErrorCode::FileOutdated);
    }

    #[test]
    fn a_result_neither_replaces_nor_removes_a_file_saved_at_its_destination_meanwhile() {
        let dir = tempfile::tempdir().expect("tempdir");
        let free = dir.path().join("free.png");
        let asked = dir.path().join("asked.png");
        std::fs::write(&asked, b"asked about").expect("write asked");
        let replace = ExistingDestination::Replace(FileRevision::of(&asked).expect("revision"));

        for (dest, existing) in [(&free, ExistingDestination::Refuse), (&asked, replace)] {
            let destination =
                ChosenDestination::claim(&dest.to_string_lossy(), existing, None).expect("claim");
            let result = write_image_atomic(destination.edit(), None, |writer| {
                save_outside(dest, b"saved outside");
                assert!(
                    !crate::own_writes::is_own(dest),
                    "the watcher must report the saved file"
                );
                writer.write_all(b"encoded").context("write")
            });
            drop(destination);

            assert_eq!(
                result.expect_err("the saved file must stay").code(),
                ErrorCode::FileExists,
                "{}",
                dest.display()
            );
            assert_eq!(
                std::fs::read(dest).expect("read the saved file"),
                b"saved outside"
            );
        }
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_failure_after_publishing_keeps_the_result() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("result.png");

        let destination =
            ChosenDestination::claim(&dest.to_string_lossy(), ExistingDestination::Refuse, None)
                .expect("claim");
        write_image_atomic(destination.edit(), None, |writer| {
            writer.write_all(b"encoded").context("write")
        })
        .expect("publish");
        drop(destination);

        assert_eq!(std::fs::read(&dest).expect("read result"), b"encoded");
    }

    #[test]
    fn a_copy_reports_its_own_version_even_if_replaced_before_the_set_is_done() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("photo.tif");
        std::fs::write(&source, b"pixels").expect("write source");
        std::fs::write(dir.path().join("photo.tif.xmp"), b"marks").expect("write sidecar");
        let target = dir.path().join("copy.tif");
        let mut claimed =
            claim_targets(with_sidecars(&[(source, target.clone())], Transfer::Copy).expect("set"))
                .expect("claim");

        for (from, reserved) in &mut claimed {
            copy_onto(from, reserved, Durability::Buffered).expect("copy");
            if reserved.path() == target {
                save_outside(&target, b"saved outside");
            }
        }
        let revision = commit_targets(claimed).expect("revision of the copy");

        let error = revision
            .ensure_current(&target, OwnEdits::Accept)
            .expect_err("undo must not take the saved file for the copy");
        assert_eq!(error.code(), ErrorCode::FileOutdated);
    }

    /// A cross-volume move cannot be reproduced on one volume, so its branch is called directly.
    #[test]
    fn a_move_across_volumes_publishes_the_copy_and_removes_the_source() {
        let source_dir = tempfile::tempdir().expect("tempdir");
        let dest_dir = tempfile::tempdir().expect("tempdir");
        let source = source_dir.path().join("photo.png");
        std::fs::write(&source, b"original bytes").expect("write source");
        let sidecar = source_dir.path().join("photo.png.xmp");
        std::fs::write(&sidecar, b"marks").expect("write sidecar");
        let dest = dest_dir.path().join("photo.png");

        move_across_volumes(
            with_sidecars(&[(source.clone(), dest.clone())], Transfer::Move).expect("set"),
        )
        .expect("move");

        assert_eq!(std::fs::read(&dest).expect("read dest"), b"original bytes");
        assert_eq!(
            std::fs::read(dest_dir.path().join("photo.png.xmp")).expect("read moved sidecar"),
            b"marks"
        );
        assert!(!source.exists(), "the source must disappear after the move");
        assert!(
            !sidecar.exists(),
            "the sidecar must move together with the file"
        );
        assert!(tmp_leftovers(source_dir.path()).is_empty());
        assert!(tmp_leftovers(dest_dir.path()).is_empty());
    }

    #[test]
    fn a_move_across_volumes_keeps_the_source_when_a_copy_was_replaced_meanwhile() {
        for replaced in ["photo.png", "photo.png.xmp"] {
            let source_dir = tempfile::tempdir().expect("tempdir");
            let dest_dir = tempfile::tempdir().expect("tempdir");
            let source = source_dir.path().join("photo.png");
            std::fs::write(&source, b"original bytes").expect("write source");
            let sidecar = source_dir.path().join("photo.png.xmp");
            std::fs::write(&sidecar, b"marks").expect("write sidecar");
            let moves = with_sidecars(
                &[(source.clone(), dest_dir.path().join("photo.png"))],
                Transfer::Move,
            )
            .expect("set");
            let mut claimed = claim_targets(moves).expect("claim");
            let staged =
                stage_beside(claimed.iter().map(|(source, _)| source.as_path())).expect("stage");
            for ((_, reserved), (_, staging)) in claimed.iter_mut().zip(&staged) {
                copy_onto(staging, reserved, Durability::Synced).expect("copy");
            }
            save_outside(&dest_dir.path().join(replaced), b"saved outside");

            let error = finish_move(Ok(()), claimed, staged)
                .expect_err("the sources must not be deleted without their copies");

            assert_eq!(error.code(), ErrorCode::FileExists, "{replaced}");
            assert_eq!(
                std::fs::read(&source).expect("read source"),
                b"original bytes"
            );
            assert_eq!(std::fs::read(&sidecar).expect("read sidecar"), b"marks");
            let left: Vec<_> = std::fs::read_dir(dest_dir.path())
                .expect("list")
                .flatten()
                .map(|entry| entry.file_name())
                .collect();
            assert_eq!(left, [replaced], "only the saved file must stay");
            assert!(tmp_leftovers(source_dir.path()).is_empty());
        }
    }

    #[test]
    fn a_reservation_without_a_known_version_touches_only_an_empty_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("photo.png");
        let reserve = || {
            let mut reserved = ReservedPath::claim(path.clone()).expect("claim");
            reserved.holds = None;
            reserved
        };

        drop(reserve());
        assert!(!path.exists(), "the placeholder must be removed");

        let mut reserved = reserve();
        save_outside(&path, b"saved outside");
        let staged = TempFile::beside(&path, TempExtension::Service).expect("stage");
        let error = reserved
            .publish(staged)
            .expect_err("the saved file must not be replaced");
        drop(reserved);

        assert_eq!(error.code(), ErrorCode::FileExists);
        assert_eq!(std::fs::read(&path).expect("read"), b"saved outside");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_move_across_volumes_keeps_the_source_it_cannot_remove() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;

        let source_dir = tempfile::tempdir().expect("tempdir");
        let dest_dir = tempfile::tempdir().expect("tempdir");
        let source = source_dir.path().join("photo.png");
        std::fs::write(&source, b"original bytes").expect("write source");
        let dest = dest_dir.path().join("photo.png");
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&source)
            .expect("hold source");

        let result = move_across_volumes(vec![(source.clone(), dest.clone())]);
        drop(held);

        assert!(
            result.is_err(),
            "a source that cannot be deleted must be refused"
        );
        assert_eq!(
            std::fs::read(&source).expect("read source"),
            b"original bytes"
        );
        assert!(!dest.exists(), "the copy must be removed");
        assert!(tmp_leftovers(dest_dir.path()).is_empty());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_move_across_volumes_whose_sidecar_cannot_move_leaves_both_in_place() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;

        let source_dir = tempfile::tempdir().expect("tempdir");
        let dest_dir = tempfile::tempdir().expect("tempdir");
        let source = source_dir.path().join("photo.png");
        std::fs::write(&source, b"original bytes").expect("write source");
        let sidecar = source_dir.path().join("photo.png.xmp");
        std::fs::write(&sidecar, b"marks").expect("write sidecar");
        let dest = dest_dir.path().join("photo.png");
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&sidecar)
            .expect("hold sidecar");

        let result = move_across_volumes(
            with_sidecars(&[(source.clone(), dest.clone())], Transfer::Move).expect("set"),
        );
        drop(held);

        assert!(
            result.is_err(),
            "a move without the sidecar must be refused"
        );
        assert_eq!(
            std::fs::read(&source).expect("read source"),
            b"original bytes"
        );
        assert_eq!(std::fs::read(&sidecar).expect("read sidecar"), b"marks");
        assert!(!dest.exists(), "the copy must not appear");
        assert!(tmp_leftovers(source_dir.path()).is_empty());
        assert!(tmp_leftovers(dest_dir.path()).is_empty());
    }

    #[test]
    fn failed_encode_leaves_no_temp_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("out.jpg");

        // Too large for JPEG: the encoder fails only after the temporary file is created.
        let img = DynamicImage::ImageRgba8(image::RgbaImage::new(70000, 1));
        let edit = FileEdit::begin(dest.to_str().expect("dest"));
        let result =
            save_image_with_metadata(&img, &edit, ImageFormat::Jpeg, &CarriedMetadata::default());

        assert!(result.is_err(), "expected an encoding error");
        assert!(
            tmp_leftovers(dir.path()).is_empty(),
            "debris left next to the target after the encoder failed: {:?}",
            tmp_leftovers(dir.path())
        );
    }

    #[test]
    fn failed_encode_keeps_the_destination_intact() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("photo.jpg");
        std::fs::write(&dest, b"original bytes").expect("write original");

        // Too large for JPEG: the encoder fails inside the write.
        let img = DynamicImage::ImageRgba8(image::RgbaImage::new(70000, 1));
        let edit = FileEdit::begin(dest.to_str().expect("dest"));
        let result =
            save_image_with_metadata(&img, &edit, ImageFormat::Jpeg, &CarriedMetadata::default());

        assert!(result.is_err(), "expected an encoding error");
        assert_eq!(
            std::fs::read(&dest).expect("re-read destination"),
            b"original bytes",
            "the destination file must stay untouched"
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_stop_raised_during_encoding_publishes_nothing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let replaced = dir.path().join("photo.png");
        std::fs::write(&replaced, b"original bytes").expect("write original");
        let fresh = dir.path().join("new.png");

        for dest in [&replaced, &fresh] {
            let token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop = StopToken::new(token.clone());
            let edit = FileEdit::begin(dest.to_str().expect("dest"));
            let result = write_image_atomic(&edit, Some(&stop), |writer| {
                writer.write_all(b"encoded").context("write")?;
                token.store(true, std::sync::atomic::Ordering::Relaxed);
                Ok(())
            });

            assert_eq!(
                result.expect_err("a stop must prevent publishing").code(),
                ErrorCode::Cancelled,
                "{}",
                dest.display()
            );
        }
        assert_eq!(
            std::fs::read(&replaced).expect("re-read destination"),
            b"original bytes"
        );
        assert!(!fresh.exists(), "a new name must stay free");
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    async fn convert_to(dir: &Path, format: &str, ext: &str) -> std::path::PathBuf {
        let source = dir.join("source.png");
        let img: DynamicImage = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            8,
            image::Rgba([9, 8, 7, 255]),
        ));
        img.save(&source).expect("write source");

        let dest = dir.join(format!("out.{ext}"));
        convert_image_cancellable(
            ConvertOptions {
                source_path: source.to_string_lossy().to_string(),
                dest_path: dest.to_string_lossy().to_string(),
                existing: ExistingDestination::Refuse,
                format: format.to_string(),
                quality: Some(90),
                png_compression: Some(6),
                background_color: None,
                frame: None,
                svg_width: None,
                svg_height: None,
            },
            Default::default(),
        )
        .await
        .expect("convert");
        dest
    }

    #[tokio::test]
    async fn convert_writes_every_encoder_branch() {
        for (format, ext, expected) in [
            ("jpeg", "jpg", ImageFormat::Jpeg),
            ("png", "png", ImageFormat::Png),
            ("webp", "webp", ImageFormat::WebP),
            ("ico", "ico", ImageFormat::Ico),
            ("bmp", "bmp", ImageFormat::Bmp),
        ] {
            let dir = tempfile::tempdir().expect("tempdir");
            let dest = convert_to(dir.path(), format, ext).await;

            let written = image::ImageReader::open(&dest)
                .expect("open written")
                .with_guessed_format()
                .expect("guess format");
            assert_eq!(
                written.format(),
                Some(expected),
                "conversion to {format} produced the wrong format"
            );
            assert!(
                tmp_leftovers(dir.path()).is_empty(),
                "a temporary file remained after conversion to {format}"
            );
        }
    }

    #[tokio::test]
    async fn convert_keeps_the_destination_intact_on_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("source.txt");
        std::fs::write(&source, b"not an image").expect("write source");
        let dest = dir.path().join("out.png");
        std::fs::write(&dest, b"original bytes").expect("write destination");

        let result = convert_image_cancellable(
            ConvertOptions {
                source_path: source.to_string_lossy().to_string(),
                dest_path: dest.to_string_lossy().to_string(),
                existing: ExistingDestination::Replace(FileRevision::of(&dest).expect("revision")),
                format: "png".to_string(),
                quality: None,
                png_compression: None,
                background_color: None,
                frame: None,
                svg_width: None,
                svg_height: None,
            },
            Default::default(),
        )
        .await;

        assert!(
            result.is_err(),
            "an unreadable source must produce an error"
        );
        assert_eq!(
            std::fs::read(&dest).expect("re-read destination"),
            b"original bytes"
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn only_images_and_folders_are_handed_to_the_shell() {
        let dir = tempfile::tempdir().expect("tempdir");
        let image = dir.path().join("photo.png");
        let program = dir.path().join("payload.exe");
        std::fs::write(&image, b"not really a png").expect("write image");
        std::fs::write(&program, b"MZ").expect("write exe");

        assert!(ensure_openable(&image.to_string_lossy()).is_ok());
        assert!(ensure_openable(&dir.path().to_string_lossy()).is_ok());
        assert_eq!(
            ensure_openable(&program.to_string_lossy())
                .expect_err("exe must be refused")
                .code(),
            ErrorCode::UnsupportedFormat
        );
    }

    #[test]
    fn save_image_with_metadata_writes_destination() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("out.png");

        let img = DynamicImage::ImageRgba8(image::RgbaImage::new(2, 2));
        let edit = FileEdit::begin(dest.to_str().expect("dest"));
        save_image_with_metadata(&img, &edit, ImageFormat::Png, &CarriedMetadata::default())
            .expect("save");

        assert!(dest.exists());
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn is_directory_returns_true_for_dir() {
        let dir = std::env::temp_dir().join("rinva_test_fileops_dir");
        let _ = std::fs::create_dir_all(&dir);
        assert!(is_directory(dir.to_str().expect("dir to str").to_string()).await);
    }

    #[tokio::test]
    async fn is_directory_returns_false_for_file() {
        let dir = std::env::temp_dir().join("rinva_test_fileops");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("notadir.txt");
        std::fs::write(&path, b"data").expect("write test file");

        assert!(!is_directory(path.to_str().expect("path to str").to_string()).await);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn format_from_path_jpeg() {
        assert_eq!(
            get_format_from_path("photo.jpg").unwrap(),
            ImageFormat::Jpeg
        );
    }

    #[test]
    fn format_from_path_png() {
        assert_eq!(get_format_from_path("image.png").unwrap(), ImageFormat::Png);
    }

    #[test]
    fn format_from_path_webp() {
        assert_eq!(
            get_format_from_path("photo.webp").unwrap(),
            ImageFormat::WebP
        );
    }

    #[test]
    fn format_from_path_unknown_errors() {
        assert!(get_format_from_path("file.xyz").is_err());
    }

    #[test]
    fn format_from_path_no_extension_errors() {
        assert!(get_format_from_path("noext").is_err());
    }

    #[tokio::test]
    async fn rename_rejects_empty_name() {
        let err = rename_file("/tmp/fake.txt".into(), "".into(), None)
            .await
            .unwrap_err();
        assert!(
            format!("{err}").contains("empty"),
            "expected empty error, got: {err}"
        );
    }

    #[tokio::test]
    async fn rename_rejects_null_byte() {
        let err = rename_file("/tmp/fake.txt".into(), "bad\0name".into(), None)
            .await
            .unwrap_err();
        assert!(
            format!("{err}").contains("null byte"),
            "expected null byte error, got: {err}"
        );
    }

    #[tokio::test]
    async fn rename_rejects_path_separators() {
        for name in ["sub/file.txt", "sub\\file.txt"] {
            let err = rename_file("/tmp/fake.txt".into(), name.into(), None)
                .await
                .unwrap_err();
            assert!(
                format!("{err}").contains("path separators"),
                "expected path separator error for '{name}', got: {err}"
            );
        }
    }

    #[tokio::test]
    async fn rename_rejects_double_dot() {
        let err = rename_file("/tmp/fake.txt".into(), "..".into(), None)
            .await
            .unwrap_err();
        assert_eq!(err.code(), ErrorCode::FileNameInvalid, "{err}");
    }

    #[tokio::test]
    async fn rename_allows_double_dot_inside_the_name() {
        let dir = tempfile::tempdir().expect("tempdir");
        let src = dir.path().join("photo.jpg");
        std::fs::write(&src, b"payload").expect("write src");

        let renamed = rename_file(
            src.to_string_lossy().into_owned(),
            "photo..jpg".to_string(),
            None,
        )
        .await
        .expect("two dots in the middle of a name are legal")
        .path;

        assert!(dir.path().join("photo..jpg").exists());
        assert!(
            !renamed.starts_with(r"\\?\"),
            "a verbatim path must not leak out: {renamed}"
        );
    }

    #[tokio::test]
    async fn rename_rejects_trailing_space_and_reserved_names() {
        for name in ["photo.jpg ", "photo.jpg.", "NUL.jpg"] {
            let err = rename_file("/tmp/fake.txt".into(), name.into(), None)
                .await
                .unwrap_err();
            assert_eq!(err.code(), ErrorCode::FileNameInvalid, "{name}: {err}");
        }
    }

    #[tokio::test]
    async fn rename_rejects_forbidden_chars() {
        for ch in ['<', '>', ':', '"', '|', '?', '*', '\x01'] {
            let name = format!("bad{ch}name");
            let err = rename_file("/tmp/fake.txt".into(), name.clone(), None)
                .await
                .unwrap_err();
            assert!(
                format!("{err}").contains("forbidden"),
                "expected forbidden error for '{name}', got: {err}"
            );
        }
    }

    #[tokio::test]
    async fn rename_succeeds_for_valid_name() {
        let dir = std::env::temp_dir().join("rinva_test_rename");
        let _ = std::fs::create_dir_all(&dir);
        let src = dir.join("original.txt");
        std::fs::write(&src, b"hello").expect("write test file");

        let result = rename_file(
            src.to_str().unwrap().to_string(),
            "renamed.txt".into(),
            None,
        )
        .await
        .expect("rename should succeed")
        .path;

        assert!(result.contains("renamed.txt"));
        assert!(Path::new(&result).exists());
        let _ = std::fs::remove_file(&result);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn trace_writes_valid_svg() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("source.png");
        let mut img = image::RgbaImage::from_pixel(32, 32, image::Rgba([0, 0, 0, 255]));
        for pixel in img.enumerate_pixels_mut().filter(|(x, _, _)| *x >= 16) {
            *pixel.2 = image::Rgba([255, 255, 255, 255]);
        }
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");

        let dest = dir.path().join("out.svg");
        trace_to_svg_cancellable(
            TraceOptions {
                source_path: source.to_string_lossy().to_string(),
                dest_path: dest.to_string_lossy().to_string(),
                existing: ExistingDestination::Refuse,
                color_mode: None,
                hierarchical: None,
                filter_speckle: None,
                color_precision: None,
                layer_difference: None,
                corner_threshold: None,
                length_threshold: None,
                splice_threshold: None,
                path_precision: None,
            },
            not_cancelled(),
        )
        .await
        .expect("trace");

        let svg = std::fs::read_to_string(&dest).expect("read svg");
        assert!(
            svg.starts_with("<?xml"),
            "SVG without an XML prolog: {svg:.64}"
        );
        assert!(svg.contains("<svg "), "the output has no root <svg>");
        assert!(svg.contains("<path "), "tracing produced no contours");
        assert!(svg.trim_end().ends_with("</svg>"), "SVG is not closed");
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    /// The displayed frame is traced: a 40×20 photo with orientation 6 shows as 20×40.
    #[tokio::test]
    async fn trace_follows_the_exif_orientation() {
        use image::ImageEncoder;

        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("source.jpg");
        let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        exif.extend_from_slice(&1u16.to_le_bytes());
        exif.extend_from_slice(&0x0112u16.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&[6, 0, 0, 0]);
        exif.extend_from_slice(&0u32.to_le_bytes());
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
            File::create(&source).expect("create source"),
            95,
        );
        encoder.set_exif_metadata(exif).expect("set exif");
        let frame = image::RgbImage::from_pixel(40, 20, image::Rgb([0, 0, 0]));
        encoder
            .write_image(frame.as_raw(), 40, 20, image::ExtendedColorType::Rgb8)
            .expect("encode source");

        let dest = dir.path().join("out.svg");
        trace_to_svg_cancellable(
            TraceOptions {
                source_path: source.to_string_lossy().to_string(),
                dest_path: dest.to_string_lossy().to_string(),
                existing: ExistingDestination::Refuse,
                color_mode: None,
                hierarchical: None,
                filter_speckle: None,
                color_precision: None,
                layer_difference: None,
                corner_threshold: None,
                length_threshold: None,
                splice_threshold: None,
                path_precision: None,
            },
            not_cancelled(),
        )
        .await
        .expect("trace");

        let svg = std::fs::read_to_string(&dest).expect("read svg");
        assert!(
            svg.contains(r#"width="20" height="40""#),
            "the frame is not unfolded: {svg:.160}"
        );
    }

    #[tokio::test]
    async fn cancelled_trace_writes_nothing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("source.png");
        DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            64,
            64,
            image::Rgba([0, 0, 0, 255]),
        ))
        .save(&source)
        .expect("write source");

        let dest = dir.path().join("out.svg");
        let token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let result = trace_to_svg_cancellable(
            TraceOptions {
                source_path: source.to_string_lossy().to_string(),
                dest_path: dest.to_string_lossy().to_string(),
                existing: ExistingDestination::Refuse,
                color_mode: None,
                hierarchical: None,
                filter_speckle: None,
                color_precision: None,
                layer_difference: None,
                corner_threshold: None,
                length_threshold: None,
                splice_threshold: None,
                path_precision: None,
            },
            token,
        )
        .await;

        assert_eq!(
            result.expect_err("expected a cancellation").code(),
            ErrorCode::Cancelled
        );
        assert!(!dest.exists(), "a cancelled trace must not write a file");
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn trace_keeps_the_destination_intact_on_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let source = dir.path().join("source.txt");
        std::fs::write(&source, b"not an image").expect("write source");
        let dest = dir.path().join("out.svg");
        std::fs::write(&dest, b"original bytes").expect("write destination");

        let result = trace_to_svg_cancellable(
            TraceOptions {
                source_path: source.to_string_lossy().to_string(),
                dest_path: dest.to_string_lossy().to_string(),
                existing: ExistingDestination::Replace(FileRevision::of(&dest).expect("revision")),
                color_mode: None,
                hierarchical: None,
                filter_speckle: None,
                color_precision: None,
                layer_difference: None,
                corner_threshold: None,
                length_threshold: None,
                splice_threshold: None,
                path_precision: None,
            },
            not_cancelled(),
        )
        .await;

        assert!(
            result.is_err(),
            "an unreadable source must produce an error"
        );
        assert_eq!(
            std::fs::read(&dest).expect("re-read destination"),
            b"original bytes"
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn get_file_dates_returns_some() {
        let dir = std::env::temp_dir().join("rinva_test_dates");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("dated.txt");
        std::fs::write(&path, b"ts").expect("write test file");

        let dates = get_file_dates(path.to_str().unwrap().to_string())
            .await
            .expect("get_file_dates should succeed");
        assert!(dates.created.is_some(), "created should be Some");
        assert!(dates.modified.is_some(), "modified should be Some");

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn copy_number_is_only_a_trailing_numeric_suffix() {
        assert_eq!(split_copy_number("photo (7)"), ("photo", 7));
        assert_eq!(split_copy_number("photo"), ("photo", 1));
        assert_eq!(split_copy_number("photo(2)"), ("photo(2)", 1));
        assert_eq!(split_copy_number("photo (draft)"), ("photo (draft)", 1));
        assert_eq!(split_copy_number(" (3)"), (" (3)", 1));
    }
}
