//! XMP packet location, parsing, editing and storage, shared by [`crate::marks`] and
//! [`crate::metadata`]:
//!
//! | Format | Location |
//! |--------|----------|
//! | JPEG   | `APP1` segment, a large packet splits into standard and extended parts |
//! | PNG    | `iTXt` chunk |
//! | other  | `<name>.xmp` sidecar next to the untouched file |
//!
//! Other formats get a sidecar, as in Lightroom and digiKam, so a large scan is not rewritten
//! for a caption. A packet inside a WebP, TIFF, HEIF, AVIF or JPEG XL is read under the sidecar.

use crate::atomic_write::{Durability, write_file_atomic};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::FileEdit;
use crate::png_chunks;
use crate::utils::{ext_of, is_supported_extension};
use quick_xml::name::{LocalName, NamespaceResolver, QName, ResolveResult};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock};

mod extended;

/// Read-time packet size cap: the file declares the length and this code allocates the buffer
/// (PNG chunks reach 4 GB).
const MAX_PACKET_BYTES: usize = 1024 * 1024;

/// The packet from the container, else from a sidecar. Edits go to the container or the file's
/// own `<file name>.xmp`, merged over a packet they leave in place ([`read_left_in_place`]).
pub fn read_packet(path: &str) -> Option<String> {
    read_packet_from(path, Path::new(path))
}

/// [`read_packet`] of `path` whose container bytes are staged in `source`, an unpublished copy.
pub(crate) fn read_packet_from(path: &str, source: &Path) -> Option<String> {
    let source = source.to_string_lossy();
    if let Some(packet) = read_embedded(&source) {
        return Some(packet);
    }
    with_sidecar(path, read_left_in_place(&source))
}

/// [`read_packet`] of a WebP, TIFF, HEIF, AVIF or JPEG XL whose packet `left_in_place` the caller
/// has already read from the container.
pub(crate) fn with_sidecar(path: &str, left_in_place: Option<String>) -> Option<String> {
    match (read_sidecar(path), left_in_place) {
        (Some(sidecar), Some(embedded)) => Some(merged(&sidecar, &embedded)),
        (sidecar, embedded) => sidecar.or(embedded),
    }
}

/// The packet inside a JPEG or PNG, ignoring sidecars. A JPEG's extended part is already merged
/// in, matching what a write stores back.
pub(crate) fn read_embedded(path: &str) -> Option<String> {
    match ext_of(path).as_str() {
        "jpg" | "jpeg" => jpeg::read_packet(path),
        "png" => png::read_packet(path),
        _ => None,
    }
}

/// The packet inside a WebP, TIFF, HEIF, AVIF or JPEG XL. Edits of these files go to a sidecar and
/// leave this packet as it is, so the sidecar's properties win and this one fills in the rest.
fn read_left_in_place(path: &str) -> Option<String> {
    let packet = match ext_of(path).as_str() {
        "heic" | "heif" | "avif" => return crate::bmff_metadata::heif(path).xmp,
        "jxl" => return crate::bmff_metadata::jxl_file(path).xmp,
        "webp" => webp::read_packet(path)?,
        "tif" | "tiff" => {
            let file = File::open(path).ok()?;
            // The decoder's default limits cap a tag value at 1 MiB, as `MAX_PACKET_BYTES` does.
            let mut decoder = tiff::decoder::Decoder::new(BufReader::new(file)).ok()?;
            decoder.get_tag_u8_vec(crate::tiff_write::TAG_XMP).ok()?
        }
        _ => return None,
    };
    let packet = String::from_utf8(packet).ok()?;
    // Some writers pad the packet with NUL bytes, which the XML parser rejects.
    Some(packet.trim_end_matches('\0').to_string())
}

/// The file's own `<file name>.xmp`, else a foreign `<stem>.xmp` ([`foreign_sidecar`]).
fn read_sidecar(path: &str) -> Option<String> {
    std::fs::read_to_string(sidecar_path(path))
        .ok()
        .or_else(|| std::fs::read_to_string(foreign_sidecar(path)?).ok())
}

/// Sidecar of the Lightroom, Bridge and Pix scheme (`<stem>.xmp`), read-only here and only when
/// unambiguous: `IMG.jpg` and `IMG.nef` share one `IMG.xmp`, so exactly one image may have the
/// stem. The folder is listed only if the file exists.
fn foreign_sidecar(path: &str) -> Option<PathBuf> {
    base_name_sidecar(path).and_then(|(candidate, images)| (images == 1).then_some(candidate))
}

/// The sidecar a file would inherit if it appeared under `path` (which has no file yet): its own
/// `<file name>.xmp`, or a `<stem>.xmp` that no image in the folder claims.
pub fn unclaimed_sidecar(path: &str) -> Option<PathBuf> {
    let own = sidecar_path(path);
    if own.is_file() {
        return Some(own);
    }
    base_name_sidecar(path).and_then(|(candidate, images)| (images == 0).then_some(candidate))
}

/// Sidecar naming scheme.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidecarNaming {
    /// `<file name>.xmp`, the app's own scheme ([`sidecar_path`]).
    FullName,
    /// `<stem>.xmp`, the Lightroom, Bridge and Pix scheme ([`base_sidecar_path`]).
    BaseName,
}

impl SidecarNaming {
    /// Sidecar path of this scheme for `image`; an image without an extension has no stem and
    /// gets the full name.
    pub fn path_for(self, image: &str) -> PathBuf {
        match self {
            Self::FullName => sidecar_path(image),
            Self::BaseName => base_sidecar_path(image).unwrap_or_else(|| sidecar_path(image)),
        }
    }
}

/// Sidecars belonging to `path`: its own and an unambiguous `<stem>.xmp` ([`foreign_sidecar`]).
/// They follow the image on rename, move, copy and trash, or the next file with that name would
/// inherit them.
pub fn companions(path: &str) -> Vec<(PathBuf, SidecarNaming)> {
    let own = sidecar_path(path);
    let own = own.is_file().then_some((own, SidecarNaming::FullName));
    let foreign = foreign_sidecar(path).map(|sidecar| (sidecar, SidecarNaming::BaseName));
    own.into_iter().chain(foreign).collect()
}

/// `<stem>.xmp` next to `path`; a file without an extension has no stem.
pub fn base_sidecar_path(path: &str) -> Option<PathBuf> {
    let source = Path::new(path);
    source.extension()?;
    let mut name = source.file_stem()?.to_os_string();
    name.push(".xmp");
    Some(source.with_file_name(name))
}

/// Whether `sidecar` is the full-name sidecar of an image on disk: `a.tif.xmp` belongs to `a.tif`,
/// not to an `a.tif.png` beside it.
fn belongs_by_full_name(sidecar: &Path) -> bool {
    let image = sidecar.with_extension("");
    image_stem(&image).is_some() && image.is_file()
}

/// `<stem>.xmp` next to `path` unless it is an image's full-name sidecar, and the number of images
/// with that stem, capped at two. [`with_stem_index`] supplies the count for a batch.
fn base_name_sidecar(path: &str) -> Option<(PathBuf, usize)> {
    let source = Path::new(path);
    let candidate = base_sidecar_path(path)?;
    if !candidate.is_file() || belongs_by_full_name(&candidate) {
        return None;
    }

    let stem = source.file_stem()?.to_string_lossy().to_lowercase();
    let directory = source
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let images = match STEM_INDEX.with(|slot| slot.borrow().clone()) {
        Some(index) => index.count(directory, &stem)?,
        None => std::fs::read_dir(directory)
            .ok()?
            .flatten()
            .filter(|entry| image_entry_stem(entry).is_some_and(|other| other == stem))
            .take(2)
            .count(),
    };
    Some((candidate, images.min(2)))
}

/// Lowercase image stem, `None` if the name is not an image name.
pub fn image_stem(name: &Path) -> Option<String> {
    let extension = name.extension()?.to_str()?;
    if !is_supported_extension(extension) {
        return None;
    }
    Some(name.file_stem()?.to_string_lossy().to_lowercase())
}

/// [`image_stem`] of a listed entry that is a file or a link to one: a folder named `IMG.png`
/// is not an image and does not share `IMG.xmp`.
fn image_entry_stem(entry: &std::fs::DirEntry) -> Option<String> {
    let stem = image_stem(Path::new(&entry.file_name()))?;
    let file_type = entry.file_type().ok()?;
    let is_file = file_type.is_file() || (file_type.is_symlink() && entry.path().is_file());
    is_file.then_some(stem)
}

/// Image counts per name stem and directory for one batch read. Later edits are invisible, so it
/// serves reads only ([`companions`], [`unclaimed_sidecar`] check the disk).
#[derive(Default)]
pub struct StemIndex {
    directories: parking_lot::Mutex<HashMap<String, StemCell>>,
}

/// Number of images per name stem in one directory.
type StemCounts = HashMap<String, usize>;

/// Counts for one directory, listed by whoever needs them first.
type StemCell = Arc<OnceLock<Option<StemCounts>>>;

/// Stem counts of watched gallery directories, dropped when an image name in one changes
/// ([`changes_stem_counts`]), the app's own writes included.
#[derive(Default)]
struct WatchedStems {
    /// Bumped by every [`watch_stem_counts`] and [`unwatch_stem_counts`]. `0` is never issued.
    generation: u64,
    roots: Vec<PathBuf>,
    recursive: bool,
    directories: HashMap<String, StemCell>,
}

impl WatchedStems {
    fn watches(&self, directory: &Path) -> bool {
        let key = crate::utils::path_compare_key(directory);
        self.roots.iter().any(|root| {
            crate::utils::path_compare_key(root) == key
                || (self.recursive && crate::utils::is_within(directory, root))
        })
    }
}

static WATCHED_STEMS: LazyLock<parking_lot::Mutex<WatchedStems>> = LazyLock::new(Default::default);

/// The gallery watcher moved to `roots`, so earlier counts are stale. Returns the generation for
/// [`set_stem_root_watched`].
pub(crate) fn watch_stem_counts(roots: Vec<PathBuf>, recursive: bool) -> u64 {
    let mut watched = WATCHED_STEMS.lock();
    let generation = next_generation(watched.generation);
    *watched = WatchedStems {
        generation,
        roots,
        recursive,
        directories: HashMap::new(),
    };
    generation
}

/// The watcher is gone: changes are invisible, so counts must not outlive a batch.
pub(crate) fn unwatch_stem_counts() {
    let mut watched = WATCHED_STEMS.lock();
    *watched = WatchedStems {
        generation: next_generation(watched.generation),
        ..WatchedStems::default()
    };
}

fn next_generation(generation: u64) -> u64 {
    generation.wrapping_add(1).max(1)
}

/// The watcher of `generation` lost or regained `root`. Ignored once another watcher replaced it:
/// a stale call would cache counts of a directory nobody watches.
pub(crate) fn set_stem_root_watched(generation: u64, root: &Path, watched: bool) {
    WATCHED_STEMS
        .lock()
        .set_root_watched(generation, root, watched);
}

impl WatchedStems {
    fn set_root_watched(&mut self, generation: u64, root: &Path, watched: bool) {
        if generation == 0 || self.generation != generation {
            return;
        }
        let key = crate::utils::path_compare_key(root);
        self.roots
            .retain(|known| crate::utils::path_compare_key(known) != key);
        if watched {
            self.roots.push(root.to_path_buf());
        }
        // Counts listed while the root was not watched may be stale.
        self.directories.clear();
    }

    fn forget_from(&mut self, path: &Path) {
        let root = crate::utils::path_compare_key(path);
        self.directories.retain(|key, _| {
            !key.strip_prefix(&root)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(std::path::MAIN_SEPARATOR))
        });
    }
}

/// Whether `path` appearing or disappearing can change the image counts of its directory. Sidecars
/// cannot, nor can a temporary sibling of an atomic write: no image shares its stem.
pub(crate) fn changes_stem_counts(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| image_stem(Path::new(name)).is_some())
        && !crate::atomic_write::is_own_temp_sibling(path)
}

/// Something in the directory appeared, disappeared or was renamed.
pub(crate) fn forget_stem_counts(directory: &Path) {
    WATCHED_STEMS
        .lock()
        .directories
        .remove(&crate::utils::path_compare_key(directory));
}

/// [`forget_stem_counts`] for a path that may be a folder with subfolders: a removed or replaced
/// folder is reported alone.
pub(crate) fn forget_stem_counts_from(path: &Path) {
    WATCHED_STEMS.lock().forget_from(path);
}

/// Some watcher events were lost, so it is unknown which counts are stale.
pub(crate) fn forget_all_stem_counts() {
    WATCHED_STEMS.lock().directories.clear();
}

impl StemIndex {
    fn cell(&self, directory: &Path) -> StemCell {
        let key = crate::utils::path_compare_key(directory);
        {
            let mut watched = WATCHED_STEMS.lock();
            if watched.watches(directory) {
                return Arc::clone(watched.directories.entry(key).or_default());
            }
        }
        Arc::clone(self.directories.lock().entry(key).or_default())
    }

    /// `None` if the directory is unreadable, as with direct listing.
    fn count(&self, directory: &Path, stem: &str) -> Option<usize> {
        let cell = self.cell(directory);
        let counts = cell.get_or_init(|| {
            let mut counts = HashMap::new();
            for entry in std::fs::read_dir(directory).ok()?.flatten() {
                if let Some(stem) = image_entry_stem(&entry) {
                    *counts.entry(stem).or_insert(0) += 1;
                }
            }
            Some(counts)
        });
        counts
            .as_ref()
            .map(|counts| counts.get(stem).copied().unwrap_or(0))
    }
}

thread_local! {
    /// Index of the batch this thread is reading. It is per thread so that a single read beside
    /// a batch sees the disk, not the batch snapshot.
    static STEM_INDEX: RefCell<Option<Arc<StemIndex>>> = const { RefCell::new(None) };
}

/// Runs `read` with `<stem>.xmp` sidecars resolved through `index`.
pub fn with_stem_index<T>(index: &Arc<StemIndex>, read: impl FnOnce() -> T) -> T {
    /// Restores the thread's previous index, also on panic unwinding, so a pool thread does not
    /// carry a batch snapshot into other work.
    struct Restore(Option<Arc<StemIndex>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            let previous = self.0.take();
            STEM_INDEX.with(|slot| *slot.borrow_mut() = previous);
        }
    }

    let _restore = Restore(STEM_INDEX.with(|slot| slot.replace(Some(Arc::clone(index)))));
    read()
}

/// Whether a sidecar would show through if the file lost its own packet and bring a cleared rating
/// back. Such a file keeps an empty packet that shadows the sidecar.
fn sidecar_shows_through(path: &str) -> bool {
    match ext_of(path).as_str() {
        "jpg" | "jpeg" | "png" => sidecar_path(path).is_file() || foreign_sidecar(path).is_some(),
        _ => foreign_sidecar(path).is_some(),
    }
}

/// Stores the packet where it is read from; `None` erases it.
pub fn write_packet(edit: &FileEdit, packet: Option<&str>) -> CommandResult<()> {
    let path = edit.path();
    match ext_of(path).as_str() {
        "jpg" | "jpeg" => rewrite_file(edit, packet, jpeg::write_with_packet),
        "png" => rewrite_file(edit, packet, png::write_with_packet),
        _ => {
            // A renamed image must not leave a sidecar under its old name.
            std::fs::metadata(path).context("Failed to read image")?;
            let sidecar = sidecar_path(path);
            match packet {
                Some(packet) => write_file_atomic(&sidecar, Durability::Synced, |writer| {
                    writer
                        .write_all(packet.as_bytes())
                        .map_err(|e| CommandError::from(e).context("Failed to write sidecar"))
                }),
                None => {
                    let _own = crate::own_writes::begin([&sidecar]);
                    match std::fs::remove_file(&sidecar) {
                        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                            Err(CommandError::from(error).context("Failed to drop sidecar"))
                        }
                        _ => Ok(()),
                    }
                }
            }
        }
    }
}

/// Encoded JPEG or PNG with the packet embedded. Other containers are returned unchanged (see
/// the module table). Fails on a packet the readers would not accept back.
pub(crate) fn embed_packet(
    format: image::ImageFormat,
    data: Vec<u8>,
    packet: &str,
) -> CommandResult<Vec<u8>> {
    refuse_unreadable_size(format, packet)?;
    match format {
        image::ImageFormat::Jpeg => rewrite_in_memory(&data, Some(packet), jpeg::write_with_packet),
        image::ImageFormat::Png => rewrite_in_memory(&data, Some(packet), png::write_with_packet),
        _ => Ok(data),
    }
}

/// The `iTXt` chunk [`embed_packet`] stores in a PNG, `None` for an empty packet.
pub(crate) fn png_text_chunk(
    packet: &str,
) -> CommandResult<Option<::png::text_metadata::ITXtChunk>> {
    refuse_unreadable_size(image::ImageFormat::Png, packet)?;
    let chunk = || ::png::text_metadata::ITXtChunk::new(png::KEYWORD_NAME, packet);
    Ok((!packet.is_empty()).then(chunk))
}

/// Rewrites a container with a new packet (`None` removes it), streaming the source. `length` is
/// the full source length, letting PNG spot a truncated chunk before copying it.
type Rewrite = fn(&mut dyn BufRead, u64, Option<&str>, &mut dyn Write) -> CommandResult<()>;

fn rewrite_file(edit: &FileEdit, packet: Option<&str>, rewrite: Rewrite) -> CommandResult<()> {
    let (mut reader, length) = open_source(edit.path())?;
    // The source moves into the closure so it closes before the swap; open, it blocks the rename.
    publish(edit, move |writer| {
        rewrite(&mut reader, length, packet, writer)
    })
}

fn open_source(path: &str) -> CommandResult<(BufReader<File>, u64)> {
    let file = File::open(path).context("Failed to read image")?;
    let length = file.metadata().context("Failed to read image")?.len();
    Ok((BufReader::new(file), length))
}

