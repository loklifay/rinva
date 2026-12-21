use crate::commands::cancel::CancelSignal;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::models::ImageEntry;
use crate::utils::{
    ExtensionClass, SUPPORTED_EXTENSIONS, classify_extension, created_unix_secs, ext_of,
    is_listable_extension, modified_unix_secs,
};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::time::timeout;

/// Whether the volume is an HDD. Async: spinning up a sleeping drive takes seconds.
#[tauri::command]
pub async fn volume_has_seek_penalty(path: String) -> bool {
    crate::blocking::spawn(move || has_seek_penalty(&path))
        .await
        .unwrap_or(false)
}

/// The same answer for the backend, which picks probe-pass parallelism by drive type. Cached
/// per drive letter because the query itself spins up a sleeping drive and takes seconds.
pub(crate) fn has_seek_penalty(path: &str) -> bool {
    #[cfg(windows)]
    {
        let mut chars = path.chars();
        let letter = chars.next();
        if let (Some(letter), Some(':')) = (letter, chars.next()) {
            let letter = letter.to_ascii_uppercase();
            static SEEK_PENALTY: OnceLock<
                parking_lot::Mutex<std::collections::HashMap<char, bool>>,
            > = OnceLock::new();
            let cache = SEEK_PENALTY.get_or_init(Default::default);
            if let Some(&v) = cache.lock().get(&letter) {
                return v;
            }
            let v = drive_seek_penalty(letter).unwrap_or(false);
            cache.lock().insert(letter, v);
            return v;
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

#[cfg(windows)]
fn drive_seek_penalty(letter: char) -> Option<bool> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::IO::DeviceIoControl;
    use windows::Win32::System::Ioctl::{
        DEVICE_SEEK_PENALTY_DESCRIPTOR, IOCTL_STORAGE_QUERY_PROPERTY, PropertyStandardQuery,
        STORAGE_PROPERTY_QUERY, StorageDeviceSeekPenaltyProperty,
    };
    use windows::core::PCWSTR;

    // SAFETY: `volume` is a null-terminated UTF-16 string that lives to the end of the block, so
    // the `PCWSTR` does not dangle. The query and descriptor buffers are locals of the right
    // types and the passed lengths come from the same types via `size_of`, so `DeviceIoControl`
    // writes only into its own buffer. The handle is closed on every exit path, including an
    // ioctl error: `result.ok()?` comes after `CloseHandle`.
    unsafe {
        let volume = crate::utils::wide_null(&format!(r"\\.\{letter}:"));
        // dwDesiredAccess = 0 queries attributes only and needs no administrator rights.
        let handle = CreateFileW(
            PCWSTR(volume.as_ptr()),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES(0),
            None,
        )
        .ok()?;

        let query = STORAGE_PROPERTY_QUERY {
            PropertyId: StorageDeviceSeekPenaltyProperty,
            QueryType: PropertyStandardQuery,
            ..Default::default()
        };
        let mut descriptor = DEVICE_SEEK_PENALTY_DESCRIPTOR::default();
        let mut returned = 0u32;
        let result = DeviceIoControl(
            handle,
            IOCTL_STORAGE_QUERY_PROPERTY,
            Some(&query as *const _ as *const _),
            std::mem::size_of::<STORAGE_PROPERTY_QUERY>() as u32,
            Some(&mut descriptor as *mut _ as *mut _),
            std::mem::size_of::<DEVICE_SEEK_PENALTY_DESCRIPTOR>() as u32,
            Some(&mut returned),
            None,
        );
        let _ = CloseHandle(handle);
        result.ok()?;
        Some(descriptor.IncursSeekPenalty)
    }
}

#[cfg(windows)]
mod windows_listing {
    use super::*;
    use windows::{Win32::Foundation::*, Win32::Storage::FileSystem::*, core::*};

    use crate::utils::string_from_wide;

    /// Checks for an image or archive extension directly on the UTF-16 name.
    pub(super) fn has_listable_extension_w(wchars: &[u16]) -> bool {
        let len = wchars.iter().position(|&c| c == 0).unwrap_or(wchars.len());
        let name = &wchars[..len];
        let Some(dot) = name.iter().rposition(|&c| c == u16::from(b'.')) else {
            return false;
        };
        let ext = &name[dot + 1..];
        if ext.is_empty() || ext.len() > crate::utils::MAX_EXTENSION_LEN {
            return false;
        }
        let mut buf = [0u8; crate::utils::MAX_EXTENSION_LEN];
        for (i, &c) in ext.iter().enumerate() {
            if c >= 128 {
                return false;
            }
            buf[i] = (c as u8).to_ascii_lowercase();
        }
        crate::utils::is_listable_extension(std::str::from_utf8(&buf[..ext.len()]).unwrap_or(""))
    }

    /// Adds the `\\?\` prefix, which `FindFirstFileExW` needs beyond MAX_PATH. The prefix disables
    /// path parsing, so only absolute backslash paths without `.`/`..` get it.
    pub(super) fn enumeration_pattern(directory: &str) -> String {
        let plain = format!(r"{directory}\*");

        if directory.starts_with(r"\\?\") || directory.starts_with(r"\\.\") {
            return plain;
        }
        if directory.contains('/')
            || directory
                .split('\\')
                .any(|part| part == "." || part == "..")
        {
            return plain;
        }

        if let Some(rest) = directory.strip_prefix(r"\\") {
            return format!(r"\\?\UNC\{rest}\*");
        }

        let mut chars = directory.chars();
        match (chars.next(), chars.next(), chars.next()) {
            (Some(letter), Some(':'), Some('\\')) if letter.is_ascii_alphabetic() => {
                format!(r"\\?\{directory}\*")
            }
            _ => plain,
        }
    }

    /// Opens a directory enumeration: the search handle together with the first entry.
    ///
    /// # Safety
    ///
    /// The returned handle must be closed with `FindClose` exactly once.
    unsafe fn open_enumeration(
        directory: &str,
    ) -> std::result::Result<(HANDLE, WIN32_FIND_DATAW), String> {
        let pattern = enumeration_pattern(directory);
        let wide_pattern = crate::utils::wide_null(&pattern);

        // SAFETY: `wide_pattern` is null-terminated and outlives the call, so the `PCWSTR` is
        // valid. `find_data` is zeroed: `WIN32_FIND_DATAW` is plain data of integers and a u16
        // array, so zeros are valid, and the API fills it. Casting `&mut find_data` to an
        // untyped pointer is valid exactly for `FindExInfoBasic`, which is the level passed.
        unsafe {
            let mut find_data: WIN32_FIND_DATAW = std::mem::zeroed();
            let handle = FindFirstFileExW(
                PCWSTR(wide_pattern.as_ptr()),
                FindExInfoBasic,
                &mut find_data as *mut _ as *mut _,
                FindExSearchNameMatch,
                None,
                FIND_FIRST_EX_LARGE_FETCH,
            )
            .map_err(|e| format!("Failed to open directory: {e}"))?;
            Ok((handle, find_data))
        }
    }

    /// Skips hidden and system folders and reparse points: links loop the walk or list files twice.
    fn is_descendable_folder(find_data: &WIN32_FIND_DATAW) -> bool {
        const DOT: u16 = b'.' as u16;
        let name = &find_data.cFileName;
        let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
        let is_self_or_parent = matches!(name.get(..len), Some([DOT] | [DOT, DOT]));
        is_descendable_attributes(find_data.dwFileAttributes) && !is_self_or_parent
    }

    /// The [`is_descendable_folder`] rule on attributes alone, for a path known only by them.
    pub(super) fn is_descendable_attributes(attributes: u32) -> bool {
        let skipped =
            FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0 | FILE_ATTRIBUTE_REPARSE_POINT.0;
        (attributes & skipped) == 0
    }

    /// Entries of one directory: image and archive files and, with [`ListingDepth::Subtree`],
    /// the subfolders worth entering. A subfolder is recognised by `FILE_ATTRIBUTE_DIRECTORY`.
    pub(super) struct DirectoryIterator {
        handle: HANDLE,
        find_data: WIN32_FIND_DATAW,
        depth: ListingDepth,
        /// Ends the enumeration early. Checked before every read, rejected names included.
        stop: Option<CancelSignal>,
        done: bool,
        started: bool,
        /// Enumeration error other than "no more files"; it keeps a dropped USB drive or UNC
        /// share from passing a truncated list as complete.
        error: Option<String>,
    }

    impl DirectoryIterator {
        pub fn new(
            directory: &str,
            depth: ListingDepth,
            stop: Option<CancelSignal>,
        ) -> std::result::Result<Self, String> {
            // SAFETY: the handle comes from `open_enumeration`; ownership passes to the iterator,
            // and only [`DirectoryIterator::drop`] closes it.
            let (handle, find_data) = unsafe { open_enumeration(directory)? };
            Ok(Self {
                handle,
                find_data,
                depth,
                stop,
                done: false,
                started: false,
                error: None,
            })
        }

        /// Takes the enumeration error. Call after the iterator is exhausted: `None` means the
        /// directory was listed completely.
        pub fn take_error(&mut self) -> Option<String> {
            self.error.take()
        }
    }

    impl Iterator for DirectoryIterator {
        type Item = (String, EntryStats, u32);

        fn next(&mut self) -> Option<Self::Item> {
            if self.done {
                return None;
            }

            // SAFETY: `self.handle` comes from `FindFirstFileExW` in [`DirectoryIterator::new`]
            // and stays open until `drop`; the `done` flag prevents using it after the
            // enumeration ends. `find_data` is owned by the iterator and lives as long; there is
            // no data race since `next` takes `&mut self`.
            unsafe {
                loop {
                    if self.stop.as_ref().is_some_and(CancelSignal::is_cancelled) {
                        self.done = true;
                        return None;
                    }
                    if self.started
                        && let Err(e) = FindNextFileW(self.handle, &mut self.find_data)
                    {
                        self.done = true;
                        if e.code() != ERROR_NO_MORE_FILES.to_hresult() {
                            self.error = Some(format!("FindNextFileW failed: {}", e));
                        }
                        return None;
                    }
                    self.started = true;

                    // Matching on UTF-16 avoids allocating a `String` for names that are rejected.
                    let attrs = self.find_data.dwFileAttributes;
                    let wanted = if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0 {
                        self.depth == ListingDepth::Subtree
                            && is_descendable_folder(&self.find_data)
                    } else {
                        has_listable_extension_w(&self.find_data.cFileName)
                    };
                    if !wanted {
                        continue;
                    }

                    let file_name = string_from_wide(&self.find_data.cFileName);
                    let stats = EntryStats {
                        size: ((self.find_data.nFileSizeHigh as u64) << 32)
                            | (self.find_data.nFileSizeLow as u64),
                        modified: crate::filetime::to_unix_secs(&self.find_data.ftLastWriteTime),
                        created: crate::filetime::to_unix_secs(&self.find_data.ftCreationTime),
                    };
                    return Some((file_name, stats, attrs));
                }
            }
        }
    }

    impl Drop for DirectoryIterator {
        fn drop(&mut self) {
            // SAFETY: the handle is created in [`DirectoryIterator::new`], never copied out and
            // closed nowhere else, so this is the only close and it happens exactly once.
            unsafe {
                let _ = FindClose(self.handle);
            }
        }
    }

    pub fn to_image_entry(
        directory: &str,
        file_name: &str,
        stats: EntryStats,
    ) -> Option<ImageEntry> {
        let extension = ext_of(file_name);
        let class = super::classify_extension(&extension)?;

        let path = Path::new(directory)
            .join(file_name)
            .to_string_lossy()
            .into_owned();

        Some(super::image_entry(
            path,
            file_name.to_string(),
            extension,
            class,
            stats,
        ))
    }
}

/// Size and times of a listed file, in bytes and Unix seconds.
#[derive(Debug, Clone, Copy)]
struct EntryStats {
    size: u64,
    modified: u64,
    created: u64,
}

impl EntryStats {
    fn of(metadata: &std::fs::Metadata) -> Self {
        Self {
            size: metadata.len(),
            modified: modified_unix_secs(metadata),
            created: created_unix_secs(metadata),
        }
    }
}

/// Gallery entry from ready fields. `is_raw` and `is_archive` come only from
/// [`classify_extension`], so all listings agree on them.
fn image_entry(
    path: String,
    name: String,
    extension: String,
    class: ExtensionClass,
    stats: EntryStats,
) -> ImageEntry {
    let EntryStats {
        size,
        modified,
        created,
    } = stats;
    ImageEntry {
        is_raw: class == ExtensionClass::Raw,
        is_archive: class == ExtensionClass::Archive,
        path,
        name,
        extension,
        size,
        modified,
        created,
    }
}

/// Blocks on one metadata request: on a slow UNC path each takes up to hundreds of milliseconds.
fn ensure_directory(directory: &str) -> CommandResult<()> {
    let (code, detail) = match std::fs::metadata(directory) {
        Ok(metadata) if metadata.is_dir() => return Ok(()),
        Ok(_) => (
            ErrorCode::NotADirectory,
            format!("Path is not a directory: {directory}"),
        ),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => (
            ErrorCode::FileAccessDenied,
            format!("No access to the directory {directory}: {e}"),
        ),
        Err(e) => (
            ErrorCode::FileNotFound,
            format!("Directory is not available: {directory}: {e}"),
        ),
    };
    Err(CommandError::new(code, detail).with("path", directory))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ListingDepth {
    Folder,
    /// Includes subfolders, except hidden, system and linked ones.
    Subtree,
}

impl ListingDepth {
    fn of(recursive: bool) -> Self {
        if recursive {
            Self::Subtree
        } else {
            Self::Folder
        }
    }
}

/// Where the walk puts what it finds: a one-shot listing collects the whole list, a streaming
/// one sends batches to a channel.
trait ListingSink {
    /// Cancellation of a streaming listing. A tree without images sends no batches to stop at.
    fn stop(&self) -> Option<&CancelSignal>;

    fn entry(&mut self, entry: ImageEntry) -> CommandResult<()>;
}

impl ListingSink for Vec<ImageEntry> {
    fn stop(&self) -> Option<&CancelSignal> {
        None
    }

    fn entry(&mut self, entry: ImageEntry) -> CommandResult<()> {
        self.push(entry);
        Ok(())
    }
}

fn ensure_listing_wanted(stop: Option<&CancelSignal>) -> CommandResult<()> {
    if stop.is_some_and(CancelSignal::is_cancelled) {
        return Err(CommandError::new(
            ErrorCode::Cancelled,
            "Directory listing cancelled",
        ));
    }
    Ok(())
}

/// Breadth-first walk. A root that cannot be listed is an error; an unreadable subfolder is
/// logged and skipped; sink failures always propagate.
fn walk_listing(
    directory: &str,
    depth: ListingDepth,
    sink: &mut impl ListingSink,
) -> CommandResult<()> {
    ensure_listing_wanted(sink.stop())?;
    ensure_directory(directory)?;

    let mut folders = std::collections::VecDeque::from([directory.to_owned()]);
    let mut is_root = true;
    while let Some(folder) = folders.pop_front() {
        ensure_listing_wanted(sink.stop())?;
        if let Err(error) = list_folder(&folder, depth, sink, &mut folders)? {
            if is_root {
                return Err(error.into());
            }
            tracing::warn!("Skipping unreadable folder {folder}: {error}");
        }
        is_root = false;
    }
    Ok(())
}

/// One folder of the walk. The outer `Result` is a sink failure, the inner one a failure to
/// enumerate the folder itself; [`walk_listing`] handles them differently.
#[cfg(windows)]
fn list_folder(
    folder: &str,
    depth: ListingDepth,
    sink: &mut impl ListingSink,
    subfolders: &mut std::collections::VecDeque<String>,
) -> CommandResult<Result<(), String>> {
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;

    let mut iter =
        match windows_listing::DirectoryIterator::new(folder, depth, sink.stop().cloned()) {
            Ok(iter) => iter,
            Err(error) => return Ok(Err(error)),
        };
    for (name, stats, attrs) in iter.by_ref() {
        if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0 {
            subfolders.push_back(Path::new(folder).join(&name).to_string_lossy().into_owned());
        } else if let Some(entry) = windows_listing::to_image_entry(folder, &name, stats) {
            sink.entry(entry)?;
        }
    }
    ensure_listing_wanted(sink.stop())?;
    Ok(iter.take_error().map_or(Ok(()), Err))
}

/// Hidden means a leading dot. Links are not followed, so a symlinked folder is not walked.
#[cfg(not(windows))]
fn list_folder(
    folder: &str,
    depth: ListingDepth,
    sink: &mut impl ListingSink,
    subfolders: &mut std::collections::VecDeque<String>,
) -> CommandResult<Result<(), String>> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) => return Ok(Err(error.to_string())),
    };

    for result in entries {
        ensure_listing_wanted(sink.stop())?;
        let entry = match result {
            Ok(entry) => entry,
            Err(error) => return Ok(Err(error.to_string())),
        };
        let path = entry.path();

        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            let hidden = entry.file_name().to_string_lossy().starts_with('.');
            if depth == ListingDepth::Subtree && !hidden {
                subfolders.push_back(path.to_string_lossy().into_owned());
            }
            continue;
        }

        let extension = ext_of(&path);
        let Some(class) = classify_extension(&extension) else {
            continue;
        };

        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => continue,
            Err(error) => {
                tracing::warn!("Failed to read metadata for {}: {}", path.display(), error);
                continue;
            }
        };

        sink.entry(image_entry(
            path.to_string_lossy().into_owned(),
            entry.file_name().to_string_lossy().into_owned(),
            extension,
            class,
            EntryStats::of(&metadata),
        ))?;
    }
    Ok(Ok(()))
}

