//! Designer project container (`.rinva`).
//!
//! An uncompressed ZIP (PNG is already compressed): `project.json` with the document
//! description plus one PNG per layer and per mask.
//!
//! The description passes through as `serde_json::Value`; its schema belongs to the frontend.

use crate::atomic_write::{Durability, write_file_atomic};
use crate::commands::envelope::{pack_reply_with, unpack_call};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufReader, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use tauri::ipc::{Request, Response};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const MANIFEST_NAME: &str = "project.json";

/// Memory cap on opening a project, checked against archive directory lengths and enforced
/// while reading by [`read_declared`].
const MAX_PROJECT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Cap on the description size; the parsed JSON tree is several times larger than the text.
const MAX_MANIFEST_BYTES: u64 = 64 * 1024 * 1024;

/// Cap on files in the container, not counting the description.
const MAX_PROJECT_ENTRIES: usize = 4096;

/// A container file: its name in the archive and its byte length in the envelope.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BlobEntry {
    pub(crate) name: String,
    pub(crate) len: usize,
}

/// The user's patterns and brush stamps: the same container under a fixed name in the data dir.
fn library_path() -> CommandResult<PathBuf> {
    let dir =
        crate::app_dirs::data_dir().ok_or("Could not determine the application data directory")?;
    let dir =
        crate::app_dirs::ensure(dir).context("Failed to create the application data directory")?;
    Ok(dir.join(crate::app_dirs::LIBRARY_FILE))
}

/// Has no path; the backend picks it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveLibraryArgs {
    manifest: serde_json::Value,
    blobs: Vec<BlobEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveProjectArgs {
    path: String,
    manifest: serde_json::Value,
    /// Describes the envelope tail, in tail order.
    blobs: Vec<BlobEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoadProjectReply {
    pub(crate) manifest: serde_json::Value,
    pub(crate) blobs: Vec<BlobEntry>,
}

/// Rejects names that would escape the container when unpacked by a third-party archiver.
pub(crate) fn safe_entry_name(name: &str) -> CommandResult<&str> {
    let bad = name.is_empty()
        || name == MANIFEST_NAME
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.contains('\\')
        || name.contains(':')
        || name.split('/').any(|part| part == ".." || part.is_empty());
    if bad {
        return Err(CommandError::new(
            ErrorCode::PathNotAllowed,
            format!("Unsafe project entry name: {name}"),
        ));
    }
    Ok(name)
}

/// Container limits shared by write and read: a saved project must be openable.
/// `blobs` excludes the description; `bytes` includes it.
pub(crate) fn check_container_limits(blobs: usize, bytes: u64, manifest: u64) -> CommandResult<()> {
    if manifest > MAX_MANIFEST_BYTES {
        return Err(CommandError::new(
            ErrorCode::FileTooLarge,
            "Project description is too large to open",
        ));
    }
    if blobs > MAX_PROJECT_ENTRIES {
        return Err(CommandError::new(
            ErrorCode::FileTooLarge,
            "Project holds more files than the designer can open",
        ));
    }
    if bytes > MAX_PROJECT_BYTES {
        return Err(CommandError::new(
            ErrorCode::FileTooLarge,
            "Project is too large to open",
        ));
    }
    Ok(())
}

fn write_project(args: SaveProjectArgs, payload: Vec<u8>) -> CommandResult<()> {
    let manifest = serde_json::to_vec(&args.manifest)?;
    let declared = args
        .blobs
        .iter()
        .fold(manifest.len() as u64, |total, blob| {
            total.saturating_add(blob.len as u64)
        });
    check_container_limits(args.blobs.len(), declared, manifest.len() as u64)?;

    write_file_atomic(&args.path, Durability::Synced, |writer| {
        let mut zip = ZipWriter::new(writer);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        zip.start_file(MANIFEST_NAME, options)?;
        zip.write_all(&manifest)?;

        let mut at = 0usize;
        for blob in &args.blobs {
            let end = at
                .checked_add(blob.len)
                .ok_or("Project payload declares an impossible blob length")?;
            let bytes = payload
                .get(at..end)
                .ok_or("Project payload is shorter than its declared blobs")?;
            zip.start_file(safe_entry_name(&blob.name)?, options)?;
            zip.write_all(bytes)?;
            at = end;
        }

        zip.finish()?;
        Ok(())
    })
}

/// Reads an archive entry into `out`, at most the length declared in the directory, which a
/// foreign archive can misreport. A shorter entry is an error too: layer boundaries would shift.
pub(crate) fn read_declared(
    entry: impl Read,
    declared: u64,
    out: &mut Vec<u8>,
) -> CommandResult<()> {
    let before = out.len();
    entry.take(declared.saturating_add(1)).read_to_end(out)?;
    if (out.len() - before) as u64 != declared {
        return Err("Project entry size does not match the archive directory".into());
    }
    Ok(())
}

pub(crate) fn read_project(path: &str) -> CommandResult<Vec<u8>> {
    read_container(File::open(path).context("Failed to open project file")?)
}

/// Reads the project straight into the reply envelope; layer lengths come from the archive
/// directory up front, so the tail is written into the final buffer without a copy.
fn read_container(file: File) -> CommandResult<Vec<u8>> {
    let mut archive = ZipArchive::new(BufReader::new(file))?;

    let mut total: u64 = 0;
    for index in 0..archive.len() {
        total = total.saturating_add(archive.by_index_raw(index)?.size());
    }
    let manifest_size = archive
        .by_name(MANIFEST_NAME)
        .map_err(|_| CommandError::from("Project has no project.json"))?
        .size();
    check_container_limits(archive.len().saturating_sub(1), total, manifest_size)?;

    let mut manifest_bytes = Vec::new();
    read_declared(
        archive.by_name(MANIFEST_NAME)?,
        manifest_size,
        &mut manifest_bytes,
    )?;
    let manifest: serde_json::Value = serde_json::from_slice(&manifest_bytes)?;

    let mut indices = Vec::new();
    let mut blobs = Vec::new();
    let mut tail_len = 0usize;
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index)?;
        let name = entry.name()?;
        if name == MANIFEST_NAME || name.ends_with('/') {
            continue;
        }
        let len = usize::try_from(entry.size()).map_err(|_| "Project entry is too large")?;
        tail_len = tail_len
            .checked_add(len)
            .ok_or("Project is too large to open")?;
        blobs.push(BlobEntry {
            name: name.into_owned(),
            len,
        });
        indices.push(index);
    }

    let reply = LoadProjectReply { manifest, blobs };
    pack_reply_with(&reply, tail_len, |out| {
        for (index, blob) in indices.into_iter().zip(&reply.blobs) {
            read_declared(archive.by_index(index)?, blob.len as u64, out)?;
        }
        Ok(())
    })
}