/// For an encoder's finished buffer; capacity includes the packet to avoid reallocation.
fn rewrite_in_memory(
    data: &[u8],
    packet: Option<&str>,
    rewrite: Rewrite,
) -> CommandResult<Vec<u8>> {
    let mut out = Vec::with_capacity(data.len() + packet.map_or(0, str::len) + 4096);
    let mut source = data;
    rewrite(&mut source, data.len() as u64, packet, &mut out)?;
    Ok(out)
}

/// Appends up to `count` source bytes to `buffer`; `false` if the source ended early, leaving
/// what was read in `buffer`.
fn read_into(input: &mut dyn BufRead, count: usize, buffer: &mut Vec<u8>) -> CommandResult<bool> {
    let read = input
        .take(count as u64)
        .read_to_end(buffer)
        .context("Failed to read image")?;
    Ok(read == count)
}

/// Copies exactly `count` bytes to the output. The caller checked them against the source length,
/// so a shortfall means the file changed during the write.
fn copy_exact(input: &mut dyn BufRead, count: u64, out: &mut dyn Write) -> CommandResult<()> {
    let copied = std::io::copy(&mut input.take(count), out).context("Failed to copy image")?;
    if copied != count {
        return Err(CommandError::new(
            ErrorCode::Internal,
            "Image changed while it was being rewritten",
        ));
    }
    Ok(())
}

fn copy_rest(input: &mut dyn BufRead, out: &mut dyn Write) -> CommandResult<()> {
    std::io::copy(input, out).context("Failed to copy image")?;
    Ok(())
}

/// `tiff:Orientation`: the EXIF orientation tag, duplicated in the packet by Lightroom and Bridge.
pub(crate) const TIFF_ORIENTATION: Property = Property {
    qname: "tiff:Orientation",
    namespace: "http://ns.adobe.com/tiff/1.0/",
};

/// Reads the packet, sets properties and stores it back; the only write path for ratings and
/// descriptive fields.
pub fn update(edit: &FileEdit, edits: &[(Property, Option<Value>)]) -> CommandResult<()> {
    write_packet(edit, next_packet(edit.path(), edits)?.as_deref())
}

/// [`update`] of a JPEG or PNG whose bytes are staged in `source`, an unpublished copy that
/// already carries other changes. The result replaces the edit's file in one publish.
pub(crate) fn update_from(
    edit: &FileEdit,
    source: &Path,
    edits: &[(Property, Option<Value>)],
) -> CommandResult<()> {
    let path = edit.path();
    let rewrite: Rewrite = match ext_of(path).as_str() {
        "jpg" | "jpeg" => jpeg::write_with_packet,
        "png" => png::write_with_packet,
        _ => {
            return Err(CommandError::new(
                ErrorCode::Internal,
                format!("{path} keeps XMP in a sidecar, not in a staged copy"),
            ));
        }
    };
    let source_text = source.to_string_lossy();
    let packet = next_packet_from(path, &source_text, edits)?;
    let (mut reader, length) = open_source(&source_text)?;
    publish(edit, move |writer| {
        rewrite(&mut reader, length, packet.as_deref(), writer)
    })
}

/// [`update`] for a JPEG whose other segments change in the same publish; `rewrite` gets the head
/// with the new packet. One publish keeps the packet consistent with the IIM digest it references
/// (`photoshop:LegacyIPTCDigest`).
pub fn update_jpeg_with(
    edit: &FileEdit,
    edits: &[(Property, Option<Value>)],
    rewrite: impl FnOnce(&[u8], &mut dyn Write) -> CommandResult<()>,
) -> CommandResult<()> {
    update_jpeg_from(edit, Path::new(edit.path()), edits, rewrite)
}

/// [`update_jpeg_with`] of a JPEG staged in `source`, as in [`update_from`].
pub(crate) fn update_jpeg_from(
    edit: &FileEdit,
    source: &Path,
    edits: &[(Property, Option<Value>)],
    rewrite: impl FnOnce(&[u8], &mut dyn Write) -> CommandResult<()>,
) -> CommandResult<()> {
    let source_text = source.to_string_lossy();
    let packet = next_packet_from(edit.path(), &source_text, edits)?;
    let (mut reader, _length) = open_source(&source_text)?;
    publish(edit, move |writer| {
        let mut head = Vec::new();
        let unwritten = jpeg::write_head(&mut reader, packet.as_deref(), &mut head)?;
        head.extend_from_slice(&unwritten);
        rewrite(&head, writer)?;
        copy_rest(&mut reader, writer)
    })
}

fn write_image_bytes(writer: &mut (impl Write + ?Sized), bytes: &[u8]) -> CommandResult<()> {
    writer
        .write_all(bytes)
        .map_err(|e| CommandError::from(e).context("Failed to write image"))
}

fn next_packet(path: &str, edits: &[(Property, Option<Value>)]) -> CommandResult<Option<String>> {
    next_packet_from(path, path, edits)
}

/// The container packet is taken from `source`, the sidecars from `path`.
fn next_packet_from(
    path: &str,
    source: &str,
    edits: &[(Property, Option<Value>)],
) -> CommandResult<Option<String>> {
    let existing = match embedded_for_edit(source)? {
        Embedded::Packet(packet) => Some(packet),
        Embedded::Absent => sidecar_for_edit(path)?,
        Embedded::Partial(_) | Embedded::Unreadable => {
            return Err(CommandError::new(
                ErrorCode::ExifReadFailed,
                format!("The XMP packet of {path} cannot be read, so it is left untouched"),
            ));
        }
    };
    let left_in_place = read_left_in_place(source).map(|packet| parse(&packet));
    let edits = shadowing_removals(edits, left_in_place.as_ref());
    let packet = patched_packet(existing.as_deref(), &edits)
        .map_err(|error| error.context(path))?
        .or_else(|| sidecar_shows_through(path).then(|| new_packet(&[])));
    let container = match ext_of(path).as_str() {
        "jpg" | "jpeg" => Some(image::ImageFormat::Jpeg),
        "png" => Some(image::ImageFormat::Png),
        _ => None,
    };
    if let (Some(packet), Some(container)) = (&packet, container) {
        refuse_unreadable_size(container, packet).map_err(|error| error.context(path))?;
    }
    Ok(packet)
}

/// [`read_sidecar`] for an edit based on it: a sidecar that exists but cannot be read is an
/// error, since writing or removing `<file name>.xmp` would lose or hide its content.
fn sidecar_for_edit(path: &str) -> CommandResult<Option<String>> {
    for sidecar in std::iter::once(sidecar_path(path)).chain(foreign_sidecar(path)) {
        match std::fs::read_to_string(&sidecar) {
            Ok(packet) => return Ok(Some(packet)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(CommandError::new(
                    ErrorCode::ExifReadFailed,
                    format!("Failed to read {}: {error}", sidecar.display()),
                ));
            }
        }
    }
    Ok(None)
}

/// Refuses a packet that outgrows what the readers of a JPEG or PNG accept: it would vanish from
/// the application and could not be edited again.
fn refuse_unreadable_size(container: image::ImageFormat, packet: &str) -> CommandResult<()> {
    let readable = match container {
        image::ImageFormat::Jpeg => jpeg::is_readable_size(packet)?,
        image::ImageFormat::Png => packet.len() <= MAX_PACKET_BYTES,
        _ => true,
    };
    if readable {
        return Ok(());
    }
    Err(CommandError::new(
        ErrorCode::ExifWriteFailed,
        format!("The XMP packet would exceed {MAX_PACKET_BYTES} bytes"),
    ))
}

/// `edits` for a sidecar merged over `left_in_place`: a removed property it holds is stored as
/// an empty value, which readers take as no field.
fn shadowing_removals(
    edits: &[(Property, Option<Value>)],
    left_in_place: Option<&Properties>,
) -> Vec<(Property, Option<Value>)> {
    edits
        .iter()
        .map(|(property, value)| {
            let held = left_in_place.is_some_and(|packet| packet.holds(*property));
            match value {
                None if held => (*property, Some(Value::Simple(String::new()))),
                _ => (*property, value.clone()),
            }
        })
        .collect()
}

/// A container's packet as an edit sees it. The writer drops every old packet it recognizes, so
/// a packet it would drop but the edit cannot read makes the edit unsafe.
enum Embedded {
    Absent,
    Packet(String),
    /// A JPEG packet that is not all the file stores: its extended part cannot be merged or another
    /// packet differs from it. A rewrite would drop the rest.
    Partial(String),
    Unreadable,
}

/// The packet a pixel rewrite of `path` carries into its result, found as [`embedded_for_edit`]
/// finds it, and whether it is all the file holds.
pub(crate) struct CarriedPacket {
    pub(crate) packet: Option<String>,
    pub(crate) complete: bool,
}

pub(crate) fn packet_to_carry(path: &str) -> CarriedPacket {
    let (packet, complete) = match embedded_for_edit(path) {
        Ok(Embedded::Absent) => (None, true),
        Ok(Embedded::Packet(packet)) => (Some(packet), true),
        Ok(Embedded::Partial(packet)) => (Some(packet), false),
        Ok(Embedded::Unreadable) | Err(_) => (None, false),
    };
    CarriedPacket { packet, complete }
}

/// The packet an edit of `path` staged in `source` starts from, for edits derived from its
/// properties. One the edit would refuse is given as far as it is readable.
pub(crate) fn read_packet_for_edit(path: &str, source: &Path) -> Option<String> {
    packet_to_carry(&source.to_string_lossy())
        .packet
        .or_else(|| read_packet_from(path, source))
}

/// The packet the writer replaces, found by the writer's own rules: unlike [`read_embedded`],
/// a PNG is walked to its end, a JPEG to its scan, and an oversized part counts as present.
fn embedded_for_edit(path: &str) -> CommandResult<Embedded> {
    match ext_of(path).as_str() {
        "jpg" | "jpeg" => Ok(jpeg::read_for_edit(path)),
        "png" => png::read_for_edit(path),
        _ => Ok(Embedded::Absent),
    }
}

/// `<file name>.xmp`, the Adobe convention: the extension is appended, so `snapshot.jpg` and
/// `snapshot.png` in one folder do not share a sidecar.
pub fn sidecar_path(path: &str) -> PathBuf {
    let path = Path::new(path);
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".xmp");
    path.with_file_name(name)
}

/// An XMP property: the prefixed name, since other programs look up `dc:title` under exactly that
/// prefix, and its namespace URI, declared on write if missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Property {
    pub qname: &'static str,
    pub namespace: &'static str,
}

/// How a value appears in the packet. A simple value is an attribute, as inserting elements into
/// a foreign structure is riskier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    /// A plain string: `photoshop:City`, `xmp:Rating`.
    Simple(String),
    /// The `x-default` text of a language alternative (`rdf:Alt`), whose other languages a patch
    /// keeps: `dc:title`, `dc:description`, `dc:rights`. Removal drops every language.
    LangAlt(String),
    /// Ordered list (`rdf:Seq`): `dc:creator`, where author order matters.
    Seq(Vec<String>),
    /// Unordered list (`rdf:Bag`): `dc:subject` keywords.
    Bag(Vec<String>),
}

impl Property {
    fn local(&self) -> &'static str {
        self.qname
            .split_once(':')
            .map_or(self.qname, |(_, local)| local)
    }

    /// Keys the property is found under: by namespace, else by its usual prefix left undeclared.
    fn keys(&self) -> [PropertyKey; 2] {
        [
            (Some(self.namespace.to_string()), self.local().to_string()),
            (None, self.qname.to_string()),
        ]
    }
}

/// Parsed packet: top-level property to the strings found, without distinguishing attribute,
/// language alternative or list forms. A nested structure flattens into the property holding it.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Properties(HashMap<PropertyKey, Vec<String>>);

impl Properties {
    /// First non-empty value of the property.
    pub fn text(&self, property: Property) -> Option<&str> {
        self.list(property)
            .iter()
            .map(String::as_str)
            .find(|value| !value.is_empty())
    }

    /// All values of the property in packet order.
    pub fn list(&self, property: Property) -> &[String] {
        property
            .keys()
            .iter()
            .find_map(|key| self.0.get(key))
            .map_or(&[] as &[String], Vec::as_slice)
    }

    /// Whether the property is stored empty, which marks a value removed here but still present
    /// in a source of lower priority ([`shadowing_removals`]).
    pub(crate) fn is_cleared(&self, property: Property) -> bool {
        self.holds(property) && self.text(property).is_none()
    }

    fn holds(&self, property: Property) -> bool {
        property.keys().iter().any(|key| self.0.contains_key(key))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    /// An `rdf:Description` directly inside `rdf:RDF`: a record about the photo itself.
    Record,
    /// A property of a record in element form.
    Property,
    /// Wrapper markup or the content of a property, a nested `rdf:Description` included.
    Other,
}

/// Tracks the open elements of a packet to tell the photo's own properties from those of
/// resources nested in them, such as `xmpMM:DerivedFrom`.
#[derive(Default)]
struct Nesting {
    depth: usize,
    rdf: Option<usize>,
    record: Option<usize>,
}

impl Nesting {
    fn open(&mut self, name: &str, empty: bool) -> Role {
        let level = self.depth + 1;
        let role = match (self.rdf, self.record) {
            (_, Some(record)) if record + 1 == level => Role::Property,
            (Some(rdf), None) if rdf + 1 == level && name == "rdf:Description" => Role::Record,
            _ => Role::Other,
        };
        if !empty {
            self.depth = level;
            if role == Role::Record {
                self.record = Some(level);
            } else if self.rdf.is_none() && name == "rdf:RDF" {
                self.rdf = Some(level);
            }
        }
        role
    }

    fn close(&mut self) {
        if self.record == Some(self.depth) {
            self.record = None;
        }
        if self.rdf == Some(self.depth) {
            self.rdf = None;
        }
        self.depth = self.depth.saturating_sub(1);
    }
}

/// Text a content event adds to the surrounding value. Entity references and CDATA sections
/// arrive as separate events and split the value.
fn text_of<'a>(event: &'a quick_xml::events::Event) -> Option<Cow<'a, str>> {
    use quick_xml::events::Event;

    match event {
        Event::Text(chunk) => Some(Cow::Borrowed(chunk.as_ref())),
        Event::CData(chunk) => Some(Cow::Borrowed(chunk.as_ref())),
        Event::GeneralRef(reference) => {
            quick_xml::escape::unescape(&format!("&{};", reference.as_ref()))
                .ok()
                .map(|resolved| Cow::Owned(resolved.into_owned()))
        }
        _ => None,
    }
}

/// Parses a packet. Malformed XML yields what was read before the break, since a foreign
/// packet's tail may be damaged while its start is usually intact.
pub fn parse(packet: &str) -> Properties {
    use quick_xml::events::Event;

    let mut found: HashMap<PropertyKey, Vec<String>> = HashMap::new();
    let mut reader = quick_xml::NsReader::from_str(packet);
    let mut nesting = Nesting::default();
    // Depth makes the property's own `End` close it, not an inner `rdf:li`.
    let mut inside: Option<(PropertyKey, usize)> = None;
    let mut text = String::new();

    while let Ok(event) = reader.read_event() {
        match &event {
            Event::Eof => break,
            Event::Start(element) | Event::Empty(element) => {
                let empty = matches!(event, Event::Empty(_));
                text.clear();
                match nesting.open(element.name().as_ref(), empty) {
                    Role::Record => {
                        for attribute in element.attributes().flatten() {
                            if is_skeleton_attribute(attribute.key.as_ref()) {
                                continue;
                            }
                            let value = attribute
                                .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                                .map(Cow::into_owned)
                                .unwrap_or_default();
                            let name = PacketName::attribute(reader.resolver(), attribute.key);
                            found.entry(property_key(&name)).or_default().push(value);
                        }
                    }
                    Role::Property if !empty => {
                        let name = PacketName::element(reader.resolver(), element.name());
                        inside = Some((property_key(&name), nesting.depth));
                    }
                    Role::Property | Role::Other => {}
                }
            }
            Event::End(_) => {
                if let Some((key, opened_at)) = &inside {
                    let value = text.trim();
                    if !value.is_empty() {
                        found
                            .entry(key.clone())
                            .or_default()
                            .push(value.to_string());
                    }
                    if *opened_at == nesting.depth {
                        inside = None;
                    }
                }
                text.clear();
                nesting.close();
            }
            content => {
                if inside.is_some()
                    && let Some(chunk) = text_of(content)
                {
                    text.push_str(&chunk);
                }
            }
        }
    }

    Properties(found)
}

/// Record skeleton, not content: subject address, namespace declarations and language tag. They
/// say nothing about foreign work in the packet.
fn is_skeleton_attribute(key: &str) -> bool {
    key == "rdf:about" || key == "xml:lang" || key.starts_with("xmlns:")
}

/// `None` if the packet is not well-formed. The flag tells whether anything besides the listed
/// properties remains: if not, the app wrote the packet.
pub fn patch(packet: &str, edits: &[(Property, Option<Value>)]) -> Option<(String, bool)> {
    rewrite(packet, edits, |_| false)
}

/// The packet without every EXIF `GPS*` property at any depth, nested structure fields included.
/// `None` if parsing failed and coordinates may remain.
pub(crate) fn without_gps(packet: &str) -> Option<String> {
    if !packet.contains(GPS_LOCAL_PREFIX) {
        return Some(packet.to_string());
    }
    rewrite(packet, &[], |name| {
        name.is_in(EXIF_NAMESPACE, "exif", |local| {
            local.starts_with(GPS_LOCAL_PREFIX)
        })
    })
    .map(|(patched, _)| patched)
}

/// The packet without IPTC place names: Core fields and the Extension "location created" and
/// "location shown" structures. The author's contact address stays. `None` if parsing failed.
pub(crate) fn without_place_names(packet: &str) -> Option<String> {
    if !PLACE_PROPERTIES
        .iter()
        .any(|property| packet.contains(property.local()))
    {
        return Some(packet.to_string());
    }
    rewrite(packet, &[], |name| {
        PLACE_PROPERTIES.iter().any(|property| name.is(*property))
    })
    .map(|(patched, _)| patched)
}