/// `recursive` selects [`ListingDepth::Subtree`].
#[tauri::command]
pub async fn list_images(directory: String, recursive: bool) -> CommandResult<Vec<ImageEntry>> {
    crate::blocking::spawn(move || {
        let mut images = Vec::new();
        walk_listing(&directory, ListingDepth::of(recursive), &mut images)?;
        images.sort_by(|a, b| natord::compare_ignore_case(&a.name, &b.name));
        Ok(images)
    })
    .await?
}

/// Entries for the given files without enumerating their directories. Unsupported and
/// inaccessible paths are simply absent from the result.
#[tauri::command]
pub async fn entries_for_paths(paths: Vec<String>) -> CommandResult<Vec<ImageEntry>> {
    crate::blocking::spawn(move || {
        paths
            .into_iter()
            .filter_map(|path| entry_for_path(&path))
            .collect()
    })
    .await
    .context("Task failed")
}

fn entry_for_path(path: &str) -> Option<ImageEntry> {
    if !is_listable_extension(&ext_of(Path::new(path))) {
        return None;
    }
    let metadata = std::fs::metadata(path).ok()?;
    entry_from_metadata(path, &metadata)
}

fn entry_from_metadata(path: &str, metadata: &std::fs::Metadata) -> Option<ImageEntry> {
    let file = Path::new(path);
    let extension = ext_of(file);
    let class = classify_extension(&extension)?;
    if !metadata.is_file() {
        return None;
    }

    Some(image_entry(
        path.to_string(),
        file.file_name()?.to_string_lossy().to_string(),
        extension,
        class,
        EntryStats::of(metadata),
    ))
}