/// Physical memory in bytes, `None` if the system does not report it. The frontend derives the
/// cap on unpacked project surfaces from it.
#[tauri::command]
pub fn physical_memory_bytes() -> Option<u64> {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

        let mut status = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: the struct is local and its size is set in `dwLength` as the API requires;
        // the call touches no other memory.
        unsafe { GlobalMemoryStatusEx(&mut status) }.ok()?;
        Some(status.ullTotalPhys).filter(|&bytes| bytes > 0)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// `None` for a file that does not exist. Any other failure stays an error.
pub(crate) fn if_present<T>(result: std::io::Result<T>) -> std::io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Reads a container that may not exist yet; a missing one gives an empty reply with a `null`
/// description.
fn read_optional(path: &Path) -> CommandResult<Vec<u8>> {
    let Some(file) = if_present(File::open(path)).context("Failed to open project file")? else {
        let empty = LoadProjectReply {
            manifest: serde_json::Value::Null,
            blobs: Vec::new(),
        };
        return pack_reply_with(&empty, 0, |_| Ok(()));
    };
    read_container(file)
}

#[tauri::command]
pub async fn save_designer_library(request: Request<'_>) -> CommandResult<()> {
    let (args, payload) = unpack_call::<SaveLibraryArgs>(&request)?;
    crate::blocking::spawn(move || {
        write_project(
            SaveProjectArgs {
                path: library_path()?.to_string_lossy().to_string(),
                manifest: args.manifest,
                blobs: args.blobs,
            },
            payload,
        )
    })
    .await?
}

#[tauri::command]
pub async fn load_designer_library() -> CommandResult<Response> {
    let bytes = crate::blocking::spawn(|| read_optional(&library_path()?)).await??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn save_designer_project(request: Request<'_>) -> CommandResult<()> {
    let (args, payload) = unpack_call::<SaveProjectArgs>(&request)?;
    crate::read_only::deny_write(&args.path)?;
    crate::blocking::spawn(move || write_project(args, payload)).await?
}

#[tauri::command]
pub async fn load_designer_project(path: String) -> CommandResult<Response> {
    let bytes = crate::blocking::spawn(move || read_project(&path)).await??;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::envelope::split_payload;
    use std::path::Path;

    fn manifest() -> serde_json::Value {
        serde_json::json!({ "version": 1, "layers": ["a", "b"] })
    }

    fn round_trip(
        path: &Path,
        args: SaveProjectArgs,
        payload: Vec<u8>,
    ) -> (serde_json::Value, Vec<(String, Vec<u8>)>) {
        write_project(args, payload).expect("write project");
        let reply = read_project(&path.to_string_lossy()).expect("read project");
        let (json, tail) = split_payload(&reply).expect("split reply");
        let parsed: serde_json::Value = serde_json::from_slice(json).expect("parse reply");

        let mut at = 0usize;
        let mut blobs = Vec::new();
        for blob in parsed["blobs"].as_array().expect("blobs array") {
            let len = blob["len"].as_u64().expect("len") as usize;
            let name = blob["name"].as_str().expect("name").to_string();
            blobs.push((name, tail[at..at + len].to_vec()));
            at += len;
        }
        (parsed["manifest"].clone(), blobs)
    }

    #[test]
    fn project_round_trips_manifest_and_blobs() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("doc.rinva");
        let payload = b"layer-one-bytesmask".to_vec();

        let (read_manifest, blobs) = round_trip(
            &dest,
            SaveProjectArgs {
                path: dest.to_string_lossy().to_string(),
                manifest: manifest(),
                blobs: vec![
                    BlobEntry {
                        name: "layers/a.png".to_string(),
                        len: 15,
                    },
                    BlobEntry {
                        name: "masks/a.png".to_string(),
                        len: 4,
                    },
                ],
            },
            payload,
        );

        assert_eq!(read_manifest, manifest());
        assert_eq!(
            blobs,
            vec![
                ("layers/a.png".to_string(), b"layer-one-bytes".to_vec()),
                ("masks/a.png".to_string(), b"mask".to_vec()),
            ]
        );
    }

    #[test]
    fn a_missing_optional_container_reads_as_empty() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let reply = read_optional(&dir.path().join("library.rinva")).expect("read library");
        let (json, tail) = split_payload(&reply).expect("split reply");
        let parsed: serde_json::Value = serde_json::from_slice(json).expect("parse reply");

        assert_eq!(parsed, serde_json::json!({ "manifest": null, "blobs": [] }));
        assert!(tail.is_empty());
    }

    #[test]
    fn an_optional_container_that_cannot_be_opened_is_an_error() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let occupied = dir.path().join("library.rinva");
        std::fs::create_dir(&occupied).expect("create a folder under the name");

        assert!(read_optional(&occupied).is_err());
    }

    #[test]
    fn entries_are_stored_uncompressed() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("doc.rinva");
        write_project(
            SaveProjectArgs {
                path: dest.to_string_lossy().to_string(),
                manifest: manifest(),
                blobs: vec![BlobEntry {
                    name: "layers/a.png".to_string(),
                    len: 8,
                }],
            },
            b"abcdefgh".to_vec(),
        )
        .expect("write project");

        let file = File::open(&dest).expect("open project");
        let mut archive = ZipArchive::new(BufReader::new(file)).expect("open archive");
        let entry = archive.by_name("layers/a.png").expect("entry");
        assert_eq!(entry.compression(), CompressionMethod::Stored);
    }

    #[test]
    fn unsafe_entry_names_are_rejected() {
        for name in ["../escape.png", "/abs.png", r"layers\a.png", "C:evil", ""] {
            assert!(
                safe_entry_name(name).is_err(),
                "the name must be rejected: {name}"
            );
        }
        assert!(safe_entry_name("layers/a.png").is_ok());
    }

    #[test]
    fn a_short_payload_leaves_no_file_behind() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("doc.rinva");

        let result = write_project(
            SaveProjectArgs {
                path: dest.to_string_lossy().to_string(),
                manifest: manifest(),
                blobs: vec![BlobEntry {
                    name: "layers/a.png".to_string(),
                    len: 99,
                }],
            },
            b"short".to_vec(),
        );

        assert!(result.is_err(), "the declared length exceeds the envelope");
        assert!(!dest.exists(), "the destination stays untouched");
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .expect("read tempdir")
            .flatten()
            .map(|entry| entry.file_name())
            .collect();
        assert!(
            leftovers.is_empty(),
            "the temporary sibling cleans itself up: {leftovers:?}"
        );
    }

    fn empty_blobs(count: usize) -> Vec<BlobEntry> {
        (0..count)
            .map(|index| BlobEntry {
                name: format!("layers/{index}.png"),
                len: 0,
            })
            .collect()
    }

    #[test]
    fn container_limits_hold_at_the_exact_bound() {
        assert!(
            check_container_limits(MAX_PROJECT_ENTRIES, MAX_PROJECT_BYTES, MAX_MANIFEST_BYTES)
                .is_ok()
        );

        for (blobs, bytes, manifest) in [
            (MAX_PROJECT_ENTRIES + 1, MAX_PROJECT_BYTES, 0),
            (MAX_PROJECT_ENTRIES, MAX_PROJECT_BYTES + 1, 0),
            (0, MAX_MANIFEST_BYTES + 1, MAX_MANIFEST_BYTES + 1),
        ] {
            let error = check_container_limits(blobs, bytes, manifest).expect_err("over the limit");
            assert_eq!(
                error.code(),
                ErrorCode::FileTooLarge,
                "{blobs} / {bytes} / {manifest}"
            );
        }
    }

    /// Patches the declared unpacked size of the archive's only entry in both the directory and
    /// the local header, imitating a container whose directory lies.
    fn declare_unpacked_size(archive: &mut [u8], size: u32) {
        let mut patched = 0;
        for at in 0..archive.len().saturating_sub(4) {
            let field = match archive[at..at + 4] {
                [0x50, 0x4B, 0x03, 0x04] => at + 22,
                [0x50, 0x4B, 0x01, 0x02] => at + 24,
                _ => continue,
            };
            archive[field..field + 4].copy_from_slice(&size.to_le_bytes());
            patched += 1;
        }
        assert_eq!(
            patched, 2,
            "expected one local header and one directory entry"
        );
    }

    #[test]
    fn an_entry_longer_than_its_declared_size_is_refused() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("lying.rinva");
        let mut manifest = vec![b' '; 1024 * 1024];
        manifest.extend_from_slice(b"{}");
        let mut archive = Vec::new();
        {
            let mut zip = ZipWriter::new(std::io::Cursor::new(&mut archive));
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file(MANIFEST_NAME, options).expect("start file");
            zip.write_all(&manifest).expect("write");
            zip.finish().expect("finish");
        }
        declare_unpacked_size(&mut archive, 2);
        std::fs::write(&dest, &archive).expect("write archive");

        assert!(read_project(&dest.to_string_lossy()).is_err());
    }

    #[test]
    fn a_project_over_the_limit_is_refused_and_the_previous_file_survives() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("doc.rinva");
        let path = dest.to_string_lossy().to_string();

        write_project(
            SaveProjectArgs {
                path: path.clone(),
                manifest: manifest(),
                blobs: empty_blobs(MAX_PROJECT_ENTRIES),
            },
            Vec::new(),
        )
        .expect("a project at the exact limit is written");
        let at_limit = read_project(&path).expect("a project at the exact limit opens");

        let error = write_project(
            SaveProjectArgs {
                path: path.clone(),
                manifest: serde_json::json!({ "version": 2 }),
                blobs: empty_blobs(MAX_PROJECT_ENTRIES + 1),
            },
            Vec::new(),
        )
        .expect_err("one blob over the limit");

        assert_eq!(error.code(), ErrorCode::FileTooLarge);
        assert_eq!(
            read_project(&path).expect("previous project opens"),
            at_limit
        );
    }

    #[test]
    fn a_container_without_a_manifest_is_rejected() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("plain.zip");
        {
            let mut zip = ZipWriter::new(File::create(&dest).expect("create zip"));
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file("readme.txt", options).expect("start file");
            zip.write_all(b"not a project").expect("write");
            zip.finish().expect("finish");
        }

        assert!(read_project(&dest.to_string_lossy()).is_err());
    }

    /// A container recompressed by a foreign archiver; the layer length is the unpacked one.
    #[test]
    fn a_deflated_entry_reports_its_unpacked_length() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("repacked.rinva");
        let layer = vec![7u8; 4096];
        {
            let mut zip = ZipWriter::new(File::create(&dest).expect("create zip"));
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file(MANIFEST_NAME, options)
                .expect("start manifest");
            serde_json::to_writer(&mut zip, &manifest()).expect("write manifest");
            zip.start_file("layers/a.png", options)
                .expect("start layer");
            zip.write_all(&layer).expect("write layer");
            zip.finish().expect("finish");
        }

        let reply = read_project(&dest.to_string_lossy()).expect("read project");
        let (json, tail) = split_payload(&reply).expect("split reply");
        let parsed: serde_json::Value = serde_json::from_slice(json).expect("parse reply");
        assert_eq!(parsed["blobs"][0]["len"], 4096);
        assert_eq!(tail, layer.as_slice());
    }
}