/// The packet without `xmp:Thumbnails`, previews of the frame as the source stores it. `None` if
/// parsing failed and a preview may remain.
pub(crate) fn without_thumbnails(packet: &str) -> Option<String> {
    if !packet.contains(THUMBNAILS.local()) {
        return Some(packet.to_string());
    }
    rewrite(packet, &[], |name| name.is(THUMBNAILS)).map(|(patched, _)| patched)
}

const THUMBNAILS: Property = Property {
    qname: "xmp:Thumbnails",
    namespace: "http://ns.adobe.com/xap/1.0/",
};

/// Two packets of one file as one: `primary` wins every property both hold, and the top-level
/// properties only `secondary` has are added. `primary` comes back as is if either fails to parse.
pub(crate) fn merged(primary: &str, secondary: &str) -> String {
    merge(primary, secondary).unwrap_or_else(|| primary.to_string())
}

/// Copies each `rdf:Description` of `secondary` with properties to add before the closing
/// `rdf:RDF` of `primary`, declaring the namespaces it had in scope.
fn merge(primary: &str, secondary: &str) -> Option<String> {
    let target = TopLevel::of(primary)?;
    let insert_at = target.rdf_end?;
    let mut taken: HashSet<PropertyKey> = target
        .descriptions
        .into_iter()
        .flat_map(|description| description.properties)
        .map(|property| property.key)
        .collect();

    let mut added = String::new();
    for description in TopLevel::of(secondary)?.descriptions {
        let (attributes, elements): (Vec<_>, Vec<_>) = description
            .properties
            .into_iter()
            .filter(|property| taken.insert(property.key.clone()))
            .partition(|property| property.attribute);
        if attributes.is_empty() && elements.is_empty() {
            continue;
        }
        added.push_str("<rdf:Description rdf:about=\"\"");
        for declaration in description.namespaces.iter().chain(&attributes) {
            added.push(' ');
            added.push_str(&declaration.text);
        }
        if elements.is_empty() {
            added.push_str("/>");
            continue;
        }
        added.push('>');
        for element in &elements {
            added.push_str(&element.text);
        }
        added.push_str("</rdf:Description>");
    }
    if added.is_empty() {
        return Some(primary.to_string());
    }
    Some(format!(
        "{}{added}{}",
        &primary[..insert_at],
        &primary[insert_at..]
    ))
}

/// Namespace URI and local name of a property. A name with an undeclared prefix is kept whole.
type PropertyKey = (Option<String>, String);

/// A top-level property or namespace declaration with its source text: `name="value"` for an
/// attribute, the whole element otherwise. A declaration's key is its attribute name.
#[derive(Clone)]
struct Span {
    key: PropertyKey,
    attribute: bool,
    text: String,
}

struct Description {
    /// `xmlns:` declarations in scope: its own, then those of its ancestors it does not redeclare.
    namespaces: Vec<Span>,
    properties: Vec<Span>,
}

/// The top-level `rdf:Description` elements of a packet and where its `rdf:RDF` closes.
struct TopLevel {
    descriptions: Vec<Description>,
    rdf_end: Option<usize>,
}

impl TopLevel {
    /// `None` if the packet is not well-formed XML.
    fn of(packet: &str) -> Option<Self> {
        use quick_xml::events::Event;

        let mut reader = quick_xml::NsReader::from_str(packet);
        let mut found = Self {
            descriptions: Vec::new(),
            rdf_end: None,
        };
        let mut ancestors: Vec<Span> = Vec::new();
        let mut depth = 0usize;
        let mut rdf: Option<usize> = None;
        let mut description: Option<Description> = None;
        // Key and start of the property element being read, and the depth it opened at.
        let mut property: Option<(PropertyKey, usize, usize)> = None;

        loop {
            let before = usize::try_from(reader.buffer_position()).ok()?;
            let event = reader.read_event().ok()?;
            let after = usize::try_from(reader.buffer_position()).ok()?;
            // Whether the reader consumed the opening `<` with the event before or not, the tag
            // starts at the last `<` up to `before`.
            let start = packet.as_bytes()[..(before + 1).min(packet.len())]
                .iter()
                .rposition(|&byte| byte == b'<');
            match &event {
                Event::Eof => break,
                Event::Start(element) | Event::Empty(element) => {
                    let empty = matches!(event, Event::Empty(_));
                    if !empty {
                        depth += 1;
                    }
                    let level = if empty { depth + 1 } else { depth };
                    if property.is_some() {
                        continue;
                    }
                    if let Some(current) = description.as_mut() {
                        let key =
                            property_key(&PacketName::element(reader.resolver(), element.name()));
                        let start = start?;
                        if empty {
                            current.properties.push(Span {
                                key,
                                attribute: false,
                                text: packet.get(start..after)?.to_string(),
                            });
                        } else {
                            property = Some((key, start, level));
                        }
                        continue;
                    }
                    let (namespaces, attributes) = attribute_spans(element, reader.resolver())?;
                    match element.name().as_ref() {
                        "rdf:RDF" if rdf.is_none() => {
                            rdf = Some(level);
                            ancestors = in_scope(namespaces, &ancestors);
                        }
                        "rdf:Description" if rdf.is_some_and(|rdf| rdf + 1 == level) => {
                            let current = Description {
                                namespaces: in_scope(namespaces, &ancestors),
                                properties: attributes,
                            };
                            if empty {
                                found.descriptions.push(current);
                            } else {
                                description = Some(current);
                            }
                        }
                        _ if rdf.is_none() => ancestors = in_scope(namespaces, &ancestors),
                        _ => {}
                    }
                }
                Event::End(_) => {
                    if let Some((key, opened, level)) = property.take() {
                        if level == depth {
                            if let Some(current) = description.as_mut() {
                                current.properties.push(Span {
                                    key,
                                    attribute: false,
                                    text: packet.get(opened..after)?.to_string(),
                                });
                            }
                        } else {
                            property = Some((key, opened, level));
                        }
                    } else if rdf.is_some_and(|rdf| rdf + 1 == depth)
                        && let Some(current) = description.take()
                    {
                        found.descriptions.push(current);
                    } else if rdf == Some(depth) && found.rdf_end.is_none() {
                        found.rdf_end = Some(start?);
                    }
                    depth = depth.checked_sub(1)?;
                }
                _ => {}
            }
        }
        Some(found)
    }
}

fn property_key(name: &PacketName) -> PropertyKey {
    match name.namespace {
        Some(namespace) => (Some(namespace.to_string()), name.local.to_string()),
        None => (None, name.qualified.to_string()),
    }
}

/// `own` declarations followed by those of `outer` that `own` does not redeclare.
fn in_scope(mut own: Vec<Span>, outer: &[Span]) -> Vec<Span> {
    let redeclared: Vec<PropertyKey> = own.iter().map(|span| span.key.clone()).collect();
    own.extend(
        outer
            .iter()
            .filter(|span| !redeclared.contains(&span.key))
            .cloned(),
    );
    own
}

/// Namespace declarations and properties written as attributes of a tag. The `rdf:` attributes
/// and `xml:lang` describe the element, not the photo, and are left out.
fn attribute_spans(
    element: &quick_xml::events::BytesStart,
    resolver: &NamespaceResolver,
) -> Option<(Vec<Span>, Vec<Span>)> {
    let mut namespaces = Vec::new();
    let mut properties = Vec::new();
    for attribute in element.attributes() {
        let attribute = attribute.ok()?;
        let name = attribute.key.as_ref();
        let value: &str = &attribute.value;
        // The value is copied still escaped, so only its quote may need to change.
        let quote = if value.contains('"') { '\'' } else { '"' };
        let text = format!("{name}={quote}{value}{quote}");
        if name == "xmlns" || name.starts_with("xmlns:") {
            namespaces.push(Span {
                key: (None, name.to_string()),
                attribute: true,
                text,
            });
        } else if !name.starts_with("rdf:") && name != "xml:lang" {
            properties.push(Span {
                key: property_key(&PacketName::attribute(resolver, attribute.key)),
                attribute: true,
                text,
            });
        }
    }
    Some((namespaces, properties))
}

const PHOTOSHOP_NAMESPACE: &str = "http://ns.adobe.com/photoshop/1.0/";
const IPTC_CORE_NAMESPACE: &str = "http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/";
const IPTC_EXTENSION_NAMESPACE: &str = "http://iptc.org/std/Iptc4xmpExt/2008-02-29/";
const EXIF_NAMESPACE: &str = "http://ns.adobe.com/exif/1.0/";

const PLACE_PROPERTIES: [Property; 7] = [
    Property {
        qname: "photoshop:City",
        namespace: PHOTOSHOP_NAMESPACE,
    },
    Property {
        qname: "photoshop:State",
        namespace: PHOTOSHOP_NAMESPACE,
    },
    Property {
        qname: "photoshop:Country",
        namespace: PHOTOSHOP_NAMESPACE,
    },
    Property {
        qname: "Iptc4xmpCore:Location",
        namespace: IPTC_CORE_NAMESPACE,
    },
    Property {
        qname: "Iptc4xmpCore:CountryCode",
        namespace: IPTC_CORE_NAMESPACE,
    },
    Property {
        qname: "Iptc4xmpExt:LocationCreated",
        namespace: IPTC_EXTENSION_NAMESPACE,
    },
    Property {
        qname: "Iptc4xmpExt:LocationShown",
        namespace: IPTC_EXTENSION_NAMESPACE,
    },
];

/// Local names of the EXIF GPS properties start with it.
const GPS_LOCAL_PREFIX: &str = "GPS";

/// A name in the packet with its prefix resolved. Any prefix may be bound to a namespace, so a
/// property is matched by namespace URI and local name. An undeclared prefix is compared literally.
struct PacketName<'a> {
    namespace: Option<&'a str>,
    local: &'a str,
    qualified: &'a str,
}

impl<'a> PacketName<'a> {
    fn element(resolver: &'a NamespaceResolver, name: QName<'a>) -> Self {
        Self::new(resolver.resolve_element(name), name)
    }

    fn attribute(resolver: &'a NamespaceResolver, name: QName<'a>) -> Self {
        Self::new(resolver.resolve_attribute(name), name)
    }

    fn new((namespace, local): (ResolveResult<'a>, LocalName<'a>), qualified: QName<'a>) -> Self {
        Self {
            namespace: match namespace {
                ResolveResult::Bound(namespace) => Some(namespace.into_inner()),
                ResolveResult::Unbound | ResolveResult::Unknown(_) => None,
            },
            local: local.into_inner(),
            qualified: qualified.into_inner(),
        }
    }

    /// Whether the name is in `namespace` with a local part passing `local`. An undeclared prefix
    /// matches only `prefix`, the one other programs write for the namespace.
    fn is_in(&self, namespace: &str, prefix: &str, local: impl Fn(&str) -> bool) -> bool {
        match self.namespace {
            Some(bound) => bound == namespace && local(self.local),
            None => self
                .qualified
                .strip_prefix(prefix)
                .and_then(|rest| rest.strip_prefix(':'))
                .is_some_and(local),
        }
    }

    fn is(&self, property: Property) -> bool {
        let (prefix, _) = property.qname.split_once(':').unwrap_or_default();
        self.is_in(property.namespace, prefix, |name| name == property.local())
    }
}

struct WrittenNames<'a> {
    resolver: &'a NamespaceResolver,
    declared: Vec<(String, &'static str)>,
}

impl WrittenNames<'_> {
    /// The usual name of `property`, or one with a numbered prefix if the packet binds the usual
    /// prefix to another namespace. The flag tells whether the prefix has yet to be declared.
    fn name(&mut self, property: Property) -> (String, Option<String>) {
        let (usual, local) = property.qname.split_once(':').unwrap_or_default();
        let mut prefix = usual.to_string();
        let mut number = 0;
        loop {
            let bound = self
                .namespace_of(&prefix)
                .map(|bound| bound == property.namespace);
            match bound {
                Some(true) => return (format!("{prefix}:{local}"), None),
                None => {
                    self.declared.push((prefix.clone(), property.namespace));
                    return (format!("{prefix}:{local}"), Some(format!("xmlns:{prefix}")));
                }
                Some(false) => {
                    number += 1;
                    prefix = format!("{usual}{number}");
                }
            }
        }
    }

    fn namespace_of(&self, prefix: &str) -> Option<&str> {
        if let Some((_, namespace)) = self.declared.iter().find(|(known, _)| known == prefix) {
            return Some(namespace);
        }
        match self
            .resolver
            .resolve_prefix(QName(&format!("{prefix}:_")).prefix(), false)
        {
            ResolveResult::Bound(namespace) => Some(namespace.into_inner()),
            ResolveResult::Unbound | ResolveResult::Unknown(_) => None,
        }
    }
}

/// An attribute copied verbatim. The writer always uses double quotes, so a value that was in
/// single quotes gets its double ones escaped.
fn verbatim(
    mut attribute: quick_xml::events::attributes::Attribute,
) -> quick_xml::events::attributes::Attribute {
    if attribute.value.contains('"') {
        attribute.value = Cow::Owned(attribute.value.replace('"', "&quot;"));
    }
    attribute
}

/// [`patch`] that also removes names matching `dropped` at any depth, including attributes of
/// nested elements, as a structure field written as an attribute is a value too.
fn rewrite(
    packet: &str,
    edits: &[(Property, Option<Value>)],
    dropped: impl Fn(&PacketName) -> bool,
) -> Option<(String, bool)> {
    use quick_xml::events::{BytesEnd, BytesStart, Event};

    let is_edited =
        |name: &PacketName| edits.iter().any(|(property, _)| name.is(*property)) || dropped(name);

    let mut reader = quick_xml::NsReader::from_str(packet);
    let mut writer = quick_xml::Writer::new(Vec::new());
    let mut nesting = Nesting::default();
    let mut described = false;
    let mut other_content = false;
    // Depth of the removed element whose content is being skipped.
    let mut skipping: Option<usize> = None;

    loop {
        let event = reader.read_event().ok()?;
        // The bytes of `Empty` carry no trailing slash, so only the event knows it is empty.
        let (element, empty) = match &event {
            Event::Eof => break,
            Event::Start(element) => (element, false),
            Event::Empty(element) => (element, true),
            Event::End(_) => {
                let closed = nesting.depth;
                nesting.close();
                match skipping {
                    None => writer.write_event(event).ok()?,
                    Some(removed) if removed == closed => skipping = None,
                    Some(_) => {}
                }
                continue;
            }
            _ => {
                if skipping.is_none() {
                    writer.write_event(event).ok()?;
                }
                continue;
            }
        };

        let role = nesting.open(element.name().as_ref(), empty);
        if skipping.is_some() {
            continue;
        }

        let name = PacketName::element(reader.resolver(), element.name());
        let removed = match role {
            Role::Property => is_edited(&name),
            Role::Record | Role::Other => dropped(&name),
        };
        if removed {
            if !empty {
                skipping = Some(nesting.depth);
            }
            continue;
        }

        if role != Role::Record {
            if !matches!(element.name().as_ref(), "x:xmpmeta" | "rdf:RDF") {
                other_content = true;
            }
            let resolver = reader.resolver();
            let event = match event {
                Event::Start(element) => {
                    Event::Start(without_attributes(element, resolver, &dropped)?)
                }
                Event::Empty(element) => {
                    Event::Empty(without_attributes(element, resolver, &dropped)?)
                }
                event => event,
            };
            writer.write_event(event).ok()?;
            continue;
        }

        let mut patched = BytesStart::new("rdf:Description");
        for attribute in element.attributes() {
            let attribute = attribute.ok()?;
            if is_edited(&PacketName::attribute(reader.resolver(), attribute.key)) {
                continue;
            }
            other_content |= !is_skeleton_attribute(attribute.key.as_ref());
            patched.push_attribute(verbatim(attribute));
        }

        let mut children: Vec<(String, &Value, Vec<Translation>)> = Vec::new();
        if !described {
            let mut names = WrittenNames {
                resolver: reader.resolver(),
                declared: Vec::new(),
            };
            for (property, value) in edits {
                let Some(value) = value else { continue };
                let (qname, declaration) = names.name(*property);
                if let Some(declaration) = declaration {
                    patched.push_attribute((declaration.as_str(), property.namespace));
                }
                match value {
                    Value::Simple(text) => {
                        patched.push_attribute((qname.as_str(), text.as_str()));
                    }
                    Value::LangAlt(_) => {
                        children.push((qname, value, translations(packet, *property)));
                    }
                    Value::Seq(_) | Value::Bag(_) => children.push((qname, value, Vec::new())),
                }
            }
            described = true;
        }

        let expand = empty && !children.is_empty();
        let event = if empty && !expand {
            Event::Empty(patched)
        } else {
            Event::Start(patched)
        };
        writer.write_event(event).ok()?;
        for (qname, value, translations) in children {
            write_property(&mut writer, &qname, value, &translations)?;
        }
        if expand {
            writer
                .write_event(Event::End(BytesEnd::new("rdf:Description")))
                .ok()?;
        }
    }

    // The reader accepts a packet cut off before its closing tags, and a stub must not replace it.
    if !described || nesting.depth != 0 {
        return None;
    }

    String::from_utf8(writer.into_inner())
        .ok()
        .map(|patched| (patched, other_content))
}

/// Language and text of one entry of a language alternative.
type Translation = (String, String);