/// What a folder listing says about the given paths ([`probe_listing_paths`]).
#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingProbe {
    /// Entries in request order.
    pub entries: Vec<ImageEntry>,
    /// Folders a subfolder listing would enter; their contents are not enumerated.
    pub folders: Vec<String>,
    /// A path could not be read, which is not the same as absent: trust only a full listing.
    pub uncertain: bool,
}

/// What [`list_images`] would report for each of `paths`, without enumerating. Unlike
/// [`entries_for_paths`], paths outside the listing (hidden, linked, too deep) get no entry.
#[tauri::command]
pub async fn probe_listing_paths(
    directory: String,
    recursive: bool,
    paths: Vec<String>,
) -> CommandResult<ListingProbe> {
    crate::blocking::spawn(move || probe_listing(&directory, ListingDepth::of(recursive), paths))
        .await
        .context("Task failed")
}

fn probe_listing(directory: &str, depth: ListingDepth, paths: Vec<String>) -> ListingProbe {
    let mut scope = ListingScope::new(directory, depth);
    let mut probe = ListingProbe::default();
    for path in paths {
        match probe_path(&mut scope, &path) {
            Ok(ProbedPath::Entry(entry)) => probe.entries.push(entry),
            Ok(ProbedPath::Folder) => probe.folders.push(path),
            Ok(ProbedPath::Absent) => {}
            Err(error) => {
                tracing::warn!("Failed to probe {path}: {error}");
                probe.uncertain = true;
            }
        }
    }
    probe
}

enum ProbedPath {
    Entry(ImageEntry),
    Folder,
    Absent,
}

fn probe_path(scope: &mut ListingScope, path: &str) -> std::io::Result<ProbedPath> {
    let file = Path::new(path);
    let in_scope = match file.parent() {
        Some(parent) => scope.lists_folder(parent)?,
        None => false,
    };
    if !in_scope {
        return Ok(ProbedPath::Absent);
    }

    let link = match absent_if_not_found(std::fs::symlink_metadata(file))? {
        Some(link) => link,
        None => return Ok(ProbedPath::Absent),
    };
    if scope.depth == ListingDepth::Subtree && is_descendable_directory(file, &link) {
        return Ok(ProbedPath::Folder);
    }
    let metadata = if link.file_type().is_symlink() {
        match absent_if_not_found(std::fs::metadata(file))? {
            Some(metadata) => metadata,
            None => return Ok(ProbedPath::Absent),
        }
    } else {
        link
    };
    Ok(entry_from_metadata(path, &metadata).map_or(ProbedPath::Absent, ProbedPath::Entry))
}

fn absent_if_not_found(
    metadata: std::io::Result<std::fs::Metadata>,
) -> std::io::Result<Option<std::fs::Metadata>> {
    match metadata {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// The [`list_folder`] rule for entering a subfolder, applied to the link's own metadata without
/// following it.
#[cfg(windows)]
fn is_descendable_directory(_path: &Path, link: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;

    let attributes = link.file_attributes();
    (attributes & FILE_ATTRIBUTE_DIRECTORY.0) != 0
        && windows_listing::is_descendable_attributes(attributes)
}

#[cfg(not(windows))]
fn is_descendable_directory(path: &Path, link: &std::fs::Metadata) -> bool {
    let hidden = path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with('.'));
    link.is_dir() && !hidden
}

/// Folders that a listing of `root` enumerates. Answers are memoised because the paths of one
/// event usually share a few folders.
struct ListingScope {
    root: String,
    depth: ListingDepth,
    folders: std::collections::HashMap<String, bool>,
}

impl ListingScope {
    fn new(directory: &str, depth: ListingDepth) -> Self {
        let normalized: std::path::PathBuf = Path::new(directory).components().collect();
        Self {
            root: crate::utils::path_compare_key(&normalized),
            depth,
            folders: std::collections::HashMap::new(),
        }
    }

    /// The root is always listed, even if hidden, as in [`walk_listing`].
    fn lists_folder(&mut self, folder: &Path) -> std::io::Result<bool> {
        let key = crate::utils::path_compare_key(folder);
        if key == self.root {
            return Ok(true);
        }
        if self.depth == ListingDepth::Folder {
            return Ok(false);
        }
        if let Some(&listed) = self.folders.get(&key) {
            return Ok(listed);
        }
        let Some(parent) = folder.parent() else {
            return Ok(false);
        };
        let listed = self.lists_folder(parent)?
            && absent_if_not_found(std::fs::symlink_metadata(folder))?
                .is_some_and(|link| is_descendable_directory(folder, &link));
        self.folders.insert(key, listed);
        Ok(listed)
    }
}

#[tauri::command]
pub async fn get_directory_from_file(file_path: String) -> CommandResult<String> {
    // The folder of an extracted archive entry is the archive itself, not a cache directory.
    if let Some(source) = crate::archive::owner_of(&file_path) {
        return Ok(source.to_string_lossy().to_string());
    }

    let path = Path::new(&file_path);

    if let Some(parent) = path.parent() {
        Ok(parent.to_string_lossy().to_string())
    } else {
        Err(CommandError::new(
            ErrorCode::NotADirectory,
            "Could not determine parent directory",
        ))
    }
}

#[tauri::command]
pub fn get_supported_extensions() -> Vec<String> {
    SUPPORTED_EXTENSIONS.iter().map(|s| s.to_string()).collect()
}

/// Explorer's localised "Type" strings; Explorer sorts by them. Looked up by extension and
/// cached; an unknown extension maps to an empty string.
#[tauri::command]
pub async fn get_type_names(extensions: Vec<String>) -> Vec<String> {
    crate::blocking::spawn(move || {
        extensions
            .iter()
            .map(|extension| cached_type_name(extension))
            .collect()
    })
    .await
    .unwrap_or_else(|e| {
        tracing::error!("Type name lookup task failed: {e}");
        Vec::new()
    })
}

fn cached_type_name(extension: &str) -> String {
    static CACHE: OnceLock<parking_lot::Mutex<std::collections::HashMap<String, String>>> =
        OnceLock::new();

    let key = extension.trim_start_matches('.').to_lowercase();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(known) = cache.lock().get(&key) {
        return known.clone();
    }

    let name = shell_type_name(&key).unwrap_or_default();
    cache.lock().insert(key, name.clone());
    name
}

#[cfg(windows)]
fn shell_type_name(extension: &str) -> Option<String> {
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
    use windows::Win32::UI::Shell::{
        SHFILEINFOW, SHGFI_TYPENAME, SHGFI_USEFILEATTRIBUTES, SHGetFileInfoW,
    };
    use windows::core::HSTRING;

    if extension.is_empty() {
        return None;
    }

    let probe = HSTRING::from(format!("rinva.{extension}"));
    let mut info = SHFILEINFOW::default();
    // SAFETY: the path is a null-terminated `HSTRING` that lives to the end of the call; the
    // result goes into our own struct, passed with its own size. `SHGFI_USEFILEATTRIBUTES` lets
    // the shell answer from the name alone, so the nonexistent `rinva.<ext>` is accepted and the
    // disk is not touched.
    let ok = unsafe {
        SHGetFileInfoW(
            &probe,
            FILE_ATTRIBUTE_NORMAL,
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_TYPENAME | SHGFI_USEFILEATTRIBUTES,
        )
    };
    if ok == 0 {
        return None;
    }

    let name = crate::utils::string_from_wide(&info.szTypeName);
    (!name.is_empty()).then_some(name)
}

#[cfg(not(windows))]
fn shell_type_name(_extension: &str) -> Option<String> {
    None
}

/// Extensions for save dialogs. Unlike [`get_supported_extensions`], excludes HEIC, JXL, AVIF
/// and RAW, which the app only reads.
#[tauri::command]
pub fn get_writable_extensions() -> Vec<String> {
    crate::utils::SUPPORTED_EXTENSIONS_STANDARD
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// Upper bound for the frontend's `timeout_ms`: a timeout does not cancel `spawn_blocking`, so on
/// a dead network path the task holds a blocking-pool thread for that long.
const MAX_ACCESS_CHECK_MS: u64 = 5_000;

/// Whether the path responds and can serve as a gallery directory. An archive qualifies like a
/// folder: it opens as a list of images and appears in the recent places list.
#[tauri::command]
pub async fn check_directory_accessible(directory: String, timeout_ms: u64) -> CommandResult<bool> {
    let path = directory.clone();

    let result = timeout(
        Duration::from_millis(timeout_ms.clamp(1, MAX_ACCESS_CHECK_MS)),
        crate::blocking::spawn(move || {
            std::fs::metadata(&path).is_ok_and(|metadata| {
                metadata.is_dir() || (metadata.is_file() && crate::archive::is_archive_path(&path))
            })
        }),
    )
    .await;

    match result {
        Ok(Ok(accessible)) => Ok(accessible),
        Ok(Err(e)) => Err(format!("Task error: {}", e).into()),
        Err(_) => Ok(false),
    }
}

/// Streaming listing event. It goes to the request's own channel, not a global event, so a new
/// listing never receives batches of a previous one that has not yet noticed cancellation.
#[derive(serde::Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum ListingEvent {
    Batch(Vec<ImageEntry>),
    /// Entries sent so far, for a counter during a long listing.
    Progress(usize),
    /// The list is complete with this many entries.
    Complete(usize),
}

/// Listing sender: batches of `batch_size`, progress every [`PROGRESS_STEP`] entries, and a
/// cancellation check before each send.
struct ListingSender {
    channel: tauri::ipc::Channel<ListingEvent>,
    stop: CancelSignal,
    batch: Vec<ImageEntry>,
    batch_size: usize,
    sent: usize,
}

const PROGRESS_STEP: usize = 5000;

impl ListingSender {
    fn ensure_wanted(&self) -> CommandResult<()> {
        ensure_listing_wanted(Some(&self.stop))
    }

    fn push(&mut self, entry: ImageEntry) -> CommandResult<()> {
        self.batch.push(entry);
        if self.batch.len() >= self.batch_size {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> CommandResult<()> {
        if self.batch.is_empty() {
            return Ok(());
        }
        self.ensure_wanted()?;
        let before = self.sent;
        self.sent += self.batch.len();
        let batch = std::mem::replace(&mut self.batch, Vec::with_capacity(self.batch_size));
        self.channel
            .send(ListingEvent::Batch(batch))
            .context("Failed to send batch")?;
        if self.sent / PROGRESS_STEP > before / PROGRESS_STEP {
            self.channel
                .send(ListingEvent::Progress(self.sent))
                .context("Failed to send progress")?;
        }
        Ok(())
    }

    /// Sends the remaining batch and the completion event. The caller checks for an enumeration
    /// error first: completion means "the list is complete" and must not follow a dropped medium.
    fn finish(mut self) -> CommandResult<usize> {
        self.flush()?;
        self.ensure_wanted()?;
        self.channel
            .send(ListingEvent::Complete(self.sent))
            .context("Failed to send completion")?;
        Ok(self.sent)
    }
}

impl ListingSink for ListingSender {
    fn stop(&self) -> Option<&CancelSignal> {
        Some(&self.stop)
    }

    fn entry(&mut self, entry: ImageEntry) -> CommandResult<()> {
        self.push(entry)
    }
}

#[tauri::command]
/// Returns the entry count. The frontend finishes on return, since Tauri does not order channel
/// messages against promise resolution.
pub async fn list_images_streaming(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    directory: String,
    recursive: bool,
    batch_size: usize,
    on_event: tauri::ipc::Channel<ListingEvent>,
) -> CommandResult<usize> {
    let batch_size = batch_size.max(10);
    let guard = cancel.begin(request_id);
    let mut sender = ListingSender {
        channel: on_event,
        stop: guard.signal(),
        batch: Vec::with_capacity(batch_size),
        batch_size,
        sent: 0,
    };

    crate::blocking::spawn(move || {
        walk_listing(&directory, ListingDepth::of(recursive), &mut sender)?;
        sender.finish()
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::utils::{is_raw_format, is_supported_extension};

    /// The type name depends on system registrations, so the contract is checked, not the text.
    /// Windows invents a name like `ZZZ File` even for an extension the shell does not know.
    #[cfg(windows)]
    #[test]
    fn type_names_answer_every_extension() {
        let names: Vec<String> = ["png", "JPG", ".webp", "zzz", ""]
            .iter()
            .map(|extension| cached_type_name(extension))
            .collect();

        assert_eq!(names.len(), 5);
        assert!(!names[0].is_empty(), "the system must know the PNG type");
        // Case and a leading dot do not affect the answer.
        assert_eq!(cached_type_name("JPG"), cached_type_name("jpg"));
        assert_eq!(names[2], cached_type_name("webp"));
        assert!(
            names[4].is_empty(),
            "a file without an extension has no type"
        );
    }

    #[cfg(windows)]
    #[test]
    fn enumeration_pattern_prefixes_only_what_it_may() {
        use windows_listing::enumeration_pattern;

        assert_eq!(
            enumeration_pattern(r"D:\Photos\2026"),
            r"\\?\D:\Photos\2026\*"
        );
        assert_eq!(
            enumeration_pattern(r"\\server\share\photos"),
            r"\\?\UNC\server\share\photos\*"
        );

        // An already extended path is left as is.
        assert_eq!(enumeration_pattern(r"\\?\D:\Photos"), r"\\?\D:\Photos\*");
        // The prefix would break relative segments and forward slashes.
        assert_eq!(
            enumeration_pattern(r"D:\Photos\..\Docs"),
            r"D:\Photos\..\Docs\*"
        );
        assert_eq!(enumeration_pattern("D:/Photos"), r"D:/Photos\*");
        // A relative path does not become absolute.
        assert_eq!(enumeration_pattern("Photos"), r"Photos\*");
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "diagnostics: needs a physical disk, virtual disks of CI runners do not report seek penalty"]
    fn seek_penalty_probe_answers_for_system_drive() {
        let c = drive_seek_penalty('C');
        eprintln!("seek penalty: C={c:?}, D={:?}", drive_seek_penalty('D'));
        assert!(c.is_some());
    }

    #[cfg(windows)]
    #[test]
    fn seek_penalty_is_false_for_a_drive_without_a_volume() {
        let Some(letter) = ('D'..='Z')
            .rev()
            .find(|letter| !std::path::Path::new(&format!(r"{letter}:\")).exists())
        else {
            return;
        };
        assert_eq!(drive_seek_penalty(letter), None);
        assert!(!has_seek_penalty(&format!(r"{letter}:\Photos")));
    }

    #[test]
    fn supported_common_image_formats() {
        for ext in &[
            "jpg", "jpeg", "png", "gif", "bmp", "webp", "tiff", "tif", "svg", "ico",
        ] {
            assert!(is_supported_extension(ext), "{ext} should be supported");
        }
    }

    #[test]
    fn supported_raw_formats() {
        for ext in &[
            "cr2", "nef", "arw", "dng", "orf", "raf", "pef", "srw", "rw2",
        ] {
            assert!(is_supported_extension(ext), "{ext} should be supported");
            assert!(is_raw_format(ext), "{ext} should be recognized as RAW");
        }
    }

    #[test]
    fn unsupported_extensions_rejected() {
        for ext in &["txt", "pdf", "mp4", "exe", "zip", "docx"] {
            assert!(
                !is_supported_extension(ext),
                "{ext} should not be supported"
            );
            assert!(!is_raw_format(ext), "{ext} should not be RAW");
        }
    }

    #[test]
    fn extension_check_case_insensitive() {
        assert!(is_supported_extension("JPG"));
        assert!(is_supported_extension("Png"));
        assert!(is_raw_format("CR2"));
        assert!(is_raw_format("Nef"));
    }

    #[test]
    fn common_formats_are_not_raw() {
        for ext in &["jpg", "png", "gif", "bmp", "webp", "svg", "ico"] {
            assert!(!is_raw_format(ext), "{ext} should not be RAW");
        }
    }

    #[cfg(windows)]
    #[test]
    fn to_image_entry_valid_file() {
        use super::windows_listing::to_image_entry;
        use std::io::Write;
        let dir = std::env::temp_dir().join("rinva_test_dir");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("photo.jpg");
        let mut f = std::fs::File::create(&path).expect("create test file");
        f.write_all(b"fake").expect("write test data");
        drop(f);

        let entry = to_image_entry(
            dir.to_str().expect("dir to str"),
            "photo.jpg",
            EntryStats {
                size: 4,
                modified: 1700000000,
                created: 1600000000,
            },
        );
        assert!(entry.is_some(), "valid jpg should produce an entry");
        let entry = entry.expect("entry");
        assert_eq!(entry.name, "photo.jpg");
        assert_eq!(entry.extension, "jpg");
        assert_eq!(entry.size, 4);
        assert_eq!(entry.modified, 1700000000);
        assert_eq!(entry.created, 1600000000);
        assert!(!entry.is_raw);

        let _ = std::fs::remove_file(&path);
    }

    #[cfg(windows)]
    #[test]
    fn to_image_entry_unsupported_ext() {
        use super::windows_listing::to_image_entry;
        let entry = to_image_entry(
            "C:\\fake",
            "doc.txt",
            EntryStats {
                size: 100,
                modified: 1700000000,
                created: 1700000000,
            },
        );
        assert!(entry.is_none(), "unsupported extension should return None");
    }

    #[cfg(windows)]
    #[test]
    fn to_image_entry_raw_flag() {
        use super::windows_listing::to_image_entry;
        use std::io::Write;
        let dir = std::env::temp_dir().join("rinva_test_dir");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("photo.cr2");
        let mut f = std::fs::File::create(&path).expect("create test RAW file");
        f.write_all(b"fake").expect("write test data");
        drop(f);

        let entry = to_image_entry(
            dir.to_str().expect("dir to str"),
            "photo.cr2",
            EntryStats {
                size: 100,
                modified: 1700000000,
                created: 1700000000,
            },
        );
        assert!(entry.is_some());
        assert!(entry.expect("entry").is_raw);

        let _ = std::fs::remove_file(&path);
    }

    /// The fast listing's own extension matcher must not diverge from the streaming one.
    #[cfg(windows)]
    #[test]
    fn fast_listing_accepts_every_supported_extension() {
        for ext in crate::utils::SUPPORTED_EXTENSIONS {
            let name: Vec<u16> = format!("photo.{ext}\0").encode_utf16().collect();
            assert!(
                windows_listing::has_listable_extension_w(&name),
                "the fast listing does not recognize .{ext}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn fast_listing_rejects_foreign_extensions() {
        for ext in ["txt", "mp4", "exe", "sqlite3", ""] {
            let name: Vec<u16> = format!("file.{ext}\0").encode_utf16().collect();
            assert!(
                !windows_listing::has_listable_extension_w(&name),
                "the fast listing accepted .{ext}"
            );
        }
    }

    #[test]
    fn get_supported_extensions_not_empty() {
        let exts = get_supported_extensions();
        assert!(!exts.is_empty());
    }

    #[test]
    fn writable_extensions_all_map_to_an_encoder() {
        for ext in get_writable_extensions() {
            assert!(
                crate::utils::get_format_from_extension(&ext).is_some(),
                "{ext} has no encoder, yet the save dialog offers it"
            );
        }
    }

    #[test]
    fn writable_extensions_are_a_subset_of_supported() {
        let supported = get_supported_extensions();
        for ext in get_writable_extensions() {
            assert!(supported.contains(&ext), "{ext} cannot be opened back");
        }
    }

    #[test]
    fn get_supported_extensions_contains_common_formats() {
        let exts = get_supported_extensions();
        for fmt in &["jpg", "png", "gif", "bmp", "webp", "tiff"] {
            assert!(
                exts.contains(&fmt.to_string()),
                "{fmt} missing from supported extensions"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn directory_iterator_reports_no_error_on_normal_end() {
        use super::windows_listing::DirectoryIterator;
        let dir = tempfile::tempdir().expect("create tempdir");
        std::fs::write(dir.path().join("a.png"), b"fake").expect("write a.png");
        std::fs::write(dir.path().join("b.jpg"), b"fake").expect("write b.jpg");

        let mut iter = DirectoryIterator::new(
            dir.path().to_str().expect("dir to str"),
            ListingDepth::Folder,
            None,
        )
        .expect("open dir");
        let names: Vec<String> = iter.by_ref().map(|(name, ..)| name).collect();

        assert_eq!(names.len(), 2, "both files must be listed");
        assert!(
            iter.take_error().is_none(),
            "ERROR_NO_MORE_FILES is the normal end of a directory, not an error"
        );
    }

    /// Cancels the listing on its first entry and records every entry it receives.
    struct CancellingSink {
        stop: CancelSignal,
        names: Vec<String>,
    }

    impl ListingSink for CancellingSink {
        fn stop(&self) -> Option<&CancelSignal> {
            Some(&self.stop)
        }

        fn entry(&mut self, entry: ImageEntry) -> CommandResult<()> {
            self.stop.cancel();
            self.names.push(entry.name);
            Ok(())
        }
    }

    #[test]
    fn a_cancelled_listing_reads_no_further_through_files_it_skips() {
        let dir = tempfile::tempdir().expect("create tempdir");
        std::fs::write(dir.path().join("a.png"), b"fake").expect("write a.png");
        for index in 0..100 {
            std::fs::write(dir.path().join(format!("m{index:03}.txt")), b"text")
                .expect("write a text file");
        }
        std::fs::write(dir.path().join("z.png"), b"fake").expect("write z.png");
        let mut sink = CancellingSink {
            stop: CancelSignal::new(),
            names: Vec::new(),
        };

        let result = walk_listing(
            dir.path().to_str().expect("dir to str"),
            ListingDepth::Folder,
            &mut sink,
        );

        assert_eq!(
            result.map_err(|e| e.code()).err(),
            Some(ErrorCode::Cancelled)
        );
        assert_eq!(
            sink.names.len(),
            1,
            "an image after the cancellation was read"
        );
    }

    #[test]
    fn a_listing_cancelled_in_advance_does_not_look_at_the_folder() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let missing = dir.path().join("no-such-folder");
        let mut sink = CancellingSink {
            stop: CancelSignal::new(),
            names: Vec::new(),
        };
        sink.stop.cancel();

        let result = walk_listing(
            missing.to_str().expect("dir to str"),
            ListingDepth::Folder,
            &mut sink,
        );

        assert_eq!(
            result.map_err(|e| e.code()).err(),
            Some(ErrorCode::Cancelled)
        );
    }

    #[tokio::test]
    async fn list_images_empty_directory() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let result = list_images(dir.path().to_str().unwrap().to_string(), false)
            .await
            .expect("list_images should succeed");
        assert!(result.is_empty());
    }

    #[tokio::test]
    async fn list_images_with_images() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let png_path = dir.path().join("test.png");
        std::fs::write(&png_path, b"fake png data").expect("write test png");

        let result = list_images(dir.path().to_str().unwrap().to_string(), false)
            .await
            .expect("list_images should succeed");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "test.png");
    }

    #[tokio::test]
    async fn list_images_ignores_non_image_files() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let txt_path = dir.path().join("notes.txt");
        std::fs::write(&txt_path, b"hello").expect("write test txt");

        let result = list_images(dir.path().to_str().unwrap().to_string(), false)
            .await
            .expect("list_images should succeed");
        assert!(result.is_empty());
    }
}