/// Entries of the photo's language alternative `property` other than `x-default`. An edit replaces
/// only the default text, so translations made in other programs survive it.
fn translations(packet: &str, property: Property) -> Vec<Translation> {
    use quick_xml::events::Event;

    /// Depth of `rdf:li` below the property: property, `rdf:Alt`, `rdf:li`.
    const ITEM_DEPTH: usize = 2;

    let mut reader = quick_xml::NsReader::from_str(packet);
    let mut nesting = Nesting::default();
    let mut found = Vec::new();
    // Depth of the property element, `None` outside it.
    let mut inside: Option<usize> = None;
    let mut item: Option<Translation> = None;

    while let Ok(event) = reader.read_event() {
        match &event {
            Event::Eof => break,
            Event::Empty(_) => {}
            Event::Start(element) => {
                let role = nesting.open(element.name().as_ref(), false);
                if role == Role::Property
                    && PacketName::element(reader.resolver(), element.name()).is(property)
                {
                    inside = Some(nesting.depth);
                } else if inside.is_some_and(|opened| opened + ITEM_DEPTH == nesting.depth)
                    && element.name().as_ref() == "rdf:li"
                {
                    item = element
                        .attributes()
                        .flatten()
                        .find(|attribute| attribute.key.as_ref() == "xml:lang")
                        .and_then(|attribute| {
                            attribute
                                .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                                .ok()
                                .map(Cow::into_owned)
                        })
                        .map(|language| (language, String::new()));
                }
            }
            Event::End(_) => {
                if inside.is_some_and(|opened| opened + ITEM_DEPTH == nesting.depth)
                    && let Some((language, text)) = item.take()
                    && !language.eq_ignore_ascii_case("x-default")
                {
                    found.push((language, text));
                }
                if inside == Some(nesting.depth) {
                    inside = None;
                }
                nesting.close();
            }
            content => {
                if let Some((_, text)) = item.as_mut()
                    && let Some(chunk) = text_of(content)
                {
                    text.push_str(&chunk);
                }
            }
        }
    }
    found
}

/// `None` if the attributes do not parse and a dropped one may hide among them.
fn without_attributes<'a>(
    element: quick_xml::events::BytesStart<'a>,
    resolver: &NamespaceResolver,
    dropped: &impl Fn(&PacketName) -> bool,
) -> Option<quick_xml::events::BytesStart<'a>> {
    let mut any_dropped = false;
    let mut kept = quick_xml::events::BytesStart::new(element.name().as_ref().to_string());
    for attribute in element.attributes() {
        let attribute = attribute.ok()?;
        if dropped(&PacketName::attribute(resolver, attribute.key)) {
            any_dropped = true;
        } else {
            kept.push_attribute(verbatim(attribute));
        }
    }
    Some(if any_dropped { kept } else { element })
}

/// Writes a value in element form: a language alternative or a list. `translations` follow the
/// `x-default` text of a language alternative.
fn write_property(
    writer: &mut quick_xml::Writer<Vec<u8>>,
    qname: &str,
    value: &Value,
    translations: &[Translation],
) -> Option<()> {
    use quick_xml::events::{BytesEnd, BytesStart, BytesText, Event};

    fn list(items: &[String]) -> Vec<(Option<&str>, &str)> {
        items.iter().map(|item| (None, item.as_str())).collect()
    }
    let (container, items): (&str, Vec<(Option<&str>, &str)>) = match value {
        Value::Simple(_) => return Some(()),
        // Without `x-default`, `rdf:Alt` readers cannot tell which variant to take.
        Value::LangAlt(text) => (
            "rdf:Alt",
            std::iter::once((Some("x-default"), text.as_str()))
                .chain(
                    translations
                        .iter()
                        .map(|(language, text)| (Some(language.as_str()), text.as_str())),
                )
                .collect(),
        ),
        Value::Seq(items) => ("rdf:Seq", list(items)),
        Value::Bag(items) => ("rdf:Bag", list(items)),
    };
    if items.is_empty() {
        return Some(());
    }

    writer
        .write_event(Event::Start(BytesStart::new(qname)))
        .ok()?;
    writer
        .write_event(Event::Start(BytesStart::new(container)))
        .ok()?;
    for (language, item) in items {
        let mut li = BytesStart::new("rdf:li");
        if let Some(language) = language {
            li.push_attribute(("xml:lang", language));
        }
        writer.write_event(Event::Start(li)).ok()?;
        writer.write_event(Event::Text(BytesText::new(item))).ok()?;
        writer
            .write_event(Event::End(BytesEnd::new("rdf:li")))
            .ok()?;
    }
    writer
        .write_event(Event::End(BytesEnd::new(container)))
        .ok()?;
    writer.write_event(Event::End(BytesEnd::new(qname))).ok()?;
    Some(())
}

/// A new packet for a file that has none.
pub fn new_packet(edits: &[(Property, Option<Value>)]) -> String {
    let mut attributes = String::new();
    let mut declared: Vec<&str> = Vec::new();
    let mut children = quick_xml::Writer::new(Vec::new());

    for (property, value) in edits {
        let Some(value) = value else { continue };
        let prefix = property.qname.split(':').next().unwrap_or_default();
        if !declared.contains(&prefix) {
            attributes.push_str(&format!(" xmlns:{prefix}=\"{}\"", property.namespace));
            declared.push(prefix);
        }
        match value {
            Value::Simple(text) => {
                let escaped = quick_xml::escape::escape(text.as_str());
                attributes.push_str(&format!(" {}=\"{escaped}\"", property.qname));
            }
            // Only an in-memory write can fail here; the property is then skipped.
            _ => {
                let _ = write_property(&mut children, property.qname, value, &[]);
            }
        }
    }

    let body = String::from_utf8(children.into_inner()).unwrap_or_default();
    let description = if body.is_empty() {
        format!("<rdf:Description rdf:about=\"\"{attributes}/>")
    } else {
        format!("<rdf:Description rdf:about=\"\"{attributes}>{body}</rdf:Description>")
    };

    format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
{description}\
</rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>"
    )
}

/// The packet with properties set, or `None` if there is nothing to write. A packet left empty
/// after removals is ours and disappears with its last value. Fails if `existing` is malformed.
pub fn patched_packet(
    existing: Option<&str>,
    edits: &[(Property, Option<Value>)],
) -> CommandResult<Option<String>> {
    let empty = edits.iter().all(|(_, value)| value.is_none());
    let Some(packet) = existing.filter(|packet| !is_blank(packet)) else {
        return Ok((!empty).then(|| new_packet(edits)));
    };
    match patch(packet, edits) {
        Some((_, false)) if empty => Ok(None),
        Some((patched, _)) => Ok(Some(patched)),
        None => Err(CommandError::new(
            ErrorCode::ExifReadFailed,
            "The XMP packet is malformed, so it is left untouched",
        )),
    }
}

/// Whether the packet is well-formed and holds only its wrapper, with no record to edit or lose.
fn is_blank(packet: &str) -> bool {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_str(packet);
    let mut depth = 0usize;
    loop {
        match reader.read_event() {
            Ok(Event::Eof) => return depth == 0,
            Ok(Event::Start(element))
                if matches!(element.name().as_ref(), "x:xmpmeta" | "rdf:RDF") =>
            {
                depth += 1;
            }
            Ok(Event::Empty(element))
                if matches!(element.name().as_ref(), "x:xmpmeta" | "rdf:RDF") => {}
            Ok(Event::End(_)) => depth = depth.saturating_sub(1),
            Ok(Event::Text(text))
                if text
                    .chars()
                    .all(|char| char.is_whitespace() || matches!(char, '\0' | '\u{feff}')) => {}
            Ok(Event::Decl(_) | Event::PI(_) | Event::Comment(_)) => {}
            Ok(_) | Err(_) => return false,
        }
    }
}

/// `XMP ` chunk of a WebP, found by walking the RIFF chunks without reading the image data.
mod webp {
    use super::*;

    pub(super) fn read_packet(path: &str) -> Option<Vec<u8>> {
        let mut reader = BufReader::new(File::open(path).ok()?);
        let mut header = [0u8; 12];
        reader.read_exact(&mut header).ok()?;
        if &header[..4] != b"RIFF" || &header[8..] != b"WEBP" {
            return None;
        }
        loop {
            let mut chunk = [0u8; 8];
            reader.read_exact(&mut chunk).ok()?;
            let [a, b, c, d] = [chunk[4], chunk[5], chunk[6], chunk[7]];
            let length = u32::from_le_bytes([a, b, c, d]);
            if &chunk[..4] == b"XMP " {
                let length = usize::try_from(length).ok()?;
                if length > MAX_PACKET_BYTES {
                    return None;
                }
                let mut packet = vec![0u8; length];
                reader.read_exact(&mut packet).ok()?;
                return Some(packet);
            }
            // Chunks are padded to an even length.
            reader
                .seek_relative(i64::from(length) + i64::from(length & 1))
                .ok()?;
        }
    }
}

/// `APP1` segment with XMP inside a JPEG.
mod jpeg {
    use super::*;

    /// Segment header: the namespace URI and a NUL byte.
    const HEADER: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";

    /// Extended-part segment header, followed by the GUID (32 hex bytes), the full length of the
    /// extended part and the piece offset, each length and offset four bytes, big-endian.
    const EXTENSION_HEADER: &[u8] = b"http://ns.adobe.com/xmp/extension/\0";
    const EXTENSION_PREAMBLE: usize = 32 + 4 + 4;

    /// Longest packet in one segment: the two-byte segment length includes itself and the header.
    const STANDARD_LIMIT: usize = 0xFFFF - 2 - HEADER.len();

    /// Extended-part piece per segment. The specification advises "about 65400" and requires
    /// readers to accept any size; the maximum is 65458.
    const EXTENSION_CHUNK: usize = 65400;

    pub(super) fn read_packet(path: &str) -> Option<String> {
        match scan(path, Extent::FirstPacket) {
            Embedded::Packet(packet) | Embedded::Partial(packet) => Some(packet),
            Embedded::Absent | Embedded::Unreadable => None,
        }
    }

    /// A standard part that is not UTF-8 is unreadable: the writer still drops its segment. A
    /// stored part the packet does not include leaves it partial.
    pub(super) fn read_for_edit(path: &str) -> Embedded {
        scan(path, Extent::WholeHead)
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Extent {
        /// Up to the packet to display.
        FirstPacket,
        /// Up to the pixels, as the writer drops every standard part it meets.
        WholeHead,
    }

    /// Streaming read, as every gallery tile asks for the packet. Extended pieces are collected up
    /// to the scan start because segment order is not fixed; an incomplete one is not merged.
    fn scan(path: &str, extent: Extent) -> Embedded {
        let Some(mut reader) = crate::jpeg_segments::open(path) else {
            return Embedded::Absent;
        };
        let mut standard: Option<String> = None;
        let mut ambiguous = false;
        let mut pieces = Pieces::default();
        while let Some((marker, length)) = crate::jpeg_segments::next_segment(&mut reader) {
            if marker != 0xE1 || length <= HEADER.len() {
                if reader.seek_relative(length as i64).is_err() {
                    break;
                }
                continue;
            }
            let mut payload = vec![0u8; length];
            // The writer copies a segment overrunning the file verbatim.
            if reader.read_exact(&mut payload).is_err() {
                break;
            }
            if let Some(packet) = payload.strip_prefix(HEADER) {
                match (&standard, std::str::from_utf8(packet)) {
                    (None, Err(_)) => return Embedded::Unreadable,
                    (None, Ok(packet)) => {
                        if extent == Extent::FirstPacket
                            && !packet.contains(extended::HAS_EXTENDED_XMP)
                        {
                            return Embedded::Packet(packet.to_string());
                        }
                        standard = Some(packet.to_string());
                    }
                    (Some(first), _) => ambiguous |= first.as_bytes() != packet,
                }
            } else if let Some(piece) = payload.strip_prefix(EXTENSION_HEADER) {
                pieces.add(piece);
            }
        }
        let Some(standard) = standard else {
            return Embedded::Absent;
        };
        let (packet, complete) = with_extended_part(standard, &mut pieces);
        if complete && !(ambiguous && extent == Extent::WholeHead) {
            Embedded::Packet(packet)
        } else {
            Embedded::Partial(packet)
        }
    }

    /// The packet with its extended part merged in and whether nothing stored is left out.
    fn with_extended_part(standard: String, pieces: &mut Pieces) -> (String, bool) {
        // An extended part referenced but never stored has nothing to lose.
        let Some(guid) = extended::guid(&standard).filter(|guid| pieces.holds(guid.as_bytes()))
        else {
            return (standard, true);
        };
        let merged = pieces
            .assemble(guid.as_bytes())
            .and_then(|extended| extended::merge(&standard, &extended));
        match merged {
            Some(merged) => (merged, true),
            None => (standard, false),
        }
    }

    /// Extended-part pieces by GUID; which one is needed is known only from the standard part,
    /// which may come after them.
    #[derive(Default)]
    struct Pieces {
        found: HashMap<Vec<u8>, Extension>,
        bytes: usize,
        /// GUIDs with pieces skipped for the read limit.
        dropped: HashSet<Vec<u8>>,
    }

    /// Declared extended-part length and its pieces with offsets.
    struct Extension {
        length: usize,
        parts: Vec<(usize, Vec<u8>)>,
    }

    impl Pieces {
        fn add(&mut self, piece: &[u8]) {
            let Some((preamble, data)) = piece.split_at_checked(EXTENSION_PREAMBLE) else {
                return;
            };
            let (guid, numbers) = preamble.split_at(32);
            let number = |at: usize| {
                u32::from_be_bytes([
                    numbers[at],
                    numbers[at + 1],
                    numbers[at + 2],
                    numbers[at + 3],
                ]) as usize
            };
            let (length, offset) = (number(0), number(4));
            if length > MAX_PACKET_BYTES || self.bytes + data.len() > MAX_PACKET_BYTES {
                self.dropped.insert(guid.to_vec());
                return;
            }
            self.bytes += data.len();
            self.found
                .entry(guid.to_vec())
                .or_insert_with(|| Extension {
                    length,
                    parts: Vec::new(),
                })
                .parts
                .push((offset, data.to_vec()));
        }

        /// Whether the file stores any piece of this extended part, read or skipped.
        fn holds(&self, guid: &[u8]) -> bool {
            self.found.contains_key(guid) || self.dropped.contains(guid)
        }

        /// The whole extended part if its pieces cover the declared length end to end, with no
        /// gaps or overlaps.
        fn assemble(&mut self, guid: &[u8]) -> Option<String> {
            let Extension { length, mut parts } = self.found.remove(guid)?;
            parts.sort_by_key(|(offset, _)| *offset);
            let mut whole = Vec::with_capacity(length);
            for (offset, data) in parts {
                if offset != whole.len() {
                    return None;
                }
                whole.extend_from_slice(&data);
            }
            (whole.len() == length)
                .then_some(whole)
                .and_then(|whole| String::from_utf8(whole).ok())
        }
    }

    /// Replaces the packet (`None` removes it) and drops the old extended part. Segments are
    /// parsed as in [`crate::jpeg_segments::in_memory`]; the rest is copied verbatim.
    pub(super) fn write_with_packet(
        input: &mut dyn BufRead,
        _length: u64,
        packet: Option<&str>,
        out: &mut dyn Write,
    ) -> CommandResult<()> {
        let unwritten = write_head(input, packet, out)?;
        write_image_bytes(out, &unwritten)?;
        copy_rest(input, out)
    }

    /// The part of [`write_with_packet`] up to where segment parsing stopped. Returns the bytes
    /// read but not written; `input` sits right after them and the caller copies the rest.
    pub(super) fn write_head(
        input: &mut dyn BufRead,
        packet: Option<&str>,
        out: &mut dyn Write,
    ) -> CommandResult<Vec<u8>> {
        let mut start = Vec::with_capacity(2);
        if !read_into(input, 2, &mut start)? || start != [0xFF, 0xD8] {
            return Err(CommandError::new(
                ErrorCode::DecodeFailed,
                "Not a JPEG file",
            ));
        }
        let segments = packet.map(segments).transpose()?.unwrap_or_default();

        write_image_bytes(out, &start)?;

        let mut inserted = packet.is_none();
        // Read but not yet written: the gap before a segment and its header (`FF`, marker, length).
        let mut pending: Vec<u8> = Vec::new();
        let mut payload: Vec<u8> = Vec::new();

        loop {
            if !read_into(input, 1, &mut pending)? || pending.last() != Some(&0xFF) {
                break;
            }
            let marker = loop {
                if !read_into(input, 1, &mut pending)? {
                    break None;
                }
                if pending.last() != Some(&0xFF) {
                    break pending.last().copied();
                }
            };
            let Some(marker) = marker else {
                break;
            };
            if (0xD0..=0xD9).contains(&marker) {
                continue;
            }
            if !read_into(input, 2, &mut pending)? {
                break;
            }
            let header_start = pending.len() - 4;
            let length = usize::from(u16::from_be_bytes([
                pending[header_start + 2],
                pending[header_start + 3],
            ]));
            if marker == 0xDA || length < 2 {
                break;
            }
            payload.clear();
            if !read_into(input, length - 2, &mut payload)? {
                pending.append(&mut payload);
                break;
            }

            write_image_bytes(out, &pending[..header_start])?;

            // Inserted after the leading APP0/APP1 (after EXIF, as the XMP specification requires).
            if !inserted && !matches!(marker, 0xE0 | 0xE1) {
                write_image_bytes(out, &segments)?;
                inserted = true;
            }

            let is_xmp = marker == 0xE1
                && (payload.starts_with(HEADER) || payload.starts_with(EXTENSION_HEADER));
            if !is_xmp {
                write_image_bytes(out, &pending[header_start..])?;
                write_image_bytes(out, &payload)?;
            }
            pending.clear();
        }

        if !inserted {
            write_image_bytes(out, &segments)?;
        }
        Ok(pending)
    }

    fn too_large() -> CommandError {
        CommandError::new(
            ErrorCode::ExifWriteFailed,
            "XMP packet does not fit a JPEG segment",
        )
    }

    /// Whether [`Pieces`] would accept the extended part the packet is written with.
    pub(super) fn is_readable_size(packet: &str) -> CommandResult<bool> {
        if packet.len() <= STANDARD_LIMIT {
            return Ok(true);
        }
        let split = extended::split(packet, STANDARD_LIMIT).ok_or_else(too_large)?;
        Ok(split
            .extended
            .is_none_or(|(extended, _)| extended.len() <= MAX_PACKET_BYTES))
    }

    /// Packet segments: one if the packet fits, else the standard part followed by extended
    /// segments ([`extended::split`]).
    fn segments(packet: &str) -> CommandResult<Vec<u8>> {
        let mut out = Vec::new();
        if packet.is_empty() {
            return Ok(out);
        }
        if packet.len() <= STANDARD_LIMIT {
            push_segment(&mut out, &[HEADER, packet.as_bytes()]);
            return Ok(out);
        }
        let split = extended::split(packet, STANDARD_LIMIT).ok_or_else(too_large)?;
        push_segment(&mut out, &[HEADER, split.standard.as_bytes()]);
        if let Some((extended, guid)) = split.extended {
            let length = u32::try_from(extended.len()).map_err(|_| too_large())?;
            for (index, chunk) in extended.as_bytes().chunks(EXTENSION_CHUNK).enumerate() {
                let offset = (index * EXTENSION_CHUNK) as u32;
                push_segment(
                    &mut out,
                    &[
                        EXTENSION_HEADER,
                        guid.as_bytes(),
                        &length.to_be_bytes(),
                        &offset.to_be_bytes(),
                        chunk,
                    ],
                );
            }
        }
        Ok(out)
    }

    /// An `APP1` segment from parts whose total length the caller has checked.
    fn push_segment(out: &mut Vec<u8>, parts: &[&[u8]]) {
        let length: usize = 2 + parts.iter().map(|part| part.len()).sum::<usize>();
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&(length as u16).to_be_bytes());
        for part in parts {
            out.extend_from_slice(part);
        }
    }
}

/// `iTXt` chunk with XMP inside a PNG.
mod png {
    use super::*;

    pub(super) const KEYWORD_NAME: &str = "XML:com.adobe.xmp";
    /// [`KEYWORD_NAME`] with its NUL separator.
    const KEYWORD: &[u8] = b"XML:com.adobe.xmp\0";
    /// Compression flag, compression method, language and translated keyword: four zeros, so the
    /// packet text is uncompressed and has no language.
    const TEXT_PREFIX: &[u8] = &[0, 0, 0, 0];
    /// Longest chunk read: a packet of [`MAX_PACKET_BYTES`] with its keyword and prefix.
    const MAX_CHUNK_BYTES: usize = MAX_PACKET_BYTES + KEYWORD.len() + TEXT_PREFIX.len();

    /// Streaming read as for JPEG; the packet precedes the pixels.
    pub(super) fn read_packet(path: &str) -> Option<String> {
        let mut reader = BufReader::new(File::open(path).ok()?);
        if !png_chunks::read_signature(&mut reader) {
            return None;
        }

        loop {
            let chunk = png_chunks::next_header(&mut reader)?;

            // Readers stop at the first `IDAT`, and `IEND` ends the file; no packet can follow.
            if &chunk.kind == b"IDAT" || &chunk.kind == b"IEND" {
                return None;
            }

            let length = chunk.length as usize;
            if &chunk.kind == b"iTXt" && length <= MAX_CHUNK_BYTES {
                let mut payload = vec![0u8; length];
                reader.read_exact(&mut payload).ok()?;
                if let Some(text) = payload
                    .strip_prefix(KEYWORD)
                    .and_then(|rest| rest.strip_prefix(TEXT_PREFIX))
                {
                    return String::from_utf8(text.to_vec()).ok();
                }
                png_chunks::skip_rest(&mut reader, 0).ok()?;
            } else {
                png_chunks::skip_rest(&mut reader, chunk.length).ok()?;
            }
        }
    }

    /// The packet [`write_with_packet`] would drop, matched by keyword alone as it does. A second
    /// packet, one over the read limit or one not stored as plain UTF-8 text is unreadable.
    pub(super) fn read_for_edit(path: &str) -> CommandResult<Embedded> {
        let (mut reader, length) = open_source(path)?;
        if !png_chunks::read_signature(&mut reader) {
            return Ok(Embedded::Absent);
        }

        let mut found = Embedded::Absent;
        let mut position = png_chunks::SIGNATURE.len() as u64;
        while let Some(chunk) = png_chunks::next_header(&mut reader) {
            let end = position + 8 + u64::from(chunk.length) + 4;
            // The writer copies a chunk overrunning the file verbatim, so it keeps such a packet.
            if end > length {
                break;
            }
            position = end;

            let mut consumed = 0;
            if &chunk.kind == b"iTXt" && chunk.length as usize >= KEYWORD.len() {
                let mut keyword = [0u8; KEYWORD.len()];
                reader
                    .read_exact(&mut keyword)
                    .context("Failed to read image")?;
                consumed = KEYWORD.len() as u32;
                if keyword == KEYWORD {
                    let length = chunk.length as usize;
                    if !matches!(found, Embedded::Absent) || length > MAX_CHUNK_BYTES {
                        return Ok(Embedded::Unreadable);
                    }
                    let mut payload = vec![0u8; length - KEYWORD.len()];
                    reader
                        .read_exact(&mut payload)
                        .context("Failed to read image")?;
                    consumed = chunk.length;
                    found = match payload
                        .strip_prefix(TEXT_PREFIX)
                        .map(|text| String::from_utf8(text.to_vec()))
                    {
                        Some(Ok(packet)) => Embedded::Packet(packet),
                        Some(Err(_)) | None => return Ok(Embedded::Unreadable),
                    };
                }
            }
            png_chunks::skip_rest(&mut reader, chunk.length - consumed)
                .context("Failed to read image")?;
        }
        Ok(found)
    }

    /// Replaces the packet (`None` removes it). Chunks are walked to the file end so an old packet
    /// after `IDAT` does not survive. A chunk overrunning `length` starts a tail copied verbatim.
    pub(super) fn write_with_packet(
        input: &mut dyn BufRead,
        length: u64,
        packet: Option<&str>,
        out: &mut dyn Write,
    ) -> CommandResult<()> {
        let mut signature = Vec::with_capacity(png_chunks::SIGNATURE.len());
        if !read_into(input, png_chunks::SIGNATURE.len(), &mut signature)?
            || signature != png_chunks::SIGNATURE
        {
            return Err(CommandError::new(ErrorCode::DecodeFailed, "Not a PNG file"));
        }
        write_image_bytes(out, &signature)?;

        let mut inserted = packet.is_none();
        let mut position = signature.len() as u64;
        // Chunk header plus just enough payload to recognize our packet by its keyword.
        let mut head: Vec<u8> = Vec::new();

        loop {
            head.clear();
            if !read_into(input, 8, &mut head)? {
                break;
            }
            let kind = [head[4], head[5], head[6], head[7]];
            let payload_length =
                u64::from(u32::from_be_bytes([head[0], head[1], head[2], head[3]]));
            let end = position + 8 + payload_length + 4;
            if end > length {
                break;
            }
            position = end;

            if !inserted && (&kind == b"IDAT" || &kind == b"IEND") {
                append_chunk(out, packet.unwrap_or_default())?;
                inserted = true;
            }

            let mut rest = payload_length + 4;
            if &kind == b"iTXt" && payload_length >= KEYWORD.len() as u64 {
                if !read_into(input, KEYWORD.len(), &mut head)? {
                    return Err(CommandError::new(
                        ErrorCode::Internal,
                        "Image changed while it was being rewritten",
                    ));
                }
                rest -= KEYWORD.len() as u64;
                if head.ends_with(KEYWORD) {
                    copy_exact(input, rest, &mut std::io::sink())?;
                    continue;
                }
            }
            write_image_bytes(out, &head)?;
            copy_exact(input, rest, out)?;
        }

        if !inserted {
            append_chunk(out, packet.unwrap_or_default())?;
        }
        write_image_bytes(out, &head)?;
        copy_rest(input, out)
    }

    /// An `iTXt` chunk with the packet. Length and CRC are computed per part to avoid another
    /// copy of the packet.
    fn append_chunk(out: &mut dyn Write, packet: &str) -> CommandResult<()> {
        if packet.is_empty() {
            return Ok(());
        }
        let parts: [&[u8]; 3] = [KEYWORD, TEXT_PREFIX, packet.as_bytes()];
        let length = u32::try_from(parts.iter().map(|part| part.len()).sum::<usize>())
            .map_err(|_| CommandError::new(ErrorCode::EncodeFailed, "XMP packet is too large"))?;

        let mut crc = crc32fast::Hasher::new();
        crc.update(b"iTXt");
        write_image_bytes(out, &length.to_be_bytes())?;
        write_image_bytes(out, b"iTXt")?;
        for part in parts {
            crc.update(part);
            write_image_bytes(out, part)?;
        }
        write_image_bytes(out, &crc.finalize().to_be_bytes())
    }
}

/// Publishes a rewritten file atomically, keeping the original's times, which the rename would
/// replace with the temporary copy's.
fn publish(
    edit: &FileEdit,
    write: impl FnOnce(&mut BufWriter<File>) -> CommandResult<()>,
) -> CommandResult<()> {
    let file_path = Path::new(edit.path());
    let times = crate::commands::exif::file_times(file_path);

    edit.publishing();
    write_file_atomic(file_path, Durability::Synced, write)?;

    if let Some(times) = times {
        crate::commands::exif::restore_file_times(edit, times);
    }
    Ok(())
}

/// Packets shared with tests of code that carries a packet along with pixels.
#[cfg(test)]
pub(crate) mod fixtures {
    /// Number of events in the edit history of [`oversized_packet`].
    pub(crate) const HISTORY_EVENTS: usize = 800;

    /// A Lightroom-style packet three times a JPEG segment: Camera Raw settings, a thumbnail and
    /// histories that belong in the extended part. The title and rating belong in the standard one.
    pub(crate) fn oversized_packet() -> String {
        let history: String = (0..HISTORY_EVENTS)
            .map(|index| {
                format!(
                    "<rdf:li stEvt:action=\"saved\" stEvt:instanceID=\"xmp.iid:{index:032}\" \
stEvt:when=\"2024-05-06T07:08:09+03:00\" \
stEvt:softwareAgent=\"Adobe Photoshop Lightroom Classic 13.0 (Windows)\" stEvt:changed=\"/metadata\"/>\n"
                )
            })
            .collect();
        let thumbnail = "QUJD".repeat(7_500);
        format!(
            "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"Adobe XMP Core 7.0\">\n\
 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
  <rdf:Description rdf:about=\"\"\n\
    xmlns:dc=\"http://purl.org/dc/elements/1.1/\"\n\
    xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"\n\
    xmlns:xmpGImg=\"http://ns.adobe.com/xap/1.0/g/img/\"\n\
    xmlns:photoshop=\"http://ns.adobe.com/photoshop/1.0/\"\n\
    xmlns:xmpMM=\"http://ns.adobe.com/xap/1.0/mm/\"\n\
    xmlns:stEvt=\"http://ns.adobe.com/xap/1.0/sType/ResourceEvent#\"\n\
    xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"\n\
   crs:Version=\"16.0\" crs:Exposure2012=\"+0.50\" xmp:Rating=\"4\">\n\
   <dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Закат</rdf:li></rdf:Alt></dc:title>\n\
   <xmp:Thumbnails><rdf:Alt><rdf:li rdf:parseType=\"Resource\">\
<xmpGImg:image>{thumbnail}</xmpGImg:image></rdf:li></rdf:Alt></xmp:Thumbnails>\n\
   <photoshop:History>{}</photoshop:History>\n\
   <xmpMM:History><rdf:Seq>\n{history}</rdf:Seq></xmpMM:History>\n\
  </rdf:Description>\n\
 </rdf:RDF>\n\
</x:xmpmeta>\n\
{}<?xpacket end=\"w\"?>",
            "2024-05-06 Кадрирование, экспозиция +0.5. ".repeat(200),
            " ".repeat(2048)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DC: &str = "http://purl.org/dc/elements/1.1/";
    const XMP: &str = "http://ns.adobe.com/xap/1.0/";

    const TITLE: Property = Property {
        qname: "dc:title",
        namespace: DC,
    };
    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: DC,
    };
    const RATING: Property = Property {
        qname: "xmp:Rating",
        namespace: XMP,
    };

    const DESCRIPTION: Property = Property {
        qname: "dc:description",
        namespace: DC,
    };
    const CREATOR: Property = Property {
        qname: "dc:creator",
        namespace: DC,
    };

    #[test]
    fn a_lost_root_stops_caching_stem_counts_until_its_own_watcher_regains_it() {
        let root = PathBuf::from("C:/photos");
        let mut stems = WatchedStems {
            generation: 2,
            roots: vec![root.clone()],
            recursive: true,
            directories: HashMap::from([(
                crate::utils::path_compare_key(&root),
                StemCell::default(),
            )]),
        };
        let nested = root.join("trip");

        stems.set_root_watched(2, &root, false);
        assert!(!stems.watches(&nested));
        assert!(stems.directories.is_empty(), "stale counts are kept");

        stems.set_root_watched(1, &root, true);
        assert!(
            !stems.watches(&nested),
            "a replaced watcher regained the root"
        );

        stems.set_root_watched(2, &root, true);
        assert!(stems.watches(&nested));
    }

    #[test]
    fn a_replaced_folder_forgets_the_stem_counts_of_its_subfolders() {
        let root = PathBuf::from("C:/photos");
        let folders = ["trip", "trip/raw", "trip-old"].map(|name| root.join(name));
        let mut stems = WatchedStems {
            generation: 1,
            roots: vec![root],
            recursive: true,
            directories: folders
                .iter()
                .map(|folder| (crate::utils::path_compare_key(folder), StemCell::default()))
                .collect(),
        };

        stems.forget_from(&folders[0]);

        let kept: Vec<&String> = stems.directories.keys().collect();
        assert_eq!(kept, [&crate::utils::path_compare_key(&folders[2])]);
    }

    #[test]
    fn both_forms_of_a_value_are_read() {
        let packet = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF \
xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmp:Rating=\"3\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Закат</rdf:li></rdf:Alt></dc:title>\
</rdf:Description></rdf:RDF></x:xmpmeta>";

        let properties = parse(packet);

        assert_eq!(properties.text(RATING), Some("3"));
        assert_eq!(properties.text(TITLE), Some("Закат"));
    }

    #[test]
    fn a_list_keeps_all_of_its_items() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\">\
<dc:subject><rdf:Bag><rdf:li>море</rdf:li><rdf:li>закат</rdf:li></rdf:Bag></dc:subject>\
</rdf:Description></rdf:RDF>";

        assert_eq!(parse(packet).list(SUBJECT), ["море", "закат"]);
    }

    #[test]
    fn patching_replaces_a_value_in_both_forms() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
xmp:Rating=\"1\"><dc:title><rdf:Alt><rdf:li>Старый</rdf:li></rdf:Alt></dc:title>\
</rdf:Description></rdf:RDF>";

        let edits = [
            (TITLE, Some(Value::LangAlt("Новый".into()))),
            (RATING, Some(Value::Simple("5".into()))),
        ];
        let (patched, _) = patch(packet, &edits).expect("patch");

        assert!(!patched.contains("Старый"));
        let properties = parse(&patched);
        assert_eq!(properties.text(TITLE), Some("Новый"));
        assert_eq!(properties.text(RATING), Some("5"));
    }

    /// Clearing the field drops the translations too: otherwise one of them would be read back as
    /// the cleared value.
    #[test]
    fn patching_a_language_alternative_keeps_its_translations() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Старый</rdf:li>\
<rdf:li xml:lang=\"en-US\">Sunset &amp; sea</rdf:li><rdf:li xml:lang=\"de\">Abend</rdf:li>\
</rdf:Alt></dc:title></rdf:Description></rdf:RDF>";

        let (patched, _) =
            patch(packet, &[(TITLE, Some(Value::LangAlt("Новый".into())))]).expect("patch");

        assert!(is_well_formed(&patched));
        assert!(!patched.contains("Старый"), "{patched}");
        assert_eq!(
            parse(&patched).list(TITLE),
            ["Новый", "Sunset & sea", "Abend"]
        );
        assert!(patched.contains("xml:lang=\"en-US\""), "{patched}");

        let (cleared, _) = patch(packet, &[(TITLE, None)]).expect("patch");
        assert!(parse(&cleared).list(TITLE).is_empty(), "{cleared}");
    }

    /// A rating write publishes a sidecar or a whole image through a temporary sibling. Neither
    /// the sidecar nor the sibling changes which images share a stem.
    #[test]
    fn only_image_names_change_stem_counts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let image = dir.path().join("IMG_0001.jpg");
        let temp = crate::atomic_write::TempFile::beside(
            &image,
            crate::atomic_write::TempExtension::SameAsDestination,
        )
        .expect("temp file");

        assert!(changes_stem_counts(&image));
        assert!(changes_stem_counts(&dir.path().join("IMG_0001.NEF")));
        assert!(!changes_stem_counts(&dir.path().join("IMG_0001.xmp")));
        assert!(!changes_stem_counts(&dir.path().join("IMG_0001.jpg.xmp")));
        assert!(!changes_stem_counts(temp.path()));
    }

    #[test]
    fn a_self_closing_description_opens_up_for_children() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\"/></rdf:RDF>";

        let edits = [(SUBJECT, Some(Value::Bag(vec!["лес".into()])))];
        let (patched, _) = patch(packet, &edits).expect("patch");

        assert_eq!(parse(&patched).list(SUBJECT), ["лес"]);
    }

    /// Coordinates appear in three forms: attribute, element and nested structure field.
    #[test]
    fn stripping_gps_drops_every_coordinate_and_keeps_the_rest() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:exif=\"http://ns.adobe.com/exif/1.0/\" \
xmp:Rating=\"3\" exif:GPSLatitude=\"31,0.0N\" exif:DateTimeOriginal=\"2024-05-06T07:08:09\">\
<exif:GPSLongitude>35,0.0E</exif:GPSLongitude>\
<Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li Iptc4xmpExt:City=\"Хайфа\" \
exif:GPSAltitude=\"430/100\"/></rdf:Bag></Iptc4xmpExt:LocationCreated>\
</rdf:Description></rdf:RDF>";

        let stripped = without_gps(packet).expect("strip");

        assert!(!stripped.contains("GPS"), "{stripped}");
        assert!(stripped.contains("Хайфа"), "{stripped}");
        let properties = parse(&stripped);
        assert_eq!(properties.text(RATING), Some("3"));
        assert_eq!(
            properties.text(Property {
                qname: "exif:DateTimeOriginal",
                namespace: "http://ns.adobe.com/exif/1.0/",
            }),
            Some("2024-05-06T07:08:09")
        );
    }

    /// Any prefix may name the EXIF namespace, including one declared on a nested element, while
    /// an `exif:` prefix bound to another namespace is not EXIF.
    #[test]
    fn stripping_gps_finds_coordinates_under_any_prefix() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:e=\"http://ns.adobe.com/exif/1.0/\" \
xmlns:exif=\"http://example.com/not-exif/\" e:GPSLatitude=\"31,0.0N\" exif:GPSNote=\"чужое\">\
<e:GPSLongitude>35,0.0E</e:GPSLongitude>\
<Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li xmlns:g=\"http://ns.adobe.com/exif/1.0/\" \
g:GPSAltitude=\"430/100\"><g:GPSAltitudeRef>0</g:GPSAltitudeRef></rdf:li></rdf:Bag>\
</Iptc4xmpExt:LocationCreated></rdf:Description></rdf:RDF>";

        let stripped = without_gps(packet).expect("strip");

        for coordinate in ["31,0.0N", "35,0.0E", "430/100", "GPSAltitudeRef"] {
            assert!(!stripped.contains(coordinate), "{coordinate}: {stripped}");
        }
        assert!(stripped.contains("чужое"), "{stripped}");
        assert!(is_well_formed(&stripped));
    }

    #[test]
    fn stripping_place_names_finds_them_under_any_prefix() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:ps=\"http://ns.adobe.com/photoshop/1.0/\" \
xmlns:ext=\"http://iptc.org/std/Iptc4xmpExt/2008-02-29/\" ps:City=\"Хайфа\" xmp:Rating=\"3\">\
<ext:LocationShown><rdf:Bag><rdf:li ext:Sublocation=\"Порт\"/></rdf:Bag></ext:LocationShown>\
</rdf:Description></rdf:RDF>";

        let stripped = without_place_names(packet).expect("strip");

        assert!(!stripped.contains("Хайфа"), "{stripped}");
        assert!(!stripped.contains("Порт"), "{stripped}");
        assert_eq!(parse(&stripped).text(RATING), Some("3"));
    }

    /// Coordinates outside structures stay (a separate setting handles them) along with the
    /// author's address, which is not the photo's place.
    #[test]
    fn stripping_place_names_drops_every_place_and_keeps_the_rest() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:exif=\"http://ns.adobe.com/exif/1.0/\" \
xmp:Rating=\"3\" photoshop:City=\"Хайфа\" photoshop:State=\"Хоф-ха-Кармель\" \
Iptc4xmpCore:CountryCode=\"ISR\" exif:GPSLatitude=\"31,0.0N\">\
<photoshop:Country>Израиль</photoshop:Country>\
<Iptc4xmpCore:Location>Бахайские сады</Iptc4xmpCore:Location>\
<Iptc4xmpCore:CreatorContactInfo Iptc4xmpCore:CiAdrCity=\"Тель-Авив\"/>\
<Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li Iptc4xmpExt:Sublocation=\"Порт\" \
exif:GPSAltitude=\"430/100\"/></rdf:Bag></Iptc4xmpExt:LocationCreated>\
<Iptc4xmpExt:LocationShown><rdf:Bag><rdf:li><Iptc4xmpExt:WorldRegion>Азия\
</Iptc4xmpExt:WorldRegion></rdf:li></rdf:Bag></Iptc4xmpExt:LocationShown>\
</rdf:Description></rdf:RDF>";

        let stripped = without_place_names(packet).expect("strip");

        for place in [
            "Хайфа",
            "Хоф-ха-Кармель",
            "ISR",
            "Израиль",
            "Бахайские сады",
            "Порт",
            "430/100",
            "Азия",
        ] {
            assert!(!stripped.contains(place), "{place}: {stripped}");
        }
        assert!(stripped.contains("Тель-Авив"), "{stripped}");
        let properties = parse(&stripped);
        assert_eq!(properties.text(RATING), Some("3"));
        assert_eq!(
            properties.text(Property {
                qname: "exif:GPSLatitude",
                namespace: "http://ns.adobe.com/exif/1.0/",
            }),
            Some("31,0.0N")
        );
    }

    /// A property is one by namespace and local name, so a rating under another prefix is the
    /// same rating. Added properties keep the namespaces their packet declared.
    #[test]
    fn merging_keeps_primary_values_and_adds_what_only_the_secondary_has() {
        let primary = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmp:Rating=\"5\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Закат</rdf:li></rdf:Alt></dc:title>\
</rdf:Description></rdf:RDF></x:xmpmeta>";
        let secondary = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\" \
xmlns:ps=\"http://ns.adobe.com/photoshop/1.0/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:ap=\"http://ns.adobe.com/xap/1.0/\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" ap:Rating=\"1\" ap:Label='Say \"hi\"'>\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Old</rdf:li></rdf:Alt></dc:title>\
<ps:Credit>Studio &amp; Co</ps:Credit>\
</rdf:Description></rdf:RDF></x:xmpmeta>";

        let merged = merged(primary, secondary);

        assert!(!merged.contains("ap:Rating"), "{merged}");
        assert!(!merged.contains("Old"), "{merged}");
        let properties = parse(&merged);
        assert_eq!(properties.text(RATING), Some("5"));
        assert_eq!(
            properties.text(Property {
                qname: "ap:Label",
                namespace: "http://ns.adobe.com/xap/1.0/",
            }),
            Some("Say \"hi\"")
        );
        let keys: Vec<PropertyKey> = TopLevel::of(&merged)
            .expect("well-formed result")
            .descriptions
            .into_iter()
            .flat_map(|description| description.properties)
            .map(|property| property.key)
            .collect();
        assert!(
            keys.contains(&(
                Some("http://ns.adobe.com/photoshop/1.0/".to_string()),
                "Credit".to_string()
            )),
            "{merged}"
        );
        assert_eq!(
            properties.text(Property {
                qname: "ps:Credit",
                namespace: "http://ns.adobe.com/photoshop/1.0/",
            }),
            Some("Studio & Co")
        );
    }

    #[test]
    fn merging_with_a_broken_packet_keeps_the_primary() {
        let primary = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" xmp:Rating=\"5\"/>\
</rdf:RDF>";

        assert_eq!(merged(primary, "<rdf:RDF><rdf:Description>"), primary);
        assert_eq!(merged(primary, "not xml at all"), primary);
    }

    #[test]
    fn patching_keeps_foreign_properties() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
dc:creator=\"Автор\"><dc:description><rdf:Alt><rdf:li>Подпись</rdf:li></rdf:Alt>\
</dc:description></rdf:Description></rdf:RDF>";

        let edits = [(TITLE, Some(Value::LangAlt("Заголовок".into())))];
        let (patched, other_content) = patch(packet, &edits).expect("patch");

        assert!(other_content, "a foreign author is content, not skeleton");
        let properties = parse(&patched);
        assert_eq!(
            properties.text(Property {
                qname: "dc:creator",
                namespace: DC
            }),
            Some("Автор")
        );
        assert_eq!(
            properties.text(Property {
                qname: "dc:description",
                namespace: DC
            }),
            Some("Подпись")
        );
    }

    #[test]
    fn clearing_our_own_packet_drops_it() {
        let packet = new_packet(&[(TITLE, Some(Value::LangAlt("Заголовок".into())))]);

        assert_eq!(
            patched_packet(Some(&packet), &[(TITLE, None)]).expect("patch"),
            None
        );
    }

    #[test]
    fn clearing_leaves_a_foreign_packet_alone() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
dc:creator=\"Автор\"/></rdf:RDF>";

        let patched = patched_packet(Some(packet), &[(TITLE, None)])
            .expect("patch")
            .expect("packet stays");

        assert_eq!(
            parse(&patched).text(Property {
                qname: "dc:creator",
                namespace: DC
            }),
            Some("Автор")
        );
    }

    #[test]
    fn special_characters_survive_a_round_trip() {
        let tricky = "<b>«ёж» & \"кот\"</b>";
        let packet = new_packet(&[
            (RATING, Some(Value::Simple(tricky.into()))),
            (TITLE, Some(Value::LangAlt(tricky.into()))),
        ]);

        let properties = parse(&packet);
        assert_eq!(properties.text(RATING), Some(tricky));
        assert_eq!(properties.text(TITLE), Some(tricky));
    }

    /// Whether the packet parses to the end; quick-xml itself flags a mismatched closing tag.
    fn is_well_formed(packet: &str) -> bool {
        let mut reader = quick_xml::Reader::from_str(packet);
        loop {
            match reader.read_event() {
                Ok(quick_xml::events::Event::Eof) => return true,
                Ok(_) => {}
                Err(_) => return false,
            }
        }
    }

    /// Name of the element containing the first element called `name`.
    fn parent_of(packet: &str, name: &str) -> Option<String> {
        use quick_xml::events::Event;

        let mut reader = quick_xml::Reader::from_str(packet);
        let mut open: Vec<String> = Vec::new();
        loop {
            let event = reader.read_event().ok()?;
            let start = matches!(event, Event::Start(_));
            match &event {
                Event::Start(element) | Event::Empty(element) => {
                    let current = element.name().as_ref().to_string();
                    if current == name {
                        return open.last().cloned();
                    }
                    if start {
                        open.push(current);
                    }
                }
                Event::End(_) => {
                    open.pop();
                }
                Event::Eof => return None,
                _ => {}
            }
        }
    }

    #[test]
    fn a_nested_structure_flattens_into_the_property_that_holds_it() {
        const LOCATION: Property = Property {
            qname: "Iptc4xmpExt:LocationCreated",
            namespace: DC,
        };
        const CITY: Property = Property {
            qname: "Iptc4xmpExt:City",
            namespace: DC,
        };

        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\"><Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li>\
<Iptc4xmpExt:City>Москва</Iptc4xmpExt:City></rdf:li></rdf:Bag>\
</Iptc4xmpExt:LocationCreated></rdf:Description></rdf:RDF>";

        let properties = parse(packet);

        assert_eq!(properties.list(LOCATION), ["Москва"]);
        assert!(properties.list(CITY).is_empty());
    }

    #[test]
    fn skeleton_attributes_are_not_properties() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xml:lang=\"ru\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" dc:creator=\"Автор\"/></rdf:RDF>";

        let properties = parse(packet);

        assert_eq!(properties.text(CREATOR), Some("Автор"));
        for qname in ["rdf:about", "xml:lang", "xmlns:dc"] {
            assert!(
                properties
                    .list(Property {
                        qname,
                        namespace: DC
                    })
                    .is_empty(),
                "{qname} is part of the record skeleton"
            );
        }
    }

    #[test]
    fn an_old_value_is_dropped_with_all_of_its_items() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\
<dc:subject><rdf:Bag><rdf:li>старое</rdf:li><rdf:li>прежнее</rdf:li></rdf:Bag></dc:subject>\
<dc:description><rdf:Alt><rdf:li>Подпись</rdf:li></rdf:Alt></dc:description>\
</rdf:Description></rdf:RDF>";

        let edits = [(SUBJECT, Some(Value::Bag(vec!["новое".into()])))];
        let (patched, _) = patch(packet, &edits).expect("patch");

        assert!(
            !patched.contains("старое"),
            "the first old value is removed"
        );
        assert!(!patched.contains("прежнее"), "and the second one too");
        assert!(is_well_formed(&patched));
        let properties = parse(&patched);
        assert_eq!(properties.list(SUBJECT), ["новое"]);
        assert_eq!(
            properties.text(DESCRIPTION),
            Some("Подпись"),
            "content after the removed value must survive"
        );
    }

    #[test]
    fn a_namespace_is_declared_once_and_only_when_missing() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\"/></rdf:RDF>";

        let edits = [
            (TITLE, Some(Value::LangAlt("Заголовок".into()))),
            (RATING, Some(Value::Simple("5".into()))),
        ];
        let (patched, _) = patch(packet, &edits).expect("patch");

        assert_eq!(patched.matches("xmlns:dc=").count(), 1);
        assert_eq!(patched.matches("xmlns:xmp=").count(), 1);
        assert!(is_well_formed(&patched));
    }

    #[test]
    fn a_value_is_written_inside_the_record() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\"/></rdf:RDF>";

        let edits = [(SUBJECT, Some(Value::Bag(vec!["лес".into()])))];
        let (patched, _) = patch(packet, &edits).expect("patch");

        assert_eq!(
            parent_of(&patched, "dc:subject").as_deref(),
            Some("rdf:Description")
        );
        assert!(is_well_formed(&patched));
    }

    #[test]
    fn a_record_with_a_body_is_not_closed_twice() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\
<dc:description><rdf:Alt><rdf:li>Подпись</rdf:li></rdf:Alt></dc:description>\
</rdf:Description></rdf:RDF>";

        let edits = [(SUBJECT, Some(Value::Bag(vec!["лес".into()])))];
        let (patched, _) = patch(packet, &edits).expect("patch");

        assert!(is_well_formed(&patched));
        let properties = parse(&patched);
        assert_eq!(properties.list(SUBJECT), ["лес"]);
        assert_eq!(properties.text(DESCRIPTION), Some("Подпись"));
    }

    #[test]
    fn an_edit_refuses_a_packet_cut_short() {
        let whole = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
xmp:Rating=\"2\"><dc:subject><rdf:Bag><rdf:li>обрыв";
        let after_the_record_opens = &whole[..whole.find("<dc:subject>").expect("subject")];

        for packet in [whole, after_the_record_opens] {
            for edits in [
                [(SUBJECT, Some(Value::Bag(vec!["новое".into()])))],
                [(RATING, None)],
            ] {
                assert_eq!(
                    patched_packet(Some(packet), &edits).map_err(|error| error.code()),
                    Err(ErrorCode::ExifReadFailed),
                    "{packet}"
                );
            }
        }
    }

    #[test]
    fn a_wrapper_without_a_record_counts_as_no_packet() {
        let edits = [(RATING, Some(Value::Simple("5".into())))];
        for blank in [
            "",
            "\0\0",
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF \
xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"/></x:xmpmeta>",
        ] {
            assert_eq!(
                patched_packet(Some(blank), &edits).expect("patch"),
                Some(new_packet(&edits)),
                "{blank:?}"
            );
        }
    }

    /// The original of a derived photo has its own rating and title, which are not the photo's.
    #[test]
    fn a_nested_resource_keeps_its_properties_and_does_not_lend_them() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
xmlns:xmpMM=\"http://ns.adobe.com/xap/1.0/mm/\">\
<xmpMM:DerivedFrom><rdf:Description xmp:Rating=\"2\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"de\">Abend</rdf:li></rdf:Alt></dc:title>\
</rdf:Description></xmpMM:DerivedFrom><xmp:Rating>4</xmp:Rating></rdf:Description></rdf:RDF>";
        assert_eq!(parse(packet).list(RATING), ["4"]);

        let (rated, _) = patch(
            packet,
            &[
                (RATING, Some(Value::Simple("5".into()))),
                (TITLE, Some(Value::LangAlt("Закат".into()))),
            ],
        )
        .expect("patch");
        let (cleared, _) = patch(packet, &[(RATING, None)]).expect("patch");

        assert_eq!(parse(&rated).list(RATING), ["5"]);
        assert_eq!(parse(&rated).list(TITLE), ["Закат"]);
        assert!(parse(&cleared).list(RATING).is_empty(), "{cleared}");
        for patched in [&rated, &cleared] {
            assert!(
                patched.contains("<rdf:Description xmp:Rating=\"2\">"),
                "{patched}"
            );
            assert!(patched.contains("Abend"), "{patched}");
        }
    }

    #[test]
    fn an_edit_matches_properties_by_namespace_not_by_prefix() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"urn:other\" \
xmlns:a=\"http://ns.adobe.com/xap/1.0/\" xmp:Rating=\"7\" a:Rating=\"3\"/></rdf:RDF>";
        let foreign = Property {
            qname: "xmp:Rating",
            namespace: "urn:other",
        };
        assert_eq!(parse(packet).list(RATING), ["3"]);

        let (patched, _) =
            patch(packet, &[(RATING, Some(Value::Simple("5".into())))]).expect("patch");

        assert!(is_well_formed(&patched));
        assert!(!patched.contains("a:Rating"), "{patched}");
        assert_eq!(parse(&patched).list(RATING), ["5"], "{patched}");
        assert_eq!(parse(&patched).list(foreign), ["7"], "{patched}");
    }

    #[test]
    fn a_translation_in_cdata_survives_an_edit() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\"><![CDATA[Alt & neu]]></rdf:li>\
<rdf:li xml:lang=\"de\">Abend &amp; <![CDATA[<Meer>]]></rdf:li></rdf:Alt></dc:title>\
</rdf:Description></rdf:RDF>";
        assert_eq!(parse(packet).list(TITLE), ["Alt & neu", "Abend & <Meer>"]);

        let (patched, _) =
            patch(packet, &[(TITLE, Some(Value::LangAlt("Закат".into())))]).expect("patch");

        assert_eq!(parse(&patched).list(TITLE), ["Закат", "Abend & <Meer>"]);
    }

    #[test]
    fn a_value_in_single_quotes_stays_well_formed() {
        let packet = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
dc:creator='The \"Pier\" studio'/></rdf:RDF>";

        let (patched, _) =
            patch(packet, &[(RATING, Some(Value::Simple("5".into())))]).expect("patch");

        let properties = parse(&patched);
        assert_eq!(properties.text(CREATOR), Some("The \"Pier\" studio"));
        assert_eq!(properties.text(RATING), Some("5"));
    }

    #[test]
    fn a_new_packet_declares_each_namespace_once() {
        let packet = new_packet(&[
            (TITLE, Some(Value::LangAlt("Заголовок".into()))),
            (SUBJECT, Some(Value::Bag(vec!["лес".into()]))),
            (RATING, Some(Value::Simple("5".into()))),
        ]);

        assert_eq!(packet.matches("xmlns:dc=").count(), 1);
        assert_eq!(packet.matches("xmlns:xmp=").count(), 1);
        assert!(is_well_formed(&packet));
    }

    #[test]
    fn our_own_packet_survives_a_value_that_is_still_set() {
        let packet = new_packet(&[(TITLE, Some(Value::LangAlt("Заголовок".into())))]);

        let patched = patched_packet(
            Some(&packet),
            &[(TITLE, Some(Value::LangAlt("Новый".into())))],
        )
        .expect("patch")
        .expect("the packet remains");

        assert_eq!(parse(&patched).text(TITLE), Some("Новый"));
    }

    /// A JPEG segment: marker, length including its own two bytes, and payload.
    fn segment(marker: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![0xFF, marker];
        out.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    /// Spelled out separately from the module's own header so the test does not repeat the code.
    const XMP_SEGMENT_HEADER: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";

    /// A JPEG with everything seen before pixels: JFIF `APP0`, fill bytes between segments, a
    /// comment, the scan start with compressed data, and the end marker.
    fn jpeg_file() -> Vec<u8> {
        let mut out = vec![0xFF, 0xD8];
        out.extend_from_slice(&segment(0xE0, b"JFIF\0\x01\x02\0\0\x01\0\x01\0\0"));
        out.extend_from_slice(&[0xFF, 0xFF]);
        out.extend_from_slice(&segment(0xFE, b"comment long enough to look like a packet"));
        out.extend_from_slice(&segment(0xDA, b"\x01\x01\0\0\0"));
        out.extend_from_slice(&[0x12, 0x34, 0x56, 0x78]);
        out.extend_from_slice(&[0xFF, 0xD9]);
        out
    }

    /// A PNG chunk: length, type, payload and checksum.
    fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut checked = kind.to_vec();
        checked.extend_from_slice(payload);

        let mut out = (payload.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(&checked);
        out.extend_from_slice(&crc32fast::hash(&checked).to_be_bytes());
        out
    }

    const PNG_SIGNATURE: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

    /// A PNG with a header, a foreign text chunk, two pixel chunks and the end chunk.
    fn png_file() -> Vec<u8> {
        let mut out = PNG_SIGNATURE.to_vec();
        out.extend_from_slice(&chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
        out.extend_from_slice(&chunk(
            b"iTXt",
            b"Description\0\0\0\0\0chunk of a foreign program",
        ));
        out.extend_from_slice(&chunk(b"IDAT", &[0x78, 0x9c, 0x63, 0x00]));
        out.extend_from_slice(&chunk(b"IDAT", &[0x01, 0x00, 0x00]));
        out.extend_from_slice(&chunk(b"IEND", &[]));
        out
    }

    /// Each test needs its own `name`, because tests run in parallel.
    fn write_temp(name: &str, bytes: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join("rinva_xmp_test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(name);
        std::fs::write(&path, bytes).expect("write the temporary file");
        path
    }

    fn cleanup(path: &Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(sidecar_path(&path.to_string_lossy()));
    }

    fn sample_packet() -> String {
        new_packet(&[(TITLE, Some(Value::LangAlt("Закат".into())))])
    }

    #[test]
    fn a_packet_goes_inside_the_container_it_belongs_to() {
        let packet = sample_packet();

        for (name, source, inside) in [
            (
                "jpeg.jpg",
                jpeg_file(),
                jpeg::read_packet as fn(&str) -> Option<String>,
            ),
            ("png.png", png_file(), png::read_packet),
        ] {
            let path = write_temp(name, &source);
            let file = path.to_str().expect("path");

            write_packet(&FileEdit::begin(file), Some(&packet)).expect("write the packet");

            assert_eq!(inside(file).as_deref(), Some(packet.as_str()), "{name}");
            assert!(
                !sidecar_path(file).exists(),
                "{name}: no sidecar is needed next to the container"
            );
            cleanup(&path);
        }
    }

    #[test]
    fn writing_and_clearing_leaves_the_file_byte_for_byte_the_same() {
        let packet = sample_packet();
        let mut jpeg_with_tail = jpeg_file();
        // Cameras append their own data after the end marker.
        jpeg_with_tail.extend_from_slice(b"tail");
        let mut png_with_tail = png_file();
        png_with_tail.extend_from_slice(b"tail");

        for (name, source) in [
            ("roundtrip.jpg", jpeg_with_tail),
            ("roundtrip.png", png_with_tail),
        ] {
            let path = write_temp(name, &source);
            let file = path.to_str().expect("path");

            write_packet(&FileEdit::begin(file), Some(&packet)).expect("write the packet");
            let written = std::fs::read(&path).expect("read the file");
            write_packet(&FileEdit::begin(file), None).expect("remove the packet");

            assert!(written.len() > source.len(), "{name}: the packet was added");
            assert_eq!(
                std::fs::read(&path).expect("read the file"),
                source,
                "{name}: removal restored the file to its original form"
            );
            cleanup(&path);
        }
    }

    #[test]
    fn a_single_fill_byte_before_exif_keeps_the_exif_segment_whole() {
        let exif = segment(0xE1, b"Exif\0\0MM\0\x2a\0\0\0\x08");
        let mut source = vec![0xFF, 0xD8, 0xFF];
        source.extend_from_slice(&exif);
        source.extend_from_slice(&jpeg_file()[2..]);

        let written = rewrite_in_memory(&source, Some(&sample_packet()), jpeg::write_with_packet)
            .expect("write the packet");
        let segments: Vec<&[u8]> = crate::jpeg_segments::in_memory(&written)
            .map(|(_, segment)| &written[segment])
            .collect();

        assert_eq!(segments.first(), Some(&exif.as_slice()));
        assert!(
            segments
                .iter()
                .any(|segment| segment[4..].starts_with(XMP_SEGMENT_HEADER)),
            "the packet is written as a separate segment"
        );
        assert_eq!(
            rewrite_in_memory(&written, None, jpeg::write_with_packet).expect("remove the packet"),
            source,
            "removal restored the file to its original form"
        );
    }

    #[test]
    fn a_second_write_replaces_the_packet_instead_of_adding_one() {
        for (name, source, needle) in [
            ("twice.jpg", jpeg_file(), XMP_SEGMENT_HEADER),
            ("twice.png", png_file(), &b"XML:com.adobe.xmp\0"[..]),
        ] {
            let path = write_temp(name, &source);
            let file = path.to_str().expect("path");

            write_packet(&FileEdit::begin(file), Some(&sample_packet())).expect("write the packet");
            write_packet(
                &FileEdit::begin(file),
                Some(&new_packet(&[(
                    TITLE,
                    Some(Value::LangAlt("Рассвет".into())),
                )])),
            )
            .expect("rewrite the packet");

            let data = std::fs::read(&path).expect("read the file");
            let copies = data
                .windows(needle.len())
                .filter(|window| *window == needle)
                .count();

            assert_eq!(copies, 1, "{name}");
            assert_eq!(
                read_packet(file).map(|packet| parse(&packet).text(TITLE).map(str::to_string)),
                Some(Some("Рассвет".to_string())),
                "{name}"
            );
            cleanup(&path);
        }
    }

    #[test]
    fn the_written_png_chunk_carries_a_valid_crc() {
        let packet = fixtures::oversized_packet();
        let written = rewrite_in_memory(&png_file(), Some(&packet), png::write_with_packet)
            .expect("write the packet");

        let chunks: Vec<_> = png_chunks::in_memory(&written).collect();
        assert_eq!(chunks.len(), 6, "exactly one chunk was added");
        for chunk in chunks {
            let crc_start = chunk.whole.end - 4;
            let checked = &written[chunk.whole.start + 4..crc_start];
            let stored = &written[crc_start..chunk.whole.end];
            assert_eq!(
                stored,
                crc32fast::hash(checked).to_be_bytes(),
                "{}",
                String::from_utf8_lossy(&chunk.kind)
            );
        }
        assert_eq!(read_packet_from_png(&written), Some(packet));
    }

    fn read_packet_from_png(bytes: &[u8]) -> Option<String> {
        let path = write_temp("crc.png", bytes);
        let packet = png::read_packet(path.to_str().expect("path"));
        cleanup(&path);
        packet
    }

    #[test]
    fn a_foreign_text_chunk_survives_the_write() {
        let path = write_temp("foreign_chunk.png", &png_file());
        let file = path.to_str().expect("path");

        write_packet(&FileEdit::begin(file), Some(&sample_packet())).expect("write the packet");
        let data = std::fs::read(&path).expect("read the file");

        assert!(
            data.windows(11).any(|window| window == b"Description"),
            "the foreign chunk is still in place"
        );
        cleanup(&path);
    }

    #[test]
    fn the_packet_is_written_before_the_pixels() {
        let path = write_temp("before_pixels.png", &png_file());
        let file = path.to_str().expect("path");

        write_packet(&FileEdit::begin(file), Some(&sample_packet())).expect("write the packet");
        let data = std::fs::read(&path).expect("read the file");
        let position = |needle: &[u8]| {
            data.windows(needle.len())
                .position(|window| window == needle)
                .expect("chunk is found")
        };

        assert!(position(b"XML:com.adobe.xmp\0") < position(b"IDAT"));
        cleanup(&path);
    }

    #[test]
    fn a_packet_after_the_pixels_is_not_read() {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(&chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
        bytes.extend_from_slice(&chunk(b"IDAT", &[0x78, 0x9c, 0x63, 0x00]));
        let mut payload = b"XML:com.adobe.xmp\0".to_vec();
        payload.extend_from_slice(&[0, 0, 0, 0]);
        payload.extend_from_slice(sample_packet().as_bytes());
        bytes.extend_from_slice(&chunk(b"iTXt", &payload));
        bytes.extend_from_slice(&chunk(b"IEND", &[]));

        let path = write_temp("after_pixels.png", &bytes);

        assert_eq!(png::read_packet(path.to_str().expect("path")), None);
        cleanup(&path);
    }

    #[test]
    fn a_rewrite_drops_a_packet_after_the_pixels_and_keeps_a_truncated_tail() {
        let mut payload = b"XML:com.adobe.xmp\0".to_vec();
        payload.extend_from_slice(&[0, 0, 0, 0]);
        payload.extend_from_slice(sample_packet().as_bytes());
        let truncated = &chunk(b"tEXt", b"Comment\0cut short")[..14];

        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(&chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
        bytes.extend_from_slice(&chunk(b"IDAT", &[0x78, 0x9c, 0x63, 0x00]));
        bytes.extend_from_slice(&chunk(b"iTXt", &payload));
        bytes.extend_from_slice(&chunk(b"IEND", &[]));
        bytes.extend_from_slice(truncated);
        let path = write_temp("rewrite_after_pixels.png", &bytes);
        let file = path.to_str().expect("path");

        let title = new_packet(&[(TITLE, Some(Value::LangAlt("Рассвет".into())))]);
        write_packet(&FileEdit::begin(file), Some(&title)).expect("write the packet");
        let data = std::fs::read(&path).expect("read the file");

        let keyword = b"XML:com.adobe.xmp\0";
        let copies = data
            .windows(keyword.len())
            .filter(|window| window == keyword)
            .count();
        assert_eq!(copies, 1);
        assert_eq!(read_packet(file).as_deref(), Some(title.as_str()));
        assert!(data.ends_with(truncated));
        cleanup(&path);
    }

    #[test]
    fn an_edit_keeps_the_rest_of_a_packet_after_the_pixels() {
        let foreign = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
dc:creator=\"Автор\"/></rdf:RDF>";
        let mut payload = b"XML:com.adobe.xmp\0".to_vec();
        payload.extend_from_slice(&[0, 0, 0, 0]);
        payload.extend_from_slice(foreign.as_bytes());

        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(&chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
        bytes.extend_from_slice(&chunk(b"IDAT", &[0x78, 0x9c, 0x63, 0x00]));
        bytes.extend_from_slice(&chunk(b"iTXt", &payload));
        bytes.extend_from_slice(&chunk(b"IEND", &[]));
        let path = write_temp("edit_after_pixels.png", &bytes);
        let file = path.to_str().expect("path");

        update(
            &FileEdit::begin(file),
            &[(TITLE, Some(Value::LangAlt("Заголовок".into())))],
        )
        .expect("edit");

        let properties = parse(&read_packet(file).expect("packet is read"));
        assert_eq!(properties.text(CREATOR), Some("Автор"));
        assert_eq!(properties.text(TITLE), Some("Заголовок"));
        cleanup(&path);
    }

    /// The writer drops every packet chunk by its keyword, so an edit that cannot read the old
    /// packet must not replace it.
    #[test]
    fn an_edit_refuses_a_png_packet_it_cannot_read() {
        let packet_chunk = |prefix: &[u8], text: &[u8]| {
            let mut payload = b"XML:com.adobe.xmp\0".to_vec();
            payload.extend_from_slice(prefix);
            payload.extend_from_slice(text);
            chunk(b"iTXt", &payload)
        };
        let oversized = packet_chunk(&[0, 0, 0, 0], &vec![b' '; MAX_PACKET_BYTES + 1]);
        let compressed = packet_chunk(&[1, 0, 0, 0], b"x\x9c\x03\x00");
        let not_utf8 = packet_chunk(&[0, 0, 0, 0], b"<x:xmpmeta>\xff</x:xmpmeta>");
        let readable = packet_chunk(&[0, 0, 0, 0], sample_packet().as_bytes());

        for (name, chunks) in [
            ("oversized.png", vec![oversized]),
            ("compressed.png", vec![compressed]),
            ("not_utf8.png", vec![not_utf8]),
            ("two_packets.png", vec![readable.clone(), readable]),
        ] {
            let mut bytes = PNG_SIGNATURE.to_vec();
            bytes.extend_from_slice(&chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
            bytes.extend_from_slice(&chunk(b"IDAT", &[0x78, 0x9c, 0x63, 0x00]));
            for packet in chunks {
                bytes.extend_from_slice(&packet);
            }
            bytes.extend_from_slice(&chunk(b"IEND", &[]));
            let path = write_temp(name, &bytes);
            let file = path.to_str().expect("path");

            let refused = update(
                &FileEdit::begin(file),
                &[(RATING, Some(Value::Simple("5".into())))],
            );

            assert_eq!(
                refused.map_err(|error| error.code()),
                Err(ErrorCode::ExifReadFailed),
                "{name}"
            );
            assert_eq!(
                std::fs::read(&path).expect("read the file"),
                bytes,
                "{name}"
            );
            cleanup(&path);
        }
    }

    #[test]
    fn an_edit_refuses_a_jpeg_packet_that_is_not_utf8() {
        let mut payload = XMP_SEGMENT_HEADER.to_vec();
        payload.extend_from_slice(b"<x:xmpmeta>\xff</x:xmpmeta>");
        let mut bytes = vec![0xFF, 0xD8];
        bytes.extend_from_slice(&segment(0xE1, &payload));
        bytes.extend_from_slice(&jpeg_file()[2..]);
        let path = write_temp("not_utf8.jpg", &bytes);
        let file = path.to_str().expect("path");

        let refused = update(
            &FileEdit::begin(file),
            &[(RATING, Some(Value::Simple("5".into())))],
        );

        assert_eq!(
            refused.map_err(|error| error.code()),
            Err(ErrorCode::ExifReadFailed)
        );
        assert_eq!(std::fs::read(&path).expect("read the file"), bytes);
        cleanup(&path);
    }

    #[test]
    fn an_edit_refuses_a_jpeg_with_two_different_packets() {
        let standard = |title: &str| {
            let mut payload = XMP_SEGMENT_HEADER.to_vec();
            payload.extend_from_slice(
                new_packet(&[(TITLE, Some(Value::LangAlt(title.into())))]).as_bytes(),
            );
            segment(0xE1, &payload)
        };
        let with_packets = |packets: &[Vec<u8>]| {
            let mut bytes = vec![0xFF, 0xD8];
            bytes.extend_from_slice(&segment(0xE1, XMP_SEGMENT_HEADER));
            bytes.extend(packets.iter().flatten());
            bytes.extend_from_slice(&jpeg_file()[2..]);
            bytes
        };
        let rating = [(RATING, Some(Value::Simple("5".into())))];

        let different = with_packets(&[standard("Закат"), standard("Рассвет")]);
        let path = write_temp("two_packets.jpg", &different);
        let file = path.to_str().expect("path");
        let refused = update(&FileEdit::begin(file), &rating);
        assert_eq!(
            refused.map_err(|error| error.code()),
            Err(ErrorCode::ExifReadFailed)
        );
        assert_eq!(std::fs::read(&path).expect("read the file"), different);
        assert!(!packet_to_carry(file).complete);

        std::fs::write(&path, with_packets(&[standard("Закат"), standard("Закат")]))
            .expect("write the file");
        update(&FileEdit::begin(file), &rating).expect("a repeated packet loses nothing");
        let properties = parse(&read_packet(file).expect("packet is read"));
        assert_eq!(properties.text(TITLE), Some("Закат"));
        assert_eq!(properties.text(RATING), Some("5"));
        cleanup(&path);
    }

    /// UTF-16 and truncated XML exist but cannot be edited, a missing sidecar is a normal start.
    #[test]
    fn an_edit_refuses_a_sidecar_it_cannot_read() {
        let utf16: Vec<u8> = std::iter::once(0xFEFF)
            .chain(sample_packet().encode_utf16())
            .flat_map(u16::to_le_bytes)
            .collect();
        let sample = sample_packet();
        let cut = &sample.as_bytes()[..sample.find("</rdf:RDF>").expect("rdf end")];

        for (name, content) in [("utf16.tiff", utf16.as_slice()), ("cut.tiff", cut)] {
            let path = write_temp(name, b"II*\0");
            let file = path.to_str().expect("path");
            std::fs::write(sidecar_path(file), content).expect("write the sidecar");

            for value in [Some(Value::Simple("5".into())), None] {
                let refused = update(&FileEdit::begin(file), &[(RATING, value)]);

                assert_eq!(
                    refused.map_err(|error| error.code()),
                    Err(ErrorCode::ExifReadFailed),
                    "{name}"
                );
                assert_eq!(
                    std::fs::read(sidecar_path(file)).expect("read the sidecar"),
                    content,
                    "{name}"
                );
            }
            cleanup(&path);
        }
    }

    #[test]
    fn an_edit_of_a_vanished_image_leaves_no_sidecar() {
        let path = write_temp("renamed_away.tiff", b"II*\0");
        let file = path.to_str().expect("path");
        std::fs::remove_file(&path).expect("remove the image");

        let refused = update(
            &FileEdit::begin(file),
            &[(RATING, Some(Value::Simple("5".into())))],
        );

        assert_eq!(
            refused.map_err(|error| error.code()),
            Err(ErrorCode::FileNotFound)
        );
        assert!(!sidecar_path(file).exists());
    }

    #[test]
    fn an_edit_keeps_the_packet_within_the_read_limit() {
        let keywords = |bytes: usize| [(SUBJECT, Some(Value::Bag(vec!["x".repeat(bytes)])))];
        let overhead = new_packet(&keywords(1)).len() - 1;

        let path = write_temp("limit.png", &png_file());
        let file = path.to_str().expect("path");
        update(
            &FileEdit::begin(file),
            &keywords(MAX_PACKET_BYTES - overhead),
        )
        .expect("a packet of exactly the limit");
        assert_eq!(
            read_packet(file).map(|packet| packet.len()),
            Some(MAX_PACKET_BYTES)
        );
        assert!(
            matches!(embedded_for_edit(file), Ok(Embedded::Packet(_))),
            "the packet stays editable"
        );

        for (name, source) in [("limit.png", png_file()), ("limit.jpg", jpeg_file())] {
            let path = write_temp(name, &source);
            let file = path.to_str().expect("path");

            let refused = update(&FileEdit::begin(file), &keywords(MAX_PACKET_BYTES + 1));

            assert_eq!(
                refused.map_err(|error| error.code()),
                Err(ErrorCode::ExifWriteFailed),
                "{name}"
            );
            assert_eq!(std::fs::read(&path).expect("read"), source, "{name}");
            cleanup(&path);
        }
    }

    #[test]
    fn a_full_name_sidecar_is_not_shared_with_a_longer_image_name() {
        let dir = tempfile::tempdir().expect("tempdir");
        let owner = dir.path().join("a.tif");
        let other = dir.path().join("a.tif.png");
        std::fs::write(&owner, b"II*\0").expect("write tiff");
        std::fs::write(&other, png_file()).expect("write png");
        let sidecar = dir.path().join("a.tif.xmp");
        std::fs::write(&sidecar, sample_packet()).expect("write sidecar");
        let (owner, other) = (owner.to_string_lossy(), other.to_string_lossy());

        assert_eq!(
            companions(&owner),
            [(sidecar.clone(), SidecarNaming::FullName)]
        );
        assert!(companions(&other).is_empty());
        assert_eq!(read_packet(&other), None);

        std::fs::remove_file(owner.as_ref()).expect("remove tiff");
        assert_eq!(companions(&other), [(sidecar, SidecarNaming::BaseName)]);
    }

    #[test]
    fn a_chunk_beyond_the_limit_is_not_read() {
        let mut payload = b"XML:com.adobe.xmp\0".to_vec();
        payload.extend_from_slice(&[0, 0, 0, 0]);
        payload.resize(payload.len() + MAX_PACKET_BYTES + 1, b' ');

        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(&chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
        bytes.extend_from_slice(&chunk(b"iTXt", &payload));
        bytes.extend_from_slice(&chunk(b"IEND", &[]));
        let path = write_temp("huge_chunk.png", &bytes);

        assert_eq!(png::read_packet(path.to_str().expect("path")), None);
        cleanup(&path);
    }

    #[test]
    fn a_packet_of_several_kilobytes_survives_the_round_trip() {
        let long: Vec<String> = (0..400)
            .map(|index| format!("ключевое слово {index}"))
            .collect();
        let packet = new_packet(&[(SUBJECT, Some(Value::Bag(long.clone())))]);
        assert!(
            packet.len() > 4096,
            "the packet must be noticeably longer than the mutant limit"
        );

        for (name, source) in [("large.jpg", jpeg_file()), ("large.png", png_file())] {
            let path = write_temp(name, &source);
            let file = path.to_str().expect("path");

            write_packet(&FileEdit::begin(file), Some(&packet)).expect("write the packet");
            let read = read_packet(file).expect("packet is read");

            assert_eq!(parse(&read).list(SUBJECT), long.as_slice(), "{name}");
            cleanup(&path);
        }
    }

    /// An empty XMP segment (header, no packet) does not shadow the real one, and the same header
    /// inside a comment is plain text.
    #[test]
    fn only_a_real_xmp_segment_is_taken_for_the_packet() {
        let packet = sample_packet();
        let mut payload = XMP_SEGMENT_HEADER.to_vec();
        payload.extend_from_slice(packet.as_bytes());
        let mut comment = XMP_SEGMENT_HEADER.to_vec();
        comment.extend_from_slice("<x:xmpmeta>чужой текст, а не пакет</x:xmpmeta>".as_bytes());

        let mut bytes = vec![0xFF, 0xD8];
        bytes.extend_from_slice(&segment(0xFE, &comment));
        bytes.extend_from_slice(&segment(0xE1, XMP_SEGMENT_HEADER));
        bytes.extend_from_slice(&segment(0xE1, &payload));
        bytes.extend_from_slice(&[0xFF, 0xD9]);
        let path = write_temp("empty_xmp.jpg", &bytes);

        assert_eq!(
            jpeg::read_packet(path.to_str().expect("path")).as_deref(),
            Some(packet.as_str())
        );
        cleanup(&path);
    }

    #[test]
    fn a_packet_in_the_last_segment_is_removed_too() {
        let mut payload = XMP_SEGMENT_HEADER.to_vec();
        payload.extend_from_slice(sample_packet().as_bytes());

        let mut source = vec![0xFF, 0xD8];
        source.extend_from_slice(&segment(0xE0, b"JFIF\0\x01\x02\0\0\x01\0\x01\0\0"));
        let head = source.clone();
        source.extend_from_slice(&segment(0xE1, &payload));
        let path = write_temp("last_segment.jpg", &source);
        let file = path.to_str().expect("path");

        write_packet(&FileEdit::begin(file), None).expect("remove the packet");

        assert_eq!(std::fs::read(&path).expect("read the file"), head);
        cleanup(&path);
    }

    #[test]
    fn a_file_ending_on_a_marker_byte_is_not_read_past_its_end() {
        let mut source = vec![0xFF, 0xD8];
        source.extend_from_slice(&segment(0xE0, b"JFIF\0\x01\x02\0\0\x01\0\x01\0\0"));
        source.push(0xFF);
        let path = write_temp("stray_marker.jpg", &source);
        let file = path.to_str().expect("path");

        write_packet(&FileEdit::begin(file), Some(&sample_packet())).expect("write the packet");
        assert_eq!(read_packet(file).as_deref(), Some(sample_packet().as_str()));

        write_packet(&FileEdit::begin(file), None).expect("remove the packet");
        assert_eq!(std::fs::read(&path).expect("read the file"), source);
        cleanup(&path);
    }

    #[test]
    fn a_file_that_is_not_the_container_it_claims_is_refused() {
        let packet = sample_packet();

        for (name, bytes) in [
            ("empty.jpg", Vec::new()),
            ("one_byte.jpg", vec![0xFF]),
            ("wrong_first.jpg", vec![0x00, 0xD8, 0xFF, 0xD9]),
            ("wrong_second.jpg", vec![0xFF, 0x00, 0xFF, 0xD9]),
        ] {
            let path = write_temp(name, &bytes);

            assert!(
                rewrite_file(
                    &FileEdit::begin(path.to_str().expect("path")),
                    Some(&packet),
                    jpeg::write_with_packet
                )
                .is_err(),
                "{name}"
            );
            cleanup(&path);
        }

        let path = write_temp("not_a_png.png", b"just some bytes, not a png at all");
        assert!(
            rewrite_file(
                &FileEdit::begin(path.to_str().expect("path")),
                Some(&packet),
                png::write_with_packet
            )
            .is_err()
        );
        cleanup(&path);
    }

    #[test]
    fn other_formats_get_a_sidecar_and_keep_the_original_intact() {
        let source = b"II*\0not a real tiff, and it does not have to be";
        let path = write_temp("sidecar.tiff", source);
        let file = path.to_str().expect("path");
        let packet = sample_packet();

        write_packet(&FileEdit::begin(file), Some(&packet)).expect("write the sidecar");

        assert_eq!(std::fs::read(&path).expect("read the file"), source);
        assert_eq!(read_packet(file).as_deref(), Some(packet.as_str()));

        write_packet(&FileEdit::begin(file), None).expect("remove the sidecar");

        assert!(!sidecar_path(file).exists());
        cleanup(&path);
    }

    #[test]
    fn clearing_a_missing_sidecar_is_not_an_error() {
        let path = write_temp("no_sidecar.tiff", b"II*\0");

        assert!(write_packet(&FileEdit::begin(path.to_str().expect("path")), None).is_ok());
        cleanup(&path);
    }

    #[test]
    fn a_sidecar_that_cannot_be_removed_is_reported() {
        let path = write_temp("blocked.tiff", b"II*\0");
        let file = path.to_str().expect("path");
        // A directory in place of the sidecar cannot be removed as a file.
        let sidecar = sidecar_path(file);
        let _ = std::fs::remove_file(&sidecar);
        std::fs::create_dir_all(&sidecar).expect("create a directory in place of the sidecar");

        let refused = write_packet(&FileEdit::begin(file), None);

        let _ = std::fs::remove_dir(&sidecar);
        let _ = std::fs::remove_file(&path);
        assert!(refused.is_err());
    }

    #[test]
    fn updating_a_png_keeps_foreign_properties() {
        let foreign = "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
dc:creator=\"Автор\"/></rdf:RDF>";
        let path = write_temp("update.png", &png_file());
        let file = path.to_str().expect("path");
        write_packet(&FileEdit::begin(file), Some(foreign)).expect("write the foreign packet");

        update(
            &FileEdit::begin(file),
            &[(TITLE, Some(Value::LangAlt("Заголовок".into())))],
        )
        .expect("edit");

        let properties = parse(&read_packet(file).expect("packet is read"));
        assert_eq!(properties.text(CREATOR), Some("Автор"));
        assert_eq!(properties.text(TITLE), Some("Заголовок"));
        cleanup(&path);
    }

    const EXTENSION_SEGMENT_HEADER: &[u8] = b"http://ns.adobe.com/xmp/extension/\0";

    const HAS_EXTENDED: Property = Property {
        qname: "xmpNote:HasExtendedXMP",
        namespace: "http://ns.adobe.com/xmp/note/",
    };
    /// Attribute of one event in `xmpMM:History`.
    const HISTORY_EVENT: &str = "stEvt:instanceID=";
    const PHOTOSHOP_HISTORY: Property = Property {
        qname: "photoshop:History",
        namespace: "http://ns.adobe.com/photoshop/1.0/",
    };
    const CAMERA_RAW_VERSION: Property = Property {
        qname: "crs:Version",
        namespace: "http://ns.adobe.com/camera-raw-settings/1.0/",
    };

    /// XMP segment payloads in file order, without headers: standard parts and extended pieces.
    fn xmp_segments(data: &[u8]) -> (Vec<&[u8]>, Vec<&[u8]>) {
        let mut standard = Vec::new();
        let mut extension = Vec::new();
        for (marker, segment) in crate::jpeg_segments::in_memory(data) {
            let payload = &data[segment.start + 4..segment.end];
            if marker != 0xE1 {
                continue;
            }
            if let Some(packet) = payload.strip_prefix(XMP_SEGMENT_HEADER) {
                standard.push(packet);
            } else if let Some(piece) = payload.strip_prefix(EXTENSION_SEGMENT_HEADER) {
                extension.push(piece);
            }
        }
        (standard, extension)
    }

    /// The standard part carries `xmpNote:HasExtendedXMP` equal to the uppercase-hex MD5 of the
    /// extended part; its pieces share the GUID and full length and have contiguous offsets.
    #[test]
    fn a_packet_larger_than_a_segment_is_written_as_extended_xmp() {
        let path = write_temp("extended.jpg", &jpeg_file());
        let file = path.to_str().expect("path");

        write_packet(&FileEdit::begin(file), Some(&fixtures::oversized_packet()))
            .expect("write the packet");

        let data = std::fs::read(&path).expect("read the file");
        let (standard, pieces) = xmp_segments(&data);
        let [standard] = standard[..] else {
            panic!("expected a single main part: {}", standard.len());
        };
        let standard = std::str::from_utf8(standard).expect("UTF-8");
        assert!(!standard.contains(HISTORY_EVENT));
        let standard = parse(standard);
        let guid = standard
            .text(HAS_EXTENDED)
            .expect("reference to the extended part");
        assert!(
            pieces.len() >= 2,
            "the extended part is longer than one segment"
        );
        let mut whole = Vec::new();
        let mut lengths = Vec::new();
        for piece in &pieces {
            assert_eq!(&piece[..32], guid.as_bytes());
            lengths.push(u32::from_be_bytes(piece[32..36].try_into().expect("length")) as usize);
            let offset = u32::from_be_bytes(piece[36..40].try_into().expect("offset"));
            assert_eq!(offset as usize, whole.len());
            whole.extend_from_slice(&piece[40..]);
        }
        assert!(lengths.iter().all(|length| *length == whole.len()));
        let md5: String = {
            use md5::Digest as _;
            md5::Md5::digest(&whole)
                .iter()
                .map(|byte| format!("{byte:02X}"))
                .collect()
        };
        assert_eq!(guid, md5);
        assert_eq!(standard.text(TITLE), Some("Закат"));
        assert_eq!(standard.text(RATING), Some("4"));
        assert!(standard.list(PHOTOSHOP_HISTORY).is_empty());
        assert!(standard.list(CAMERA_RAW_VERSION).is_empty());

        let merged = read_packet(file).expect("packet is read");
        assert_eq!(
            merged.matches(HISTORY_EVENT).count(),
            fixtures::HISTORY_EVENTS
        );
        let merged = parse(&merged);
        assert_eq!(merged.text(TITLE), Some("Закат"));
        assert_eq!(merged.text(CAMERA_RAW_VERSION), Some("16.0"));
        assert!(merged.text(PHOTOSHOP_HISTORY).is_some());
        assert!(merged.list(HAS_EXTENDED).is_empty());
        cleanup(&path);
    }

    #[test]
    fn rewriting_an_extended_packet_leaves_no_old_pieces() {
        let path = write_temp("extended_twice.jpg", &jpeg_file());
        let file = path.to_str().expect("path");
        write_packet(&FileEdit::begin(file), Some(&fixtures::oversized_packet()))
            .expect("write the packet");
        let before = std::fs::read(&path).expect("read the file");
        let written = xmp_segments(&before).1.len();

        update(
            &FileEdit::begin(file),
            &[(TITLE, Some(Value::LangAlt("Рассвет".into())))],
        )
        .expect("edit");

        let data = std::fs::read(&path).expect("read the file");
        let (standard, pieces) = xmp_segments(&data);
        assert_eq!(standard.len(), 1);
        let guid = parse(std::str::from_utf8(standard[0]).expect("UTF-8"))
            .text(HAS_EXTENDED)
            .map(str::to_string)
            .expect("reference to the extended part");
        assert_eq!(pieces.len(), written);
        assert!(pieces.iter().all(|piece| &piece[..32] == guid.as_bytes()));
        let merged = read_packet(file).expect("packet is read");
        assert_eq!(parse(&merged).text(TITLE), Some("Рассвет"));
        assert_eq!(
            merged.matches(HISTORY_EVENT).count(),
            fixtures::HISTORY_EVENTS
        );

        write_packet(&FileEdit::begin(file), Some(&sample_packet())).expect("rewrite the packet");

        let after = std::fs::read(&path).expect("read the file");
        let (standard, pieces) = xmp_segments(&after);
        assert_eq!(standard.len(), 1);
        assert!(pieces.is_empty());
        cleanup(&path);
    }

    /// Pieces with a foreign GUID, belonging to another standard part, are not merged.
    #[test]
    fn extended_pieces_are_assembled_in_any_order() {
        let path = write_temp("extended_order.jpg", &jpeg_file());
        let file = path.to_str().expect("path");
        write_packet(&FileEdit::begin(file), Some(&fixtures::oversized_packet()))
            .expect("write the packet");
        let expected = read_packet(file).expect("packet is read");
        let data = std::fs::read(&path).expect("read the file");
        let (standard, pieces) = xmp_segments(&data);

        let mut foreign = pieces[0].to_vec();
        foreign[..32].copy_from_slice(&[b'F'; 32]);
        let mut shuffled = vec![0xFF, 0xD8];
        for piece in pieces.iter().rev().chain([&&foreign[..]]) {
            shuffled.extend_from_slice(&segment(0xE1, &[EXTENSION_SEGMENT_HEADER, piece].concat()));
        }
        shuffled.extend_from_slice(&segment(0xE1, &[XMP_SEGMENT_HEADER, standard[0]].concat()));
        shuffled.extend_from_slice(&jpeg_file()[2..]);
        let shuffled_path = write_temp("extended_shuffled.jpg", &shuffled);

        assert_eq!(
            read_packet(shuffled_path.to_str().expect("path")),
            Some(expected)
        );
        cleanup(&path);
        cleanup(&shuffled_path);
    }
}
