use crate::commands::image::BACKGROUND_DECODE_SLOTS;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::frame_geometry::{SourceHeader, read_source_dimensions, swaps_axes};
use crate::key_turns::{Holder, KeyTurns, Ticket};
use crate::utils::{container_ext, ext_of, is_raw_format, raw_developed_image, raw_embedded_image};
use fast_image_resize as fir;
use image::DynamicImage;
use parking_lot::{RwLock, RwLockReadGuard, RwLockWriteGuard};
use rayon::prelude::*;
use redb::{Database, ReadableDatabase, ReadableTable, TableDefinition, TableHandle};
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, LazyLock};

/// Key: hash of (path, size, mtime, thumbnail size); value: an entry with WebP bytes.
/// `&[u8]` borrows the page; `Vec<u8>` would be decoded element by element.
const THUMBS_TABLE: TableDefinition<u128, &[u8]> = TableDefinition::new("thumbs_v10");

/// Eviction index `(creation time, key) -> entry size`. GC walks it oldest first without
/// reading the thumbnails themselves.
const THUMBS_BY_AGE_TABLE: TableDefinition<(u64, u128), u32> =
    TableDefinition::new("thumbs_by_age_v10");

/// Cache metadata; `live_bytes` is the total size of live entries.
const THUMBS_META_TABLE: TableDefinition<&str, u64> = TableDefinition::new("thumbs_meta_v10");

/// Path id -> content epoch ([`crate::content_epochs`]). Outside the thumbnail schema, so its
/// version does not reset the cache.
const CONTENT_EPOCHS_TABLE: TableDefinition<u128, u64> = TableDefinition::new("content_epochs_v1");
const LIVE_BYTES_KEY: &str = "live_bytes";

/// Tables of older schemas, dropped on the first cleanup; their pages are reused.
const LEGACY_TABLE_NAMES: [&str; 16] = [
    "thumbs",
    "thumbs_v5",
    "thumbs_by_age_v5",
    "thumbs_meta_v5",
    "thumbs_v6",
    "thumbs_by_age_v6",
    "thumbs_meta_v6",
    "thumbs_v7",
    "thumbs_by_age_v7",
    "thumbs_meta_v7",
    "thumbs_v8",
    "thumbs_by_age_v8",
    "thumbs_meta_v8",
    "thumbs_v9",
    "thumbs_by_age_v9",
    "thumbs_meta_v9",
];

const THUMB_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// Delay of the first cleanup; it competes for the disk head with directory listing and the
/// first decode, and the cache limit is not urgent.
pub const GC_STARTUP_DELAY: std::time::Duration = std::time::Duration::from_secs(30);

/// Repeat interval of cleanup. redb never returns freed pages to the OS, so a file bloated
/// during a long session cannot shrink. Within the limit a repeat costs one counter read.
pub const GC_INTERVAL: std::time::Duration = std::time::Duration::from_secs(600);

/// How often cache writes get a durable commit ([`commit_batch`]); anything written after the
/// last one is lost if the process crashes.
const DURABLE_COMMIT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

/// Tests use a per-process file: the user's cache must not be written, and it is locked while
/// the app runs.
#[cfg(test)]
fn thumb_db_path() -> Option<std::path::PathBuf> {
    Some(std::env::temp_dir().join(format!("rinva-test-thumbs-{}.redb", std::process::id())))
}

#[cfg(not(test))]
fn thumb_db_path() -> Option<std::path::PathBuf> {
    let dir = crate::app_dirs::ensure(crate::app_dirs::data_local_dir()?).ok()?;
    Some(dir.join("thumbs.redb"))
}

static THUMB_DB: LazyLock<Option<ThumbDb>> = LazyLock::new(|| open_thumb_db().map(ThumbDb::new));

/// `None` while the file is compacted ([`ThumbDb::read`]).
fn thumb_db() -> Option<RwLockReadGuard<'static, Database>> {
    THUMB_DB.as_ref()?.read()
}

/// The disk cache. Compaction holds `db` exclusively, since redb needs every transaction closed.
/// Readers do not wait for it: compaction follows a clear, so there are no thumbnails to miss.
struct ThumbDb {
    db: RwLock<Database>,
    /// Content epochs left after the clear, readable from memory during compaction.
    epochs_while_compacting: parking_lot::Mutex<Option<HashMap<u128, u64>>>,
}

/// The exclusive hold of [`ThumbDb::lock_for_compaction`]. Fields drop in order: the lock is
/// released before the epochs are withdrawn.
struct Compacting<'a> {
    db: RwLockWriteGuard<'a, Database>,
    _epochs: PublishedEpochs<'a>,
}

struct PublishedEpochs<'a>(&'a parking_lot::Mutex<Option<HashMap<u128, u64>>>);

impl Drop for PublishedEpochs<'_> {
    fn drop(&mut self) {
        *self.0.lock() = None;
    }
}

impl ThumbDb {
    fn new(db: Database) -> Self {
        Self {
            db: RwLock::new(db),
            epochs_while_compacting: parking_lot::Mutex::default(),
        }
    }

    /// `None` instead of waiting for compaction. Hold the guard for as long as its transactions
    /// live.
    fn read(&self) -> Option<RwLockReadGuard<'_, Database>> {
        self.db.try_read()
    }

    fn stored_epochs(&self, ids: &[u128]) -> Option<Vec<u64>> {
        if let Some(db) = self.read() {
            return read_content_epochs(&db, ids);
        }
        let published = self.epochs_while_compacting.lock();
        let epochs = published.as_ref()?;
        Some(
            ids.iter()
                .map(|id| epochs.get(id).copied().unwrap_or(0))
                .collect(),
        )
    }

    fn is_compacting(&self) -> bool {
        self.epochs_while_compacting.lock().is_some()
    }

    /// The epochs are published before the lock is requested: once it is, readers stop reading
    /// the file.
    fn lock_for_compaction(&self) -> Result<Compacting<'_>, redb::Error> {
        let epochs = all_content_epochs(&self.db.read())?;
        *self.epochs_while_compacting.lock() = Some(epochs);
        let epochs = PublishedEpochs(&self.epochs_while_compacting);
        Ok(Compacting {
            db: self.db.write(),
            _epochs: epochs,
        })
    }
}

fn open_thumb_db() -> Option<Database> {
    open_thumb_db_at(&thumb_db_path()?)
}

/// An unusable file is recreated since the cache is rebuildable. The path is a parameter for
/// recovery tests.
pub fn open_thumb_db_at(path: &std::path::Path) -> Option<Database> {
    let error = match Database::create(path) {
        Ok(db) => return Some(db),
        // Another process holds the file; deleting it would break that process's cache.
        Err(redb::DatabaseError::DatabaseAlreadyOpen) => {
            tracing::warn!("thumbnail cache is held by another process, running without a cache");
            return None;
        }
        Err(e) => e,
    };

    tracing::warn!("thumbnail cache is unusable ({error}), recreating the file");
    if let Err(e) = std::fs::remove_file(path) {
        tracing::error!(
            "failed to delete the thumbnail cache {}: {e}",
            path.display()
        );
        return None;
    }
    match Database::create(path) {
        Ok(db) => Some(db),
        Err(e) => {
            tracing::error!("thumbnail cache is unavailable even after recreation: {e}");
            None
        }
    }
}

/// Whether the disk thumbnail cache works; settings show its absence as degradation.
#[tauri::command]
pub async fn is_thumb_cache_available() -> bool {
    crate::blocking::spawn(|| THUMB_DB.is_some())
        .await
        .unwrap_or(false)
}

/// Background cleanup: above the limit, deletes the oldest entries down to ~70 % of it and
/// drops unused content epochs. Freed pages are reused, so the file stops growing.
pub fn gc_thumb_cache() {
    let Some(db) = thumb_db() else { return };

    if let Err(e) = drop_legacy_tables(&db) {
        tracing::warn!("thumb cache: failed to drop tables of the previous schema: {e}");
    }

    match gc_database(&db, THUMB_CACHE_MAX_BYTES) {
        Ok(0) => {}
        Ok(freed) => tracing::info!("thumb cache GC: freed {} MB", freed / (1024 * 1024)),
        Err(e) => tracing::warn!("thumb cache GC failed: {e}"),
    }

    match drop_stale_epochs(
        &db,
        unix_now_secs(),
        MAX_STORED_EPOCHS,
        crate::content_epochs::first_of_session(),
    ) {
        Ok(0) => {}
        Ok(dropped) => tracing::info!("thumb cache GC: dropped {dropped} content epochs"),
        Err(e) => tracing::warn!("thumb cache GC of content epochs failed: {e}"),
    }
}

fn drop_legacy_tables(db: &Database) -> Result<(), redb::Error> {
    let legacy: Vec<redb::UntypedTableHandle> = {
        let txn = db.begin_read()?;
        txn.list_tables()?
            .filter(|table| LEGACY_TABLE_NAMES.contains(&table.name()))
            .collect()
    };
    if legacy.is_empty() {
        return Ok(());
    }

    let txn = db.begin_write()?;
    for handle in legacy {
        tracing::info!(
            "thumb cache: dropping the table of the previous schema {}",
            handle.name()
        );
        txn.delete_table(handle)?;
    }
    txn.commit()?;
    Ok(())
}

/// Live entry bytes gate the cleanup, not the file size: a redb file never shrinks.
fn live_bytes(db: &Database) -> Result<u64, redb::Error> {
    let txn = db.begin_read()?;
    match txn.open_table(THUMBS_META_TABLE) {
        Ok(meta) => Ok(meta.get(LIVE_BYTES_KEY)?.map_or(0, |v| v.value())),
        Err(redb::TableError::TableDoesNotExist(_)) => Ok(0),
        Err(e) => Err(e.into()),
    }
}

/// Returns the bytes freed, 0 if no cleanup was needed.
fn gc_database(db: &Database, max_bytes: u64) -> Result<u64, redb::Error> {
    let live = live_bytes(db)?;
    if live <= max_bytes {
        return Ok(0);
    }
    let target_freed = live.saturating_sub(max_bytes * 7 / 10);

    let txn = db.begin_write()?;
    let mut planned = 0u64;
    let freed = evict_oldest(&txn, |_, size| {
        let more = planned < target_freed;
        planned += u64::from(size);
        more
    })?;
    txn.commit()?;
    Ok(freed)
}

/// Evicts entries oldest first while `take(creation time, size)` holds and returns the bytes
/// freed. Victims are chosen in the deleting transaction, as the writer may have replaced them.
fn evict_oldest(
    txn: &redb::WriteTransaction,
    mut take: impl FnMut(u64, u32) -> bool,
) -> Result<u64, redb::Error> {
    let mut thumbs = txn.open_table(THUMBS_TABLE)?;
    let mut by_age = txn.open_table(THUMBS_BY_AGE_TABLE)?;
    let mut meta = txn.open_table(THUMBS_META_TABLE)?;
    // The tree cannot be modified while it is being iterated.
    let mut victims: Vec<(u64, u128)> = Vec::new();
    for item in by_age.iter()? {
        let (key, size) = item?;
        let (ts, thumb) = key.value();
        if !take(ts, size.value()) {
            break;
        }
        victims.push((ts, thumb));
    }
    let mut freed = 0u64;
    for (ts, key) in victims {
        if let Some(removed) = thumbs.remove(key)? {
            freed += removed.value().len() as u64;
        }
        by_age.remove((ts, key))?;
    }
    let live = meta.get(LIVE_BYTES_KEY)?.map_or(0, |v| v.value());
    meta.insert(LIVE_BYTES_KEY, live.saturating_sub(freed))?;
    Ok(freed)
}

/// File size and modification time in epoch seconds.
type FileStat = (u64, u64);

/// Modification time has one-second precision, as in the directory listing ([`ImageEntry`]),
/// so both routes give the same key. Archive entries take size and date from the central
/// directory, as the listing does. Edits that keep size and time are told apart by the content
/// epoch ([`content_epoch`]).
///
/// [`ImageEntry`]: crate::models::ImageEntry
fn file_stat(path: &str) -> FileStat {
    if let Some(stat) = crate::archive::entry_stat(path) {
        return stat;
    }

    std::fs::metadata(path)
        .map(|m| (m.len(), crate::utils::modified_unix_secs(&m)))
        .unwrap_or((0, 0))
}

/// The file version cache keys are built from, taken once per request, so its thumbnail and its
/// dimensions are stored for the same content.
#[derive(Clone, Copy)]
struct SourceVersion {
    stat: FileStat,
    epoch: u64,
}

impl SourceVersion {
    /// `stat` is what the listing already knows; `None` reads the file system.
    fn of(path: &str, stat: Option<FileStat>) -> Self {
        Self {
            stat: stat.unwrap_or_else(|| file_stat(path)),
            epoch: content_epoch(path),
        }
    }

    /// The key has no salt: the schema version is in the table name ([`THUMBS_TABLE`]).
    fn key(self, path: &str, width: u32, height: u32) -> u128 {
        let (len, modified) = self.stat;
        let mut hasher = xxhash_rust::xxh3::Xxh3::new();
        hasher.update(path.as_bytes());
        hasher.update(&len.to_le_bytes());
        hasher.update(&modified.to_le_bytes());
        hasher.update(&width.to_le_bytes());
        hasher.update(&height.to_le_bytes());
        // A zero epoch is not mixed in, so an unedited file keeps the key it had without epochs.
        if self.epoch != 0 {
            hasher.update(&self.epoch.to_le_bytes());
        }
        hasher.digest128()
    }

    fn dimensions_key(self, path: &str) -> u128 {
        self.key(path, 0, 0)
    }
}

fn content_epoch(path: &str) -> u64 {
    crate::content_epochs::current(std::path::Path::new(path))
}

/// Epochs from earlier sessions in the order of `ids`, `0` for an absent one, `None` if the
/// table cannot be read. Stored here to be written in one transaction with the new thumbnail.
pub(crate) fn stored_content_epochs(ids: &[u128]) -> Option<Vec<u64>> {
    match THUMB_DB.as_ref() {
        Some(cache) => cache.stored_epochs(ids),
        None => Some(vec![0; ids.len()]),
    }
}

fn all_content_epochs(db: &Database) -> Result<HashMap<u128, u64>, redb::Error> {
    let txn = db.begin_read()?;
    let table = match txn.open_table(CONTENT_EPOCHS_TABLE) {
        Ok(table) => table,
        Err(redb::TableError::TableDoesNotExist(_)) => return Ok(HashMap::new()),
        Err(e) => return Err(e.into()),
    };
    table
        .iter()?
        .map(|item| {
            let (id, epoch) = item?;
            Ok((id.value(), epoch.value()))
        })
        .collect()
}

fn read_content_epochs(db: &Database, ids: &[u128]) -> Option<Vec<u64>> {
    let txn = db.begin_read().ok()?;
    let table = match txn.open_table(CONTENT_EPOCHS_TABLE) {
        Ok(table) => table,
        Err(redb::TableError::TableDoesNotExist(_)) => return Some(vec![0; ids.len()]),
        Err(_) => return None,
    };
    ids.iter()
        .map(|id| Some(table.get(id).ok()?.map_or(0, |epoch| epoch.value())))
        .collect()
}

/// An epoch is dropped once no thumbnail older than it plus this margin is left, or the path
/// would return to that thumbnail's key. The margin covers decodes started before the epoch.
const EPOCH_KEY_MARGIN_SECS: u64 = 60 * 60;

/// Above this many stored content epochs, cleanup evicts thumbnails until the oldest can be
/// dropped.
const MAX_STORED_EPOCHS: usize = 250_000;

/// Drops stored content epochs no thumbnail can depend on ([`EPOCH_KEY_MARGIN_SECS`]), except
/// those from `session_from` on. Returns the number dropped.
fn drop_stale_epochs(
    db: &Database,
    now_secs: u64,
    max_epochs: usize,
    session_from: u64,
) -> Result<usize, redb::Error> {
    let txn = db.begin_write()?;
    let dropped = {
        let mut epochs = txn.open_table(CONTENT_EPOCHS_TABLE)?;
        let mut stored = Vec::new();
        for item in epochs.iter()? {
            let epoch = item?.1.value();
            if epoch < session_from {
                stored.push(crate::content_epochs::epoch_secs(epoch));
            }
        }
        if stored.is_empty() {
            return Ok(0);
        }
        if let Some(excess) = stored.len().checked_sub(max_epochs + 1) {
            let (_, &mut boundary, _) = stored.select_nth_unstable(excess);
            let cutoff = boundary.saturating_add(EPOCH_KEY_MARGIN_SECS + 1);
            evict_oldest(&txn, |ts, _| ts < cutoff)?;
        }
        let oldest_thumbnail = txn
            .open_table(THUMBS_BY_AGE_TABLE)?
            .first()?
            .map_or(now_secs, |(key, _)| key.value().0);
        let keep_from = oldest_thumbnail
            .min(now_secs)
            .saturating_sub(EPOCH_KEY_MARGIN_SECS);
        let mut dropped = 0;
        epochs.retain(|_, epoch| {
            let keep =
                epoch >= session_from || crate::content_epochs::epoch_secs(epoch) >= keep_from;
            dropped += usize::from(!keep);
            keep
        })?;
        dropped
    };
    txn.commit()?;
    Ok(dropped)
}

/// Entry layout: `[u64 creation unix time][u32 w][u32 h][u32 length][thumbnail]`. Bytes after
/// the thumbnail are ignored on read.
fn pack_entry(w: u32, h: u32, thumbnail: &[u8]) -> Vec<u8> {
    pack_entry_at(unix_now_secs(), w, h, thumbnail)
}

fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

fn pack_entry_at(ts: u64, w: u32, h: u32, thumbnail: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(20 + thumbnail.len());
    out.extend_from_slice(&ts.to_le_bytes());
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.extend_from_slice(&(thumbnail.len() as u32).to_le_bytes());
    out.extend_from_slice(thumbnail);
    out
}

/// Creation time from the entry header; an entry with a truncated header counts as oldest.
fn entry_timestamp(bytes: &[u8]) -> u64 {
    bytes
        .get(0..8)
        .and_then(|b| b.try_into().ok())
        .map_or(0, u64::from_le_bytes)
}

fn unpack_entry(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let w = u32::from_le_bytes(bytes.get(8..12)?.try_into().ok()?);
    let h = u32::from_le_bytes(bytes.get(12..16)?.try_into().ok()?);
    let len = u32::from_le_bytes(bytes.get(16..20)?.try_into().ok()?) as usize;
    Some((w, h, bytes.get(20..20 + len)?.to_vec()))
}

/// Checks [`PENDING_WRITES`] before opening a read transaction: the writer removes an entry
/// from there only after commit, so no entry is missed in this order.
fn thumb_cache_get(key: u128) -> Option<(u32, u32, Vec<u8>)> {
    if let Some(held) = PENDING_WRITES.get(key) {
        return unpack_entry(&held);
    }
    let db = thumb_db()?;
    let txn = db.begin_read().ok()?;
    let table = txn.open_table(THUMBS_TABLE).ok()?;
    let value = table.get(key).ok()??;
    unpack_entry(value.value())
}

/// Reads a batch in one transaction; a transaction per file in `par_iter` contends on the
/// transaction tracker lock.
fn thumb_cache_get_many(keys: &[u128]) -> Vec<Option<(u32, u32, Vec<u8>)>> {
    let mut found: Vec<_> = PENDING_WRITES
        .get_many(keys)
        .into_iter()
        .map(|held| held.and_then(|entry| unpack_entry(&entry)))
        .collect();
    if let Some(db) = thumb_db() {
        read_missing_entries(&db, keys, &mut found);
    }
    found
}

/// Key presence without reading values, so thumbnail pages stay untouched.
fn thumb_cache_contains_many(keys: &[u128]) -> Vec<bool> {
    let held = PENDING_WRITES.get_many(keys);
    let stored = match thumb_db() {
        Some(db) => contains_many(&db, keys),
        None => vec![false; keys.len()],
    };
    held.into_iter()
        .zip(stored)
        .map(|(held, stored)| held.is_some() || stored)
        .collect()
}

fn contains_many(db: &Database, keys: &[u128]) -> Vec<bool> {
    let absent = || vec![false; keys.len()];
    let Ok(txn) = db.begin_read() else {
        return absent();
    };
    let Ok(table) = txn.open_table(THUMBS_TABLE) else {
        return absent();
    };
    keys.iter()
        .map(|key| table.get(key).ok().flatten().is_some())
        .collect()
}

/// Reads from disk only the empty slots of `found`; entries already found in the write queue
/// are not unpacked twice.
fn read_missing_entries(db: &Database, keys: &[u128], found: &mut [Option<(u32, u32, Vec<u8>)>]) {
    if found.iter().all(Option::is_some) {
        return;
    }
    let Ok(txn) = db.begin_read() else {
        return;
    };
    let Ok(table) = txn.open_table(THUMBS_TABLE) else {
        return;
    };
    for (key, slot) in keys.iter().zip(found) {
        if slot.is_none() {
            *slot = table
                .get(key)
                .ok()
                .flatten()
                .and_then(|value| unpack_entry(value.value()));
        }
    }
}

/// Thumbnail key and packed entry, shared with [`PENDING_WRITES`] so pre-commit reads do not
/// copy.
type ThumbEntry = (u128, Arc<[u8]>);

/// Age index, live-bytes counter and content epochs ([`crate::content_epochs`]) are updated in
/// the batch's transaction, so a crash cannot desynchronize them.
fn commit_batch(db: &Database, batch: &[ThumbEntry], durable: bool) -> Result<(), redb::Error> {
    let epochs = crate::content_epochs::take_unsaved();
    let committed = commit_batch_with_epochs(db, batch, &epochs, durable);
    match committed {
        Ok(()) => crate::content_epochs::saved(&epochs),
        Err(_) => crate::content_epochs::keep_unsaved(epochs),
    }
    committed
}

fn commit_batch_with_epochs(
    db: &Database,
    batch: &[ThumbEntry],
    epochs: &[(u128, u64)],
    durable: bool,
) -> Result<(), redb::Error> {
    let mut txn = db.begin_write()?;
    if !durable {
        // An fsync per batch would occupy the disk head that image reads need.
        txn.set_durability(redb::Durability::None)?;
    }
    write_epochs(&txn, epochs)?;
    let mut delta: i64 = 0;
    {
        let mut thumbs = txn.open_table(THUMBS_TABLE)?;
        let mut by_age = txn.open_table(THUMBS_BY_AGE_TABLE)?;
        let mut meta = txn.open_table(THUMBS_META_TABLE)?;
        for (key, value) in batch {
            let replaced = thumbs
                .insert(key, &**value)?
                .map(|previous| (entry_timestamp(previous.value()), previous.value().len()));
            if let Some((stale_ts, stale_len)) = replaced {
                by_age.remove((stale_ts, *key))?;
                delta -= stale_len as i64;
            }
            by_age.insert((entry_timestamp(value), *key), value.len() as u32)?;
            delta += value.len() as i64;
        }
        let live = meta.get(LIVE_BYTES_KEY)?.map_or(0, |v| v.value());
        meta.insert(LIVE_BYTES_KEY, live.saturating_add_signed(delta))?;
    }
    txn.commit()?;
    Ok(())
}

fn write_epochs(txn: &redb::WriteTransaction, epochs: &[(u128, u64)]) -> Result<(), redb::Error> {
    if epochs.is_empty() {
        return Ok(());
    }
    let mut table = txn.open_table(CONTENT_EPOCHS_TABLE)?;
    for (id, epoch) in epochs {
        table.insert(id, epoch)?;
    }
    Ok(())
}

enum ThumbWrite {
    Entry(ThumbEntry),
    Barrier(Barrier),
}

/// Closes the batch: everything queued before it is committed durably first.
enum Barrier {
    /// Answers whether the batch was committed.
    Flush(std::sync::mpsc::Sender<bool>),
    /// Then deletes every thumbnail and compacts the file ([`clear_database`]).
    Clear(std::sync::mpsc::Sender<Result<(), redb::Error>>),
}

/// Queue capacity before producers wait for the writer. Warm-up generates thumbnails faster
/// than redb commits them; producers run in blocking pools and can wait.
const THUMB_WRITE_QUEUE: usize = 256;

/// Entries per batch and how long to wait for more.
const THUMB_BATCH_MAX: usize = 128;
const THUMB_BATCH_WINDOW: std::time::Duration = std::time::Duration::from_millis(100);

/// How long shutdown waits for the writer's acknowledgement; exit must not depend on the disk.
const THUMB_FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Write-behind: entries accumulate and commit in batches of one transaction.
static THUMB_WRITER: LazyLock<Option<std::sync::mpsc::SyncSender<ThumbWrite>>> =
    LazyLock::new(|| {
        let db = THUMB_DB.as_ref()?;
        let (tx, rx) = std::sync::mpsc::sync_channel::<ThumbWrite>(THUMB_WRITE_QUEUE);
        std::thread::Builder::new()
            .name("thumb-cache-writer".into())
            .spawn(move || run_thumb_writer(db, &rx, &PENDING_WRITES))
            .ok()?;
        Some(tx)
    });

/// Bytes of uncommitted entries kept readable. Beyond the budget an entry goes only to the
/// writer queue, and a miss before commit regenerates the thumbnail.
const PENDING_WRITES_BUDGET: usize = 8 * 1024 * 1024;

/// Entries handed to the writer but not yet committed. They let a lookup within the commit
/// window ([`THUMB_BATCH_WINDOW`] or longer) hit instead of decoding the file again.
#[derive(Default)]
struct PendingWrites(parking_lot::Mutex<PendingState>);

#[derive(Default)]
struct PendingState {
    entries: std::collections::HashMap<u128, Arc<[u8]>>,
    bytes: usize,
}

impl PendingWrites {
    fn hold(&self, key: u128, entry: &Arc<[u8]>) {
        let mut state = self.0.lock();
        let replaced = state.entries.get(&key).map_or(0, |held| held.len());
        let bytes = state.bytes - replaced + entry.len();
        if bytes > PENDING_WRITES_BUDGET {
            return;
        }
        state.entries.insert(key, Arc::clone(entry));
        state.bytes = bytes;
    }

    fn get(&self, key: u128) -> Option<Arc<[u8]>> {
        self.0.lock().entries.get(&key).cloned()
    }

    fn get_many(&self, keys: &[u128]) -> Vec<Option<Arc<[u8]>>> {
        let state = self.0.lock();
        if state.entries.is_empty() {
            return vec![None; keys.len()];
        }
        keys.iter()
            .map(|key| state.entries.get(key).cloned())
            .collect()
    }

    /// Releases the batch's entries, except any replaced by a newer entry under the same key,
    /// whose commit is still pending.
    fn release(&self, batch: &[ThumbEntry]) {
        let mut state = self.0.lock();
        for (key, entry) in batch {
            if state
                .entries
                .get(key)
                .is_some_and(|held| Arc::ptr_eq(held, entry))
            {
                state.entries.remove(key);
                state.bytes -= entry.len();
            }
        }
    }
}

static PENDING_WRITES: LazyLock<PendingWrites> = LazyLock::new(PendingWrites::default);

/// Writer thread body, separate for tests. Batch entries are released even after a failed
/// commit so they do not hold the budget forever.
fn run_thumb_writer(
    db: &ThumbDb,
    rx: &std::sync::mpsc::Receiver<ThumbWrite>,
    pending: &PendingWrites,
) {
    let mut last_durable = std::time::Instant::now();
    while let Ok(first) = rx.recv() {
        let mut batch = Vec::with_capacity(THUMB_BATCH_MAX);
        let mut barrier = None;
        match first {
            ThumbWrite::Entry(entry) => batch.push(entry),
            ThumbWrite::Barrier(closing) => barrier = Some(closing),
        }

        // The channel preserves order, so everything before the barrier is in the batch.
        let deadline = std::time::Instant::now() + THUMB_BATCH_WINDOW;
        while barrier.is_none() && batch.len() < THUMB_BATCH_MAX {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left) {
                Ok(ThumbWrite::Entry(entry)) => batch.push(entry),
                Ok(ThumbWrite::Barrier(closing)) => barrier = Some(closing),
                Err(_) => break,
            }
        }

        let durable = barrier.is_some() || last_durable.elapsed() >= DURABLE_COMMIT_INTERVAL;
        let committed = commit_batch(&db.db.read(), &batch, durable);
        match &committed {
            Ok(()) if durable => last_durable = std::time::Instant::now(),
            Ok(()) => {}
            Err(e) => tracing::warn!(
                "thumb cache: batch of {} entries not written: {e}",
                batch.len()
            ),
        }
        pending.release(&batch);

        match barrier {
            Some(Barrier::Flush(sender)) => {
                let _ = sender.send(committed.is_ok());
            }
            Some(Barrier::Clear(sender)) => {
                let _ = sender.send(clear_database(db, unix_now_secs()));
            }
            None => {}
        }
    }
}

/// Deletes every thumbnail and the content epochs no longer needed, then compacts the file, so
/// the freed pages return to the disk.
fn clear_database(cache: &ThumbDb, now_secs: u64) -> Result<(), redb::Error> {
    {
        let db = cache.db.read();
        let txn = db.begin_write()?;
        txn.delete_table(THUMBS_TABLE)?;
        txn.delete_table(THUMBS_BY_AGE_TABLE)?;
        txn.delete_table(THUMBS_META_TABLE)?;
        txn.commit()?;
        drop_stale_epochs(
            &db,
            now_secs,
            MAX_STORED_EPOCHS,
            crate::content_epochs::first_of_session(),
        )?;
    }
    cache
        .lock_for_compaction()?
        .db
        .compact(redb::CompactionMode::Balanced)?;
    Ok(())
}

/// Deletes the disk thumbnail cache and returns how many bytes its file shrank by, `None` without
/// a disk cache.
#[tauri::command]
pub async fn clear_thumb_cache() -> CommandResult<Option<u64>> {
    crate::blocking::spawn(clear_thumb_cache_sync)
        .await
        .context("Task failed")?
}

fn clear_thumb_cache_sync() -> CommandResult<Option<u64>> {
    let (Some(tx), Some(path)) = (THUMB_WRITER.as_ref(), thumb_db_path()) else {
        return Ok(None);
    };
    let file_size = || std::fs::metadata(&path).map_or(0, |metadata| metadata.len());
    let before = file_size();
    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
    tx.send(ThumbWrite::Barrier(Barrier::Clear(reply_tx)))
        .map_err(|_| {
            CommandError::new(ErrorCode::Internal, "The thumbnail cache writer stopped")
        })?;
    reply_rx
        .recv()
        .map_err(|_| CommandError::new(ErrorCode::Internal, "The thumbnail cache writer stopped"))?
        .map_err(|e| {
            CommandError::new(
                ErrorCode::Internal,
                format!("Failed to clear the thumbnail cache: {e}"),
            )
        })?;
    Ok(Some(before.saturating_sub(file_size())))
}

fn thumb_cache_put(key: u128, w: u32, h: u32, thumbnail: &[u8]) {
    let Some(tx) = THUMB_WRITER.as_ref() else {
        return;
    };
    #[cfg(test)]
    tests::count(&tests::WRITTEN, key);
    let entry: Arc<[u8]> = pack_entry(w, h, thumbnail).into();
    PENDING_WRITES.hold(key, &entry);
    let write = ThumbWrite::Entry((key, entry));
    // The writer is compacting, and a full queue would stall the decode until it finishes.
    let rejected = if THUMB_DB.as_ref().is_some_and(ThumbDb::is_compacting) {
        match tx.try_send(write) {
            Ok(()) => None,
            Err(
                std::sync::mpsc::TrySendError::Full(write)
                | std::sync::mpsc::TrySendError::Disconnected(write),
            ) => Some(write),
        }
    } else {
        tx.send(write)
            .err()
            .map(|std::sync::mpsc::SendError(write)| write)
    };
    if let Some(ThumbWrite::Entry(lost)) = rejected {
        PENDING_WRITES.release(std::slice::from_ref(&lost));
    }
}

/// Waits for the writer to commit everything durably. Called on exit, since the queue and
/// non-durable commits after the last durable one would be lost.
pub fn flush_thumb_cache() {
    let deadline = std::time::Instant::now() + THUMB_FLUSH_TIMEOUT;
    if LazyLock::get(&THUMB_WRITER).is_none() && !crate::content_epochs::has_unsaved() {
        return;
    }
    let flushed = match opened_until(deadline, || THUMB_WRITER.as_ref()) {
        Some(Some(tx)) => flush_until(tx, deadline),
        Some(None) => return,
        None => false,
    };
    if !flushed {
        tracing::warn!("thumb cache: the last writes were not committed in time");
    }
}

/// The result of `open`, or `None` past `deadline`. The first access to the cache may recover its
/// file, which has no bound of its own.
fn opened_until<T: Send + 'static>(
    deadline: std::time::Instant,
    open: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (opened_tx, opened_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = opened_tx.send(open());
    });
    opened_rx
        .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
        .ok()
}

const THUMB_FLUSH_RETRY: std::time::Duration = std::time::Duration::from_millis(10);

/// Queues a flush and waits for its commit, both until `deadline`, and returns whether everything
/// was committed. A failed commit is retried, since it keeps the content epochs for the next one.
fn flush_until(tx: &std::sync::mpsc::SyncSender<ThumbWrite>, deadline: std::time::Instant) -> bool {
    let left = || deadline.saturating_duration_since(std::time::Instant::now());
    loop {
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        match tx.try_send(ThumbWrite::Barrier(Barrier::Flush(ack_tx))) {
            Ok(()) => match ack_rx.recv_timeout(left()) {
                Ok(true) => return true,
                Ok(false) => {}
                Err(_) => return false,
            },
            Err(std::sync::mpsc::TrySendError::Disconnected(_)) => return false,
            Err(std::sync::mpsc::TrySendError::Full(_)) => {}
        }
        if left().is_zero() {
            return false;
        }
        std::thread::sleep(THUMB_FLUSH_RETRY);
    }
}

enum ThumbOutcome {
    Ok(u32, u32, Vec<u8>),
    Fail(String),
    /// Cancelled. The file is fine, so the caller must ask again rather than show a broken tile.
    Dropped,
    /// The file may still be being written ([`is_being_written`]); the caller asks again later.
    Deferred,
}

impl ThumbOutcome {
    /// Payload length, which [`ChunkSender`] uses to decide when to flush without building the
    /// envelope.
    fn payload_len(&self) -> usize {
        match self {
            Self::Ok(_, _, data) => data.len(),
            Self::Fail(message) => message.len(),
            Self::Dropped | Self::Deferred => 0,
        }
    }
}

/// How long after the last write a file counts as unfinished; a decode of a partial file would
/// be cached under the finished file's key, as mtime has one-second precision.
const SETTLE_WINDOW: std::time::Duration = std::time::Duration::from_secs(2);

fn is_being_written(path: &str) -> bool {
    std::fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| std::time::SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < SETTLE_WINDOW)
}

/// Binary envelope, little-endian: `[u32 count]`, then per entry `[u32 path_len][path]` and
/// `[u8 status: 1 ok | 2 error | 3 dropped | 4 deferred]`.
/// ok: `[u32 w][u32 h][u32 len][webp]`; error: `[u32 len][utf8 message]`.
/// The envelope ends with `[u8 final]`, 1 for the last chunk of a stream.
fn encode_envelope(
    entries: Vec<(String, ThumbOutcome)>,
    final_chunk: bool,
) -> tauri::ipc::Response {
    tauri::ipc::Response::new(encode_envelope_bytes(entries, final_chunk))
}

fn encode_envelope_bytes(entries: Vec<(String, ThumbOutcome)>, final_chunk: bool) -> Vec<u8> {
    let mut buf = Vec::with_capacity(entries.iter().fold(9, |acc, (p, o)| {
        acc + 9
            + p.len()
            + match o {
                ThumbOutcome::Ok(_, _, d) => d.len() + 13,
                ThumbOutcome::Fail(m) => m.len() + 4,
                ThumbOutcome::Dropped | ThumbOutcome::Deferred => 0,
            }
    }));
    buf.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for (path, outcome) in entries {
        let p = path.as_bytes();
        buf.extend_from_slice(&(p.len() as u32).to_le_bytes());
        buf.extend_from_slice(p);
        match outcome {
            ThumbOutcome::Ok(w, h, data) => {
                buf.push(1);
                buf.extend_from_slice(&w.to_le_bytes());
                buf.extend_from_slice(&h.to_le_bytes());
                buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
                buf.extend_from_slice(&data);
            }
            ThumbOutcome::Fail(msg) => {
                buf.push(2);
                let m = msg.as_bytes();
                buf.extend_from_slice(&(m.len() as u32).to_le_bytes());
                buf.extend_from_slice(m);
            }
            ThumbOutcome::Dropped => buf.push(3),
            ThumbOutcome::Deferred => buf.push(4),
        }
    }
    buf.push(u8::from(final_chunk));
    buf
}

/// Below 80 WebP shows blocking on flat fills; above 90 entries double in size with no visible
/// gain at tile size.
const THUMB_WEBP_QUALITY: f32 = 85.0;

/// libwebp speed/size trade-off (0 fastest, 6 smallest). Folder warm-up is encoder-bound and
/// methods 4 and 6 differ by a few percent in size.
const THUMB_WEBP_METHOD: u8 = 4;

use crate::pixel_source::WEBP_MAX_SIDE;

/// Takes the frame by value so `into_rgba8` is copy-free for the usual `ImageRgba8` source.
/// WebP is used for alpha; JPEG 4:2:0 would blur colored edges.
fn encode_thumbnail(img: DynamicImage) -> CommandResult<(u32, u32, Vec<u8>)> {
    let rgba = img.into_rgba8();
    let (w, h) = rgba.dimensions();
    encode_rgba_thumbnail(rgba.as_raw(), w, h)
}

fn encode_rgba_thumbnail(rgba: &[u8], w: u32, h: u32) -> CommandResult<(u32, u32, Vec<u8>)> {
    if w > WEBP_MAX_SIDE || h > WEBP_MAX_SIDE {
        return Err(CommandError::new(
            ErrorCode::EncodeFailed,
            format!("Thumbnail {w}x{h} too large to encode"),
        ));
    }

    let data = webpx::Encoder::new_rgba(rgba, w, h)
        .quality(THUMB_WEBP_QUALITY)
        .method(THUMB_WEBP_METHOD)
        .encode(webpx::Unstoppable)
        .context("Failed to encode WebP thumbnail")?;

    Ok((w, h, data))
}

/// Fits the frame into `max_width`×`max_height`, keeping a smaller frame as is.
pub(crate) fn fast_resize(
    img: DynamicImage,
    max_width: u32,
    max_height: u32,
    use_fast_filter: bool,
) -> CommandResult<DynamicImage> {
    let (src_width, src_height) = (img.width(), img.height());

    let scale = (max_width as f32 / src_width as f32).min(max_height as f32 / src_height as f32);
    let dst_width = ((src_width as f32 * scale).round() as u32).max(1);
    let dst_height = ((src_height as f32 * scale).round() as u32).max(1);

    if src_width <= dst_width && src_height <= dst_height {
        return Ok(img);
    }
    resize_to(img, (dst_width, dst_height), use_fast_filter)
}

/// Resizes the frame to exactly `target`.
pub(crate) fn resize_to(
    img: DynamicImage,
    target: (u32, u32),
    use_fast_filter: bool,
) -> CommandResult<DynamicImage> {
    let algorithm = if use_fast_filter {
        fir::ResizeAlg::Nearest
    } else {
        fir::ResizeAlg::Convolution(fir::FilterType::Lanczos3)
    };
    let source = (img.width(), img.height());
    let (dst_width, dst_height) = target;
    let missing = || CommandError::from("Failed to create result image");

    // 8-bit frames are resized in their own pixel type, without a copy to RGBA.
    Ok(match img {
        DynamicImage::ImageRgb8(rgb) => DynamicImage::ImageRgb8(
            image::RgbImage::from_raw(
                dst_width,
                dst_height,
                resize_pixels::<fir::pixels::U8x3>(rgb.into_raw(), source, target, algorithm)?,
            )
            .ok_or_else(missing)?,
        ),
        DynamicImage::ImageLuma8(luma) => DynamicImage::ImageLuma8(
            image::GrayImage::from_raw(
                dst_width,
                dst_height,
                resize_pixels::<fir::pixels::U8>(luma.into_raw(), source, target, algorithm)?,
            )
            .ok_or_else(missing)?,
        ),
        DynamicImage::ImageLumaA8(luma) => DynamicImage::ImageLumaA8(
            image::GrayAlphaImage::from_raw(
                dst_width,
                dst_height,
                resize_pixels::<fir::pixels::U8x2>(luma.into_raw(), source, target, algorithm)?,
            )
            .ok_or_else(missing)?,
        ),
        other => DynamicImage::ImageRgba8(
            image::RgbaImage::from_raw(
                dst_width,
                dst_height,
                resize_pixels::<fir::pixels::U8x4>(
                    other.into_rgba8().into_raw(),
                    source,
                    target,
                    algorithm,
                )?,
            )
            .ok_or_else(missing)?,
        ),
    })
}

/// Alpha is premultiplied in place and undone on the smaller frame, avoiding the full source
/// copy that `Resizer` makes with alpha enabled. Nearest neighbor skips both steps.
fn resize_pixels<P: fir::PixelTrait>(
    mut pixels: Vec<u8>,
    (src_width, src_height): (u32, u32),
    (dst_width, dst_height): (u32, u32),
    algorithm: fir::ResizeAlg,
) -> CommandResult<Vec<u8>> {
    let mut source = fir::images::TypedImage::<P>::from_buffer(src_width, src_height, &mut pixels)
        .context("Failed to create source image")?;
    let blends_alpha = matches!(P::pixel_type(), fir::PixelType::U8x2 | fir::PixelType::U8x4)
        && !matches!(algorithm, fir::ResizeAlg::Nearest);
    let alpha = fir::MulDiv::default();
    if blends_alpha {
        alpha
            .multiply_alpha_inplace_typed(&mut source)
            .context("Failed to premultiply alpha")?;
    }

    let mut resized = vec![0; dst_width as usize * dst_height as usize * P::size()];
    let mut target = fir::images::TypedImage::<P>::from_buffer(dst_width, dst_height, &mut resized)
        .context("Failed to create result image")?;
    fir::Resizer::new()
        .resize_typed(
            &source,
            &mut target,
            &fir::ResizeOptions::new()
                .resize_alg(algorithm)
                .use_alpha(false),
        )
        .context("Failed to resize")?;
    if blends_alpha {
        alpha
            .divide_alpha_inplace_typed(&mut target)
            .context("Failed to restore alpha")?;
    }
    Ok(resized)
}

fn resize_and_encode(
    img: DynamicImage,
    width: u32,
    height: u32,
) -> CommandResult<(u32, u32, Vec<u8>)> {
    let use_fast = width <= 100 && height <= 100;
    let thumbnail_img = fast_resize(img, width, height, use_fast)?;
    encode_thumbnail(thumbnail_img)
}

/// Stores a generation result. The key is precomputed: the batch path already has it from the
/// cache read.
fn remember_result(
    path: &str,
    key: u128,
    result: CommandResult<(u32, u32, Vec<u8>)>,
) -> CommandResult<(u32, u32, Vec<u8>)> {
    #[cfg(test)]
    tests::count(&tests::GENERATED, key);
    match result {
        Ok((w, h, thumbnail)) => {
            thumb_cache_put(key, w, h, &thumbnail);
            Ok((w, h, thumbnail))
        }
        Err(error) => {
            if failure_is_permanent(&ext_of(path), &error) && !is_being_written(path) {
                remember_failure(key, &error);
            }
            Err(error)
        }
    }
}

/// Zero dimensions mark a remembered failure; they cannot be a success, since [`fast_resize`]
/// never returns a side below one and [`ensure_thumbnail_size`] rejects a zero request.
fn cached_outcome(hit: (u32, u32, Vec<u8>)) -> ThumbOutcome {
    match hit {
        (0, 0, message) => ThumbOutcome::Fail(String::from_utf8_lossy_owned(message)),
        (w, h, data) => ThumbOutcome::Ok(w, h, data),
    }
}

/// Only failures that depend on the bytes and this build are remembered, not I/O errors or
/// system-codec formats (HEIC, HEIF, AVIF, RAW), whose codec can be installed later.
fn failure_is_permanent(ext: &str, error: &CommandError) -> bool {
    if matches!(ext, "heic" | "heif" | "avif") || is_raw_format(ext) {
        return false;
    }
    matches!(
        error.code(),
        ErrorCode::UnsupportedFormat
            | ErrorCode::DecodeFailed
            | ErrorCode::EncodeFailed
            | ErrorCode::ImageTooLarge
            | ErrorCode::FileTooLarge
    )
}

/// Caches a failure as zero dimensions with the error text as a non-empty body; an empty one
/// is the source-dimensions pseudo-entry ([`cached_dimensions`]).
fn remember_failure(key: u128, error: &CommandError) {
    let message = error.to_string();
    if message.is_empty() {
        return;
    }
    thumb_cache_put(key, 0, 0, message.as_bytes());
}

/// Generation without a memory budget, for tests that need the result itself.
#[cfg(test)]
fn generate_thumbnail_bytes(
    path: &str,
    width: u32,
    height: u32,
) -> CommandResult<(u32, u32, Vec<u8>)> {
    match begin_thumbnail(path, width, height) {
        ThumbStep::Done(result) => result,
        ThumbStep::FullDecode(decode) => {
            decode.run(path, SourceVersion::of(path, None), width, height)
        }
    }
}

enum ThumbStep {
    Done(CommandResult<(u32, u32, Vec<u8>)>),
    FullDecode(FullDecode),
}

/// Handles paths that need memory on the order of the thumbnail (SVG, shell thumbnail, WIC
/// scaled decode); anything holding the whole source frame becomes a [`FullDecode`].
fn begin_thumbnail(path: &str, width: u32, height: u32) -> ThumbStep {
    let ext = ext_of(path);

    if ext == "svg" {
        return ThumbStep::Done(generate_svg_thumbnail(path, width, height));
    }

    if is_raw_format(&ext) {
        return ThumbStep::FullDecode(FullDecode::new(path, ext, &raw_header(path)));
    }

    let header = SourceHeader::read(path, &ext);

    #[cfg(windows)]
    {
        // For a GIF this walks the whole file.
        let opaque = !header.has_alpha(path, &ext);
        // The shell cache misses edits that keep the mtime and would return the old preview.
        if crate::windows_thumbnail::supports_shell_thumbnail(&ext)
            && content_epoch(path) == 0
            && opaque
            && let Ok(img) =
                crate::windows_thumbnail::get_shell_thumbnail_image(path, width, height)
        {
            return ThumbStep::Done(resize_and_encode(img, width, height));
        }

        // Transparent BMP, PNG and files misnamed `.jpg` stay with `image`. WIC alpha handling is
        // unverified.
        let large_opaque_png = ext == "png"
            && opaque
            && header
                .dimensions
                .is_some_and(|(w, h)| u64::from(w) * u64::from(h) >= PNG_WIC_MIN_PIXELS);
        if (matches!(ext.as_str(), "tif" | "tiff")
            || (matches!(ext.as_str(), "jpg" | "jpeg" | "bmp") && opaque)
            || large_opaque_png
            || header.is_oversized())
            && !wic_holds_whole_frame(&ext)
            && let Some(bytes) = wic_scaled_thumbnail(path, width, height)
        {
            return ThumbStep::Done(Ok(bytes));
        }
    }

    ThumbStep::FullDecode(FullDecode::new(path, ext, &header))
}

/// Header of the embedded RAW preview, an RGB JPEG that the decode turns upright.
fn raw_header(path: &str) -> SourceHeader {
    let preview = crate::raw_preview::preview_geometry(path);
    SourceHeader {
        color_type: preview.map(|_| image::ColorType::Rgb8),
        dimensions: preview.map(|(dimensions, _)| dimensions),
        quarter_turn: preview.is_some_and(|(_, orientation)| swaps_axes(orientation)),
    }
}

/// Area from which an opaque PNG is scaled through WIC instead of decoded by `image`. Measured
/// with `probe_thumbnail_decode_peak`: `image` wins up to 48 MP, they tie at 64 MP, WIC wins at
/// 108 MP and uses about 1 MiB against three quarters of an RGBA frame.
#[cfg(windows)]
const PNG_WIC_MIN_PIXELS: u64 = 64_000_000;

/// System codecs for HEIC, HEIF and AVIF cannot scale while decoding and return the whole
/// frame, so this path waits for the memory budget like `image`.
#[cfg(windows)]
fn wic_holds_whole_frame(ext: &str) -> bool {
    matches!(ext, "heic" | "heif" | "avif")
}

/// HEIC, HEIF and AVIF have no other decoder; opaque WebP is four times faster through WIC but
/// the codec holds the whole frame.
#[cfg(windows)]
fn wic_decodes_first(path: &str, ext: &str, header: &SourceHeader) -> bool {
    wic_holds_whole_frame(ext) || (ext == "webp" && !header.has_alpha(path, ext))
}

/// Peak MiB of a system-codec decode of `path` when the codec holds the whole frame, `None`
/// when it scales while decoding.
#[cfg(windows)]
pub(crate) fn wic_whole_frame_footprint_mib(path: &str, ext: &str) -> Option<u32> {
    wic_holds_whole_frame(ext).then(|| {
        FullDecode::new(path, ext.to_string(), &SourceHeader::read(path, ext)).footprint_mib
    })
}

/// Peak MiB of decoding `path` as the viewer shows it, a frame of `dimensions`.
pub(crate) fn full_decode_footprint_mib(path: &str, dimensions: Option<(u32, u32)>) -> u32 {
    let ext = container_ext(path);
    let header = if is_raw_format(&ext) {
        let preview = raw_header(path);
        // A preview of another size is not the shown frame: the sensor is developed.
        let color_type = preview
            .color_type
            .filter(|_| preview.dimensions == dimensions);
        SourceHeader {
            color_type,
            ..preview
        }
    } else {
        SourceHeader::read(path, &ext)
    };
    decode_footprint_mib(path, &ext, &header, dimensions)
}

fn decode_footprint_mib(
    path: &str,
    ext: &str,
    header: &SourceHeader,
    dimensions: Option<(u32, u32)>,
) -> u32 {
    crate::commands::image::frame_footprint_mib(path, dimensions)
        .saturating_mul(full_decode_quarters(ext, header))
        .div_ceil(4)
}

/// Peak memory of a full decode, in quarters of an RGBA8 frame. Decoder overheads are
/// allocation peaks from `probe_thumbnail_decode_peak`, minus ~15 MiB of COM and WIC.
fn full_decode_quarters(ext: &str, header: &SourceHeader) -> u32 {
    // 225 MiB for a 32 MiB RGBA8 frame.
    const JXL_DECODER: u32 = 28;
    // WIC: 103–129 MiB for a 47 MiB frame from 12 MP iPhone and iPad files.
    const HEIF_DECODER: u32 = 10;
    // AVIF through WIC: 177 MiB at 6000×4000. Also covers RAW developed by the system codec.
    const WITHOUT_PIXEL_TYPE: u32 = 8;
    // 8000×6000 RGB WebP: 227 MiB for a 137 MiB frame.
    const WEBP_DECODER: u32 = 2;
    match ext {
        "jxl" => return JXL_DECODER,
        "heic" | "heif" => return HEIF_DECODER,
        _ => {}
    }
    let Some(color_type) = header.color_type else {
        return WITHOUT_PIXEL_TYPE;
    };
    let frame = u32::from(color_type.bytes_per_pixel());
    let decoder = if ext == "webp" { WEBP_DECODER } else { 0 };
    let converted = if color_type.bytes_per_pixel() == color_type.channel_count() {
        0
    } else {
        4
    };
    let rotated = if header.quarter_turn { frame } else { 0 };
    frame + decoder.max(converted).max(rotated)
}

/// Full source decode deferred until a share of [`THUMBNAIL_MEMORY`] is available.
struct FullDecode {
    ext: String,
    footprint_mib: u32,
    /// Try the system codec first ([`wic_decodes_first`]).
    wic_first: bool,
}

impl FullDecode {
    /// Dimensions missing from the `image` header (HEIC, AVIF, RAW without preview) come from
    /// the system codec; RAW is developed at full sensor size.
    fn new(path: &str, ext: String, header: &SourceHeader) -> Self {
        let dimensions = header.dimensions;
        #[cfg(windows)]
        let dimensions = dimensions.or_else(|| crate::windows_wic::frame_dimensions(path).ok());
        let footprint_mib = decode_footprint_mib(path, &ext, header, dimensions);
        #[cfg(windows)]
        let wic_first = wic_decodes_first(path, &ext, header);
        #[cfg(not(windows))]
        let wic_first = false;
        Self {
            ext,
            footprint_mib,
            wic_first,
        }
    }

    /// Capped at the budget so a frame larger than it can still acquire a share.
    fn permits(&self) -> u32 {
        self.footprint_mib.min(THUMBNAIL_MEMORY_BUDGET_MIB)
    }

    fn run(
        &self,
        path: &str,
        version: SourceVersion,
        width: u32,
        height: u32,
    ) -> CommandResult<(u32, u32, Vec<u8>)> {
        if is_raw_format(&self.ext) {
            return generate_raw_thumbnail(path, version.dimensions_key(path), width, height);
        }

        // A WIC failure (e.g. WebP without the Store codec) falls through to `image`.
        #[cfg(windows)]
        if self.wic_first
            && let Some(bytes) = wic_scaled_thumbnail(path, width, height)
        {
            return Ok(bytes);
        }

        if self.ext == "jxl" {
            let img = crate::commands::image::jxl_frame(path)?;
            return resize_and_encode(img, width, height);
        }

        let img = crate::commands::image::decode_oriented(path)?;
        resize_and_encode(img, width, height)
    }
}

/// Thumbnail path decisions from the parsed header.
impl SourceHeader {
    /// A side above the application limit makes a regular decode fail, yet the file still
    /// needs a thumbnail.
    fn is_oversized(&self) -> bool {
        self.dimensions
            .is_some_and(|(w, h)| crate::utils::exceeds_max_dimensions(w, h))
    }

    /// The system thumbnail is unusable with alpha: its premultiplied `HBITMAP` cannot separate
    /// real transparency from a zero placeholder, so it would turn black. Palette with `tRNS`
    /// and gray with alpha count, as the decoder converts them to RGBA.
    #[cfg(windows)]
    fn has_alpha(&self, path: &str, ext: &str) -> bool {
        // `GifDecoder::color_type()` in `image` 0.25 is always `Rgba8`.
        if ext == "gif" {
            return crate::frames::gif_declares_transparency(path).unwrap_or(true);
        }
        self.color_type.is_some_and(image::ColorType::has_alpha)
    }
}

#[cfg(windows)]
fn wic_scaled_thumbnail(path: &str, width: u32, height: u32) -> Option<(u32, u32, Vec<u8>)> {
    let target = width.max(height);
    let img = crate::windows_wic::decode_scaled_oriented(path, target).ok()?;
    resize_and_encode(img, width, height).ok()
}

fn into_outcome(result: CommandResult<(u32, u32, Vec<u8>)>) -> ThumbOutcome {
    match result {
        Ok((w, h, data)) => ThumbOutcome::Ok(w, h, data),
        Err(e) => ThumbOutcome::Fail(e.to_string()),
    }
}

#[derive(serde::Serialize)]
pub struct DimensionsResult {
    pub path: String,
    pub width: u32,
    pub height: u32,
}

/// Source dimensions live under the pseudo-key (path, 0, 0): `w`/`h` in the header of an entry
/// with an empty body.
fn cached_dimensions(hit: Option<(u32, u32, Vec<u8>)>) -> Option<(u32, u32)> {
    match hit {
        Some((w, h, data)) if data.is_empty() => Some((w, h)),
        _ => None,
    }
}

fn read_and_cache_dimensions(path: &str, key: u128) -> (u32, u32) {
    if crate::archive::ensure_ready_blocking(path).is_err() {
        return (0, 0);
    }

    match read_source_dimensions(path) {
        Some((w, h)) if w > 0 && h > 0 => {
            thumb_cache_put(key, w, h, &[]);
            (w, h)
        }
        // Failures are not cached; the file may be only temporarily locked.
        _ => (0, 0),
    }
}

/// Pool for probe passes. The global rayon pool would take all cores and disk slots and starve
/// `load_image` of the current image.
static PROBE_POOL: LazyLock<Option<rayon::ThreadPool>> =
    LazyLock::new(|| build_probe_pool(crate::utils::half_of_cores()));

/// Pool for media with a mechanical head: parallel header reads cause seek thrashing, and two
/// threads beat eight.
static PROBE_POOL_SEEK_PENALTY: LazyLock<Option<rayon::ThreadPool>> =
    LazyLock::new(|| build_probe_pool(2));

fn build_probe_pool(num_threads: usize) -> Option<rayon::ThreadPool> {
    match rayon::ThreadPoolBuilder::new()
        .num_threads(num_threads)
        .thread_name(|i| format!("thumb-probe-{i}"))
        .build()
    {
        Ok(pool) => Some(pool),
        Err(e) => {
            tracing::warn!("probe pool of {num_threads} threads not created: {e}");
            None
        }
    }
}

/// A batch comes from one folder, so the medium is taken from its first path.
fn probe_pool(sample_path: Option<&str>) -> Option<&'static rayon::ThreadPool> {
    let pool = if sample_path.is_some_and(crate::commands::directory::has_seek_penalty) {
        &PROBE_POOL_SEEK_PENALTY
    } else {
        &PROBE_POOL
    };
    pool.as_ref()
}

/// Without a pool (its build failed) the work runs on the calling thread.
fn run_in_pool<T: Send>(pool: Option<&rayon::ThreadPool>, op: impl FnOnce() -> T + Send) -> T {
    match pool {
        Some(pool) => pool.install(op),
        None => op(),
    }
}

/// Header-only dimensions of a batch for a stable masonry layout; `0 × 0` means unknown. No
/// `BACKGROUND_DECODE_SLOTS` slot is taken: [`PROBE_POOL`] bounds the work, and queueing would
/// delay the layout behind full decodes. Cancellable by `request_id` ([`cancel_batches`]).
///
/// [`cancel_batches`]: crate::commands::cancel::cancel_batches
#[tauri::command]
pub async fn probe_image_dimensions(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    entries: Vec<ThumbSource>,
) -> CommandResult<Vec<DimensionsResult>> {
    // The guard lives for the whole command; the frontend cancels through its registry entry.
    let guard = cancel.begin(request_id);
    let cancelled = guard.token();
    crate::blocking::spawn(move || {
        let pool = probe_pool(entries.first().map(|entry| entry.path.as_str()));
        run_in_pool(pool, move || {
            let keys = cache_keys(&entries, &cache_versions(&entries), 0, 0);
            let hits = thumb_cache_get_many(&keys);

            entries
                .into_par_iter()
                .map(|entry| entry.path)
                .zip(keys)
                .zip(hits)
                .map(|((path, key), hit)| {
                    let (width, height) = cached_dimensions(hit).unwrap_or_else(|| {
                        if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                            (0, 0)
                        } else {
                            read_and_cache_dimensions(&path, key)
                        }
                    });
                    DimensionsResult {
                        path,
                        width,
                        height,
                    }
                })
                .collect()
        })
    })
    .await
    .context("Task failed")
}

/// A requested file with what the directory listing already knows, so the cache key is built
/// from `fileSize`/`modified` without `fs::metadata`.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbSource {
    pub path: String,
    pub file_size: u64,
    pub modified: u64,
}

/// Results buffered before a channel send, and the size that forces an early send. Each send
/// costs a `webview.eval` plus a separate IPC request for a body above a kilobyte.
const CHUNK_MAX_ENTRIES: usize = 8;
const CHUNK_MAX_BYTES: usize = 512 * 1024;

/// Buffers results and sends them to the channel in chunks.
struct ChunkSender {
    channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    buffered: Vec<(String, ThumbOutcome)>,
    bytes: usize,
}

impl ChunkSender {
    fn new(channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>) -> Self {
        Self {
            channel,
            buffered: Vec::with_capacity(CHUNK_MAX_ENTRIES),
            bytes: 0,
        }
    }

    fn push(&mut self, entry: (String, ThumbOutcome)) -> CommandResult<()> {
        self.bytes += entry.1.payload_len();
        self.buffered.push(entry);
        if self.buffered.len() >= CHUNK_MAX_ENTRIES || self.bytes >= CHUNK_MAX_BYTES {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> CommandResult<()> {
        if self.buffered.is_empty() {
            return Ok(());
        }
        self.send(false)
    }

    /// Sends the paths left without a result and marks the last chunk. The end flag travels in
    /// the channel because channel messages reach the webview after the command's reply.
    fn finish(mut self, dropped: Vec<String>) -> CommandResult<()> {
        for path in dropped {
            self.push((path, ThumbOutcome::Dropped))?;
        }
        self.send(true)
    }

    fn send(&mut self, final_chunk: bool) -> CommandResult<()> {
        let bytes = encode_envelope_bytes(std::mem::take(&mut self.buffered), final_chunk);
        self.bytes = 0;
        // A failure means the window is gone, so there is no one to continue for.
        self.channel
            .send(tauri::ipc::InvokeResponseBody::Raw(bytes))
            .context("Thumbnail channel send failed")?;
        Ok(())
    }
}

/// MiB that full thumbnail decodes may hold at once; `BACKGROUND_DECODE_SLOTS` bounds only the
/// task count. Separate from the prefetch budget (`PREFETCH_MEMORY`) so neither starves the other.
const THUMBNAIL_MEMORY_BUDGET_MIB: u32 = 1024;

/// One per process: thumbnail sets overlap while scrolling, and per-set budgets would add up.
static THUMBNAIL_MEMORY: LazyLock<Arc<tokio::sync::Semaphore>> = LazyLock::new(|| {
    Arc::new(tokio::sync::Semaphore::new(
        THUMBNAIL_MEMORY_BUDGET_MIB as usize,
    ))
});

/// Handling of a file that may still be being written ([`is_being_written`]).
#[derive(Clone, Copy)]
enum UnfinishedFile {
    /// Defer; a batch caller asks again later.
    Defer,
    /// Generate now; a single caller has no way to ask again.
    Generate,
}

/// First step of miss generation: under a decode slot, without the memory budget.
enum MissStep {
    /// `None`: the request was cancelled and nothing was computed.
    Settled(Option<ThumbOutcome>),
    FullDecode(FullDecode),
}

/// Rereads the cache under the key turn; warm-up or a neighboring set may have filled the miss
/// while this one queued.
fn first_miss_step(
    miss: &ThumbMiss,
    width: u32,
    height: u32,
    turn: &Holder<'_>,
    unfinished: UnfinishedFile,
) -> MissStep {
    if turn.abandoned() {
        return MissStep::Settled(None);
    }
    if let Some(hit) = thumb_cache_get(miss.key) {
        return MissStep::Settled(Some(cached_outcome(hit)));
    }
    if matches!(unfinished, UnfinishedFile::Defer) && is_being_written(&miss.path) {
        return MissStep::Settled(Some(ThumbOutcome::Deferred));
    }
    match crate::archive::ensure_ready_unless(&miss.path, &|| turn.abandoned()) {
        Ok(()) => {}
        Err(error) if error.code() == ErrorCode::Cancelled => return MissStep::Settled(None),
        Err(error) => return MissStep::Settled(Some(ThumbOutcome::Fail(error.to_string()))),
    }
    match begin_thumbnail(&miss.path, width, height) {
        ThumbStep::Done(result) => MissStep::Settled(Some(into_outcome(remember_result(
            &miss.path, miss.key, result,
        )))),
        ThumbStep::FullDecode(decode) => MissStep::FullDecode(decode),
    }
}

/// Miss path and its outcome; `None` if the request was cancelled and nothing was computed.
type MissResult = CommandResult<(String, Option<ThumbOutcome>)>;

/// Miss generation for the single, streaming and warm-up paths. The slot is released while a full
/// decode waits for its [`THUMBNAIL_MEMORY`] share, which is known only after reading the header.
/// The key turn is held until the result is cached; `None` means every requester gave up.
/// Not cancel-safe: dropping the future discards the computed thumbnail.
async fn generate_miss(
    slot: tokio::sync::OwnedSemaphorePermit,
    turn: Holder<'static>,
    miss: ThumbMiss,
    width: u32,
    height: u32,
    unfinished: UnfinishedFile,
) -> MissResult {
    let (turn, miss, step) = crate::blocking::spawn(move || {
        let step = first_miss_step(&miss, width, height, &turn, unfinished);
        drop(slot);
        (turn, miss, step)
    })
    .await
    .context("Task failed")?;

    let decode = match step {
        MissStep::Settled(outcome) => return Ok((miss.path, outcome)),
        MissStep::FullDecode(decode) => decode,
    };

    let memory = THUMBNAIL_MEMORY
        .clone()
        .acquire_many_owned(decode.permits())
        .await
        .context("Semaphore acquire failed")?;
    let slot = BACKGROUND_DECODE_SLOTS
        .clone()
        .acquire_owned()
        .await
        .context("Semaphore acquire failed")?;
    crate::blocking::spawn(move || {
        let outcome = if turn.abandoned() {
            None
        } else {
            let result = decode.run(&miss.path, miss.version, width, height);
            Some(into_outcome(remember_result(&miss.path, miss.key, result)))
        };
        drop(turn);
        drop(slot);
        drop(memory);
        (miss.path, outcome)
    })
    .await
    .context("Task failed")
}

/// Miss queues by cache key. The key covers path, size, mtime, content epoch and thumbnail
/// size, so only identical work shares a queue.
static MISS_TURNS: LazyLock<KeyTurns> = LazyLock::new(KeyTurns::default);

/// A miss's place in its key's queue.
enum MissTurn {
    /// The queue is free and the slot is already taken, in set order.
    Lead(Holder<'static>, tokio::sync::OwnedSemaphorePermit),
    /// Another request holds the key. No slot is held: waiters with slots could occupy them
    /// all, and the holder, which released its own during the budget wait, could not regain it.
    Wait(Ticket<'static>),
}

impl MissTurn {
    /// Waits for a slot only when the queue is free, since waiting for another decode would hold a
    /// whole set behind one file.
    async fn enter(key: u128, cancelled: Arc<AtomicBool>) -> CommandResult<Self> {
        Ok(match MISS_TURNS.enter(key, cancelled).try_take() {
            Ok(turn) => {
                let slot = BACKGROUND_DECODE_SLOTS
                    .clone()
                    .acquire_owned()
                    .await
                    .context("Semaphore acquire failed")?;
                Self::Lead(turn, slot)
            }
            Err(ticket) => Self::Wait(ticket),
        })
    }
}

async fn spawn_batch_miss(
    join_set: &mut tokio::task::JoinSet<MissResult>,
    miss: ThumbMiss,
    width: u32,
    height: u32,
    cancelled: Arc<AtomicBool>,
) -> CommandResult<()> {
    let turn = MissTurn::enter(miss.key, cancelled).await?;
    join_set.spawn(resolve_miss(
        turn,
        miss,
        width,
        height,
        UnfinishedFile::Defer,
    ));
    Ok(())
}

/// A waiter checks the cache before taking a slot, as the previous holder usually left the
/// result there. Deferred files and transient failures are not cached, so the next waiter
/// applies its own [`UnfinishedFile`] policy. NOT cancel-safe: see [`generate_miss`].
async fn resolve_miss(
    turn: MissTurn,
    miss: ThumbMiss,
    width: u32,
    height: u32,
    unfinished: UnfinishedFile,
) -> MissResult {
    let (turn, slot) = match turn {
        MissTurn::Lead(turn, slot) => (turn, slot),
        MissTurn::Wait(ticket) => {
            let turn = ticket.take().await;
            let key = miss.key;
            let hit = crate::blocking::spawn(move || thumb_cache_get(key))
                .await
                .context("Task failed")?;
            if let Some(hit) = hit {
                return Ok((miss.path, Some(cached_outcome(hit))));
            }
            if turn.abandoned() {
                return Ok((miss.path, None));
            }
            let slot = BACKGROUND_DECODE_SLOTS
                .clone()
                .acquire_owned()
                .await
                .context("Semaphore acquire failed")?;
            (turn, slot)
        }
    };
    generate_miss(slot, turn, miss, width, height, unfinished).await
}

/// Cache read and miss generation for a batch in one command, so each key is computed once.
/// Results stream as they finish; `entries` order carries the caller's priority. `request_id`
/// is the cancellation key ([`cancel_batches`]).
///
/// [`cancel_batches`]: crate::commands::cancel::cancel_batches
#[tauri::command]
pub async fn stream_thumbnails(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    entries: Vec<ThumbSource>,
    width: u32,
    height: u32,
    on_thumbnails: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> CommandResult<()> {
    stream_batch(
        cancel.inner(),
        request_id,
        entries,
        width,
        height,
        on_thumbnails,
    )
    .await
}

/// Body of [`stream_thumbnails`] without `State`, which a test cannot construct.
async fn stream_batch(
    cancel: &crate::commands::cancel::BatchCancelState,
    request_id: u64,
    entries: Vec<ThumbSource>,
    width: u32,
    height: u32,
    on_thumbnails: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> CommandResult<()> {
    ensure_thumbnail_size(width, height)?;

    let guard = cancel.begin(request_id);
    let mut sender = ChunkSender::new(on_thumbnails);

    let (hits, mut misses) = crate::blocking::spawn(move || read_cached(entries, width, height))
        .await
        .context("Task failed")?;

    for hit in hits {
        sender.push(hit)?;
    }
    sender.flush()?;

    let mut dropped: Vec<String> = Vec::new();
    let mut join_set = tokio::task::JoinSet::new();
    let mut miss_sent = false;
    for miss in misses.drain(..) {
        if guard.is_cancelled() {
            dropped.push(miss.path);
            continue;
        }
        // Also checked inside the task: a request goes stale while waiting for a slot.
        spawn_batch_miss(&mut join_set, miss, width, height, guard.token()).await?;

        // Drain at once: on slow media eight thumbnails can outlast the frontend idle watchdog.
        let mut drained = false;
        while let Some(done) = join_set.try_join_next() {
            push_done(&mut sender, &mut dropped, done)?;
            drained = true;
        }
        if drained {
            sender.flush()?;
            miss_sent = true;
        }
    }

    // Tail: decodes finishing close together are batched within one frame.
    while let Some(done) = join_set.join_next().await {
        push_done(&mut sender, &mut dropped, done)?;
        if miss_sent {
            let deadline = tokio::time::Instant::now() + MISS_TAIL_WINDOW;
            while let Ok(Some(done)) = tokio::time::timeout_at(deadline, join_set.join_next()).await
            {
                push_done(&mut sender, &mut dropped, done)?;
            }
        }
        sender.flush()?;
        miss_sent = true;
    }
    sender.finish(dropped)
}

/// How long the miss tail waits for neighboring tiles before sending a partial chunk: one
/// frame, the earliest the grid could draw new tiles.
const MISS_TAIL_WINDOW: std::time::Duration = std::time::Duration::from_millis(16);

/// Buffers a task result. `None` means the task saw cancellation and computed nothing; the path
/// goes into the final chunk so the caller asks again instead of showing a broken tile.
fn push_done(
    sender: &mut ChunkSender,
    dropped: &mut Vec<String>,
    done: Result<MissResult, tokio::task::JoinError>,
) -> CommandResult<()> {
    let (path, outcome) = done.context("Task join error")??;
    match outcome {
        Some(entry) => sender.push((path, entry)),
        None => {
            dropped.push(path);
            Ok(())
        }
    }
}

/// Warms the thumbnail cache without sending bytes to the frontend. Returns the number of
/// thumbnails that were missing on entry and are ready at the end.
#[tauri::command]
pub async fn warm_thumbnails(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    entries: Vec<ThumbSource>,
    width: u32,
    height: u32,
) -> CommandResult<u32> {
    warm_batch(cancel.inner(), request_id, entries, width, height).await
}

/// Body of [`warm_thumbnails`] without `State`, which a test cannot construct.
async fn warm_batch(
    cancel: &crate::commands::cancel::BatchCancelState,
    request_id: u64,
    entries: Vec<ThumbSource>,
    width: u32,
    height: u32,
) -> CommandResult<u32> {
    ensure_thumbnail_size(width, height)?;

    let guard = cancel.begin(request_id);
    let mut misses = crate::blocking::spawn(move || read_missing(entries, width, height))
        .await
        .context("Task failed")?;

    let mut join_set = tokio::task::JoinSet::new();
    for miss in misses.drain(..) {
        if guard.is_cancelled() {
            break;
        }
        spawn_batch_miss(&mut join_set, miss, width, height, guard.token()).await?;
    }

    let mut generated = 0u32;
    while let Some(done) = join_set.join_next().await {
        if let (_, Some(ThumbOutcome::Ok(..))) = done.context("Task join error")?? {
            generated += 1;
        }
    }
    Ok(generated)
}

/// A zero-size request would hit the source-dimensions pseudo-key ([`cached_dimensions`]) and
/// return an empty "success".
fn ensure_thumbnail_size(width: u32, height: u32) -> CommandResult<()> {
    if width == 0 || height == 0 {
        return Err(CommandError::new(
            ErrorCode::Internal,
            format!("Thumbnail size {width}x{height} is not valid"),
        ));
    }
    Ok(())
}

/// A cache miss ready for generation, with the key computed from `version` during the read.
struct ThumbMiss {
    path: String,
    version: SourceVersion,
    key: u128,
}

fn cache_versions(entries: &[ThumbSource]) -> Vec<SourceVersion> {
    crate::content_epochs::prefetch(entries.iter().map(|e| std::path::Path::new(&e.path)));
    let pool = probe_pool(entries.first().map(|e| e.path.as_str()));
    run_in_pool(pool, || {
        entries
            .par_iter()
            .map(|e| SourceVersion::of(&e.path, Some((e.file_size, e.modified))))
            .collect()
    })
}

fn cache_keys(
    entries: &[ThumbSource],
    versions: &[SourceVersion],
    width: u32,
    height: u32,
) -> Vec<u128> {
    entries
        .iter()
        .zip(versions)
        .map(|(entry, version)| version.key(&entry.path, width, height))
        .collect()
}

/// Misses of a set without reading the thumbnails, so each warm-up sweep does not reread the
/// whole folder from disk.
fn read_missing(entries: Vec<ThumbSource>, width: u32, height: u32) -> Vec<ThumbMiss> {
    let versions = cache_versions(&entries);
    let keys = cache_keys(&entries, &versions, width, height);
    let cached = thumb_cache_contains_many(&keys);

    entries
        .into_iter()
        .zip(versions)
        .zip(keys)
        .zip(cached)
        .filter(|(_, hit)| !hit)
        .map(|(((entry, version), key), _)| ThumbMiss {
            path: entry.path,
            version,
            key,
        })
        .collect()
}

/// Splits a set into ready thumbnails and misses in one read transaction.
fn read_cached(
    entries: Vec<ThumbSource>,
    width: u32,
    height: u32,
) -> (Vec<(String, ThumbOutcome)>, Vec<ThumbMiss>) {
    let versions = cache_versions(&entries);
    let keys = cache_keys(&entries, &versions, width, height);
    let cached = thumb_cache_get_many(&keys);

    let mut hits = Vec::new();
    let mut misses = Vec::new();
    for (((entry, version), key), hit) in entries.into_iter().zip(versions).zip(keys).zip(cached) {
        match hit {
            Some(entry_value) => hits.push((entry.path, cached_outcome(entry_value))),
            None => misses.push(ThumbMiss {
                path: entry.path,
                version,
                key,
            }),
        }
    }
    (hits, misses)
}

/// Single thumbnail through the cache, for consumers with neither a listing nor a batch
/// (slideshow, duplicates, trash). Batches go through [`stream_thumbnails`].
#[tauri::command]
pub async fn generate_thumbnail(
    path: String,
    width: u32,
    height: u32,
) -> CommandResult<tauri::ipc::Response> {
    let (path, outcome) = generate_single(path, width, height).await?;
    Ok(encode_envelope(vec![(path, outcome)], true))
}

async fn generate_single(
    path: String,
    width: u32,
    height: u32,
) -> CommandResult<(String, ThumbOutcome)> {
    ensure_thumbnail_size(width, height)?;

    let (miss, hit) = crate::blocking::spawn(move || {
        let version = SourceVersion::of(&path, None);
        let key = version.key(&path, width, height);
        let hit = thumb_cache_get(key).map(cached_outcome);
        (ThumbMiss { path, version, key }, hit)
    })
    .await
    .context("Task failed")?;

    if let Some(outcome) = hit {
        return Ok((miss.path, outcome));
    }
    let turn = MissTurn::enter(miss.key, Arc::new(AtomicBool::new(false))).await?;
    let (path, outcome) = resolve_miss(turn, miss, width, height, UnfinishedFile::Generate).await?;
    Ok((path, outcome.unwrap_or(ThumbOutcome::Dropped)))
}

fn generate_svg_thumbnail(
    path: &str,
    width: u32,
    height: u32,
) -> CommandResult<(u32, u32, Vec<u8>)> {
    let tree = crate::utils::read_svg_tree(path)?;

    let size = tree.size();
    let scale_x = width as f32 / size.width() as f32;
    let scale_y = height as f32 / size.height() as f32;
    let scale = scale_x.min(scale_y);

    let thumb_width = (size.width() as f32 * scale) as u32;
    let thumb_height = (size.height() as f32 * scale) as u32;

    let pixmap = crate::utils::render_svg(
        &tree,
        thumb_width.max(1),
        thumb_height.max(1),
        resvg::tiny_skia::Transform::from_scale(scale, scale),
    )?;

    encode_thumbnail(crate::utils::svg_pixmap_to_image(pixmap)?)
}

/// Stores the dimensions of the decoded frame under `dimensions_key`, so
/// [`read_source_dimensions`] does not parse the RAW again.
fn generate_raw_thumbnail(
    path: &str,
    dimensions_key: u128,
    width: u32,
    height: u32,
) -> CommandResult<(u32, u32, Vec<u8>)> {
    let img = match raw_embedded_image(path) {
        Some(img) => img,
        None => raw_developed_image(path)?,
    };
    thumb_cache_put(dimensions_key, img.width(), img.height(), &[]);
    resize_and_encode(img, width, height)
}

#[cfg(test)]
mod tests {
    use super::*;

    type KeyCounts = LazyLock<parking_lot::Mutex<std::collections::HashMap<u128, u32>>>;

    /// Per-key counts of generations and writer sends. Tests run in parallel in one process, so
    /// each asks only about its own files.
    pub(super) static GENERATED: KeyCounts = LazyLock::new(Default::default);
    pub(super) static WRITTEN: KeyCounts = LazyLock::new(Default::default);

    pub(super) fn count(counts: &KeyCounts, key: u128) {
        *counts.lock().entry(key).or_default() += 1;
    }

    fn counted(counts: &KeyCounts, key: u128) -> u32 {
        counts.lock().get(&key).copied().unwrap_or_default()
    }

    const TILE: (u32, u32) = (64, 192);

    fn png(dir: &std::path::Path, name: &str) -> String {
        let path = dir.join(name);
        image::RgbaImage::from_pixel(64, 48, image::Rgba([10, 20, 30, 128]))
            .save(&path)
            .unwrap();
        path.to_string_lossy().into_owned()
    }

    /// A long-settled file; batch callers would defer a fresh one ([`is_being_written`]).
    fn settled_png(dir: &std::path::Path, name: &str) -> String {
        let path = png(dir, name);
        let settled = std::time::SystemTime::now() - SETTLE_WINDOW * 2;
        std::fs::set_times(&path, std::fs::FileTimes::new().set_modified(settled)).unwrap();
        path
    }

    fn sources(paths: &[&str]) -> Vec<ThumbSource> {
        paths
            .iter()
            .map(|path| {
                let (file_size, modified) = file_stat(path);
                ThumbSource {
                    path: (*path).to_owned(),
                    file_size,
                    modified,
                }
            })
            .collect()
    }

    fn thumb_cache_key(path: &str, stat: Option<FileStat>, width: u32, height: u32) -> u128 {
        SourceVersion::of(path, stat).key(path, width, height)
    }

    fn key_of(path: &str, (width, height): (u32, u32)) -> u128 {
        thumb_cache_key(path, None, width, height)
    }

    /// All decode slots: while the test holds them, requests queue on keys but do not decode.
    async fn hold_slots() -> tokio::sync::OwnedSemaphorePermit {
        let count = u32::try_from(crate::utils::half_of_cores()).unwrap();
        BACKGROUND_DECODE_SLOTS
            .clone()
            .acquire_many_owned(count)
            .await
            .unwrap()
    }

    async fn until_interest(key: u128, expected: usize) {
        let waiting = async {
            while MISS_TURNS.interest(key) < expected {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(std::time::Duration::from_secs(10), waiting)
            .await
            .expect("the requester never joined the key queue");
    }

    type Bodies = Arc<parking_lot::Mutex<Vec<Vec<u8>>>>;

    fn collecting_channel() -> (tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>, Bodies) {
        let bodies = Bodies::default();
        let sink = Arc::clone(&bodies);
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Raw(bytes) = body {
                sink.lock().push(bytes);
            }
            Ok(())
        });
        (channel, bodies)
    }

    /// Status of every entry of every chunk, in arrival order.
    fn delivered(bodies: &Bodies) -> Vec<(String, u8)> {
        let mut statuses = Vec::new();
        for body in bodies.lock().iter() {
            let read_u32 = |at: usize| u32::from_le_bytes(body[at..at + 4].try_into().unwrap());
            let mut at = 4;
            for _ in 0..read_u32(0) {
                let path_len = read_u32(at) as usize;
                let path = String::from_utf8(body[at + 4..at + 4 + path_len].to_vec()).unwrap();
                at += 4 + path_len;
                let status = body[at];
                at += 1;
                match status {
                    1 => at += 12 + read_u32(at + 8) as usize,
                    2 => at += 4 + read_u32(at) as usize,
                    _ => {}
                }
                statuses.push((path, status));
            }
        }
        statuses
    }

    #[tokio::test]
    async fn warm_and_visible_tiles_decode_each_file_once() {
        let dir = tempfile::tempdir().unwrap();
        let first = settled_png(dir.path(), "first.png");
        let second = settled_png(dir.path(), "second.png");
        let keys = [key_of(&first, TILE), key_of(&second, TILE)];
        let cancel = crate::commands::cancel::BatchCancelState::default();
        let slots = hold_slots().await;
        let (channel, bodies) = collecting_channel();

        let (warmed, streamed, ()) = tokio::join!(
            warm_batch(&cancel, 1, sources(&[&first, &second]), TILE.0, TILE.1),
            async {
                until_interest(keys[0], 1).await;
                stream_batch(
                    &cancel,
                    2,
                    sources(&[&first, &second]),
                    TILE.0,
                    TILE.1,
                    channel,
                )
                .await
            },
            async {
                until_interest(keys[0], 2).await;
                until_interest(keys[1], 1).await;
                drop(slots);
            }
        );

        assert_eq!(warmed.unwrap(), 2);
        streamed.unwrap();
        let mut statuses = delivered(&bodies);
        statuses.sort();
        assert_eq!(statuses, vec![(first, 1), (second, 1)]);
        for key in keys {
            assert_eq!(counted(&GENERATED, key), 1);
            assert_eq!(counted(&WRITTEN, key), 1);
        }
    }

    /// Each channel message costs a separate IPC body request, so close finishes are batched.
    #[tokio::test]
    async fn misses_finishing_together_share_a_message() {
        let dir = tempfile::tempdir().unwrap();
        let files: Vec<String> = (0..8)
            .map(|index| settled_png(dir.path(), &format!("together{index}.png")))
            .collect();
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let keys: Vec<u128> = files.iter().map(|file| key_of(file, TILE)).collect();
        let cancel = crate::commands::cancel::BatchCancelState::default();
        let slots = hold_slots().await;
        let (channel, bodies) = collecting_channel();

        let (streamed, ()) = tokio::join!(
            stream_batch(&cancel, 41, sources(&names), TILE.0, TILE.1, channel),
            async {
                until_interest(keys[0], 1).await;
                drop(slots);
            }
        );

        streamed.unwrap();
        let mut statuses = delivered(&bodies);
        statuses.sort();
        let mut expected: Vec<(String, u8)> = files.iter().map(|file| (file.clone(), 1)).collect();
        expected.sort();
        assert_eq!(statuses, expected);
        let messages = bodies.lock().len();
        assert!(
            messages < files.len() + 1,
            "one message per tile plus the final one: {messages}"
        );
    }

    #[tokio::test]
    async fn cancelled_warm_still_decodes_for_a_visible_waiter() {
        let dir = tempfile::tempdir().unwrap();
        let file = settled_png(dir.path(), "cancelled.png");
        let key = key_of(&file, TILE);
        let cancel = crate::commands::cancel::BatchCancelState::default();
        let slots = hold_slots().await;
        let (channel, bodies) = collecting_channel();

        let (warmed, streamed, ()) = tokio::join!(
            warm_batch(&cancel, 11, sources(&[&file]), TILE.0, TILE.1),
            async {
                until_interest(key, 1).await;
                stream_batch(&cancel, 12, sources(&[&file]), TILE.0, TILE.1, channel).await
            },
            async {
                until_interest(key, 2).await;
                cancel.cancel(11);
                drop(slots);
            }
        );

        assert_eq!(
            warmed.unwrap(),
            1,
            "the decode finishes the warm-up instead of the tile starting over"
        );
        streamed.unwrap();
        assert_eq!(delivered(&bodies), vec![(file, 1)]);
        assert_eq!(counted(&GENERATED, key), 1);
        assert_eq!(counted(&WRITTEN, key), 1);
    }

    #[tokio::test]
    async fn a_single_order_behind_a_deferring_warm_generates_the_file_itself() {
        let dir = tempfile::tempdir().unwrap();
        let file = png(dir.path(), "downloading.png");
        let key = key_of(&file, TILE);
        let cancel = crate::commands::cancel::BatchCancelState::default();
        let blocker = MISS_TURNS
            .enter(key, Arc::new(AtomicBool::new(true)))
            .try_take()
            .ok()
            .unwrap();

        let (warmed, single, ()) = tokio::join!(
            warm_batch(&cancel, 21, sources(&[&file]), TILE.0, TILE.1),
            async {
                until_interest(key, 2).await;
                generate_single(file.clone(), TILE.0, TILE.1).await
            },
            async {
                until_interest(key, 3).await;
                drop(blocker);
            }
        );

        assert_eq!(warmed.unwrap(), 0, "the warm-up deferred the file");
        assert!(matches!(single.unwrap(), (_, ThumbOutcome::Ok(..))));
        assert_eq!(counted(&GENERATED, key), 1);
    }

    #[tokio::test]
    async fn a_cached_single_thumbnail_does_not_wait_for_a_decode_slot() {
        let dir = tempfile::tempdir().unwrap();
        let file = settled_png(dir.path(), "cached.png");
        thumb_cache_put(key_of(&file, TILE), 7, 5, &[1, 2, 3]);

        let slots = hold_slots().await;
        let answered = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            generate_single(file, TILE.0, TILE.1),
        )
        .await;
        drop(slots);

        let (_, outcome) = answered.expect("waited for a slot").unwrap();
        assert!(matches!(outcome, ThumbOutcome::Ok(7, 5, _)));
    }

    #[tokio::test]
    async fn another_size_or_a_same_second_change_does_not_wait_for_the_old_decode() {
        let dir = tempfile::tempdir().unwrap();
        let file = settled_png(dir.path(), "edited.png");
        let larger = (TILE.0 * 2, TILE.1 * 2);
        let before = key_of(&file, TILE);
        let cancel = crate::commands::cancel::BatchCancelState::default();
        let slots = hold_slots().await;

        let (warmed, (changed, resized)) = tokio::join!(
            warm_batch(&cancel, 31, sources(&[&file]), TILE.0, TILE.1),
            async {
                until_interest(before, 1).await;
                crate::content_epochs::mark_changed([std::path::Path::new(&file)]);
                let changed = key_of(&file, TILE);
                let resized = key_of(&file, larger);
                let (changed_stream, _) = collecting_channel();
                let (resized_stream, _) = collecting_channel();
                let (first, second, ()) = tokio::join!(
                    stream_batch(
                        &cancel,
                        32,
                        sources(&[&file]),
                        TILE.0,
                        TILE.1,
                        changed_stream
                    ),
                    stream_batch(
                        &cancel,
                        33,
                        sources(&[&file]),
                        larger.0,
                        larger.1,
                        resized_stream
                    ),
                    async {
                        until_interest(changed, 1).await;
                        until_interest(resized, 1).await;
                        assert_eq!(MISS_TURNS.interest(before), 1);
                        drop(slots);
                    }
                );
                first.unwrap();
                second.unwrap();
                (changed, resized)
            }
        );

        warmed.unwrap();
        assert_ne!(before, changed);
        for key in [before, changed, resized] {
            assert_eq!(counted(&GENERATED, key), 1);
        }
    }

    #[test]
    fn generate_thumbnail_bytes_produces_bounded_webp() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.png");
        let img = image::RgbaImage::from_fn(64, 48, |x, y| {
            image::Rgba([(x * 4) as u8, (y * 5) as u8, 128, 255])
        });
        image::DynamicImage::ImageRgba8(img).save(&path).unwrap();

        let (w, h, bytes) = generate_thumbnail_bytes(path.to_str().unwrap(), 32, 32).unwrap();
        assert_eq!(
            image::guess_format(&bytes).unwrap(),
            image::ImageFormat::WebP
        );
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert!(decoded.width() <= 32 && decoded.height() <= 32);
        assert_eq!((w, h), (decoded.width(), decoded.height()));
    }

    #[test]
    fn transparent_png_keeps_alpha_in_the_thumbnail() {
        let dir = tempfile::tempdir().unwrap();
        let img = image::RgbaImage::from_fn(64, 64, |x, _| {
            if x < 32 {
                image::Rgba([255, 0, 0, 255])
            } else {
                image::Rgba([0, 0, 0, 0])
            }
        });
        for name in ["alpha.png", "misnamed.jpg"] {
            let path = dir.path().join(name);
            img.save_with_format(&path, image::ImageFormat::Png)
                .unwrap();

            let (_, _, bytes) = generate_thumbnail_bytes(path.to_str().unwrap(), 32, 32).unwrap();
            let decoded = image::load_from_memory(&bytes).unwrap().to_rgba8();
            let (w, h) = decoded.dimensions();
            assert_eq!(
                decoded.get_pixel(w / 4, h / 2)[3],
                255,
                "{name}: the left half is opaque"
            );
            assert_eq!(
                decoded.get_pixel(w * 3 / 4, h / 2)[3],
                0,
                "{name}: the right half is transparent"
            );
        }
    }

    /// With `panic = "abort"` a decoder panic would kill the app, so any outcome is acceptable.
    #[test]
    fn truncated_jpeg_returns_a_result_instead_of_panicking() {
        let dir = tempfile::tempdir().expect("tempdir");
        let whole = dir.path().join("whole.jpg");
        let img = image::RgbaImage::from_fn(96, 72, |x, y| {
            image::Rgba([(x * 2) as u8, (y * 3) as u8, 64, 255])
        });
        image::DynamicImage::ImageRgba8(img)
            .save(&whole)
            .expect("write source");

        let bytes = std::fs::read(&whole).expect("read source");
        let truncated = dir.path().join("truncated.jpg");
        std::fs::write(&truncated, &bytes[..bytes.len() / 3]).expect("write truncated");

        let path = truncated.to_str().expect("path");
        match generate_thumbnail_bytes(path, 32, 32) {
            Ok((w, h, data)) => {
                assert!(w > 0 && h > 0, "success must carry non-zero dimensions");
                assert!(!data.is_empty(), "success must carry thumbnail bytes");
            }
            Err(e) => assert!(
                !e.to_string().is_empty(),
                "a failure must carry an explainable reason"
            ),
        }
    }

    #[test]
    fn corrupt_cache_file_is_recreated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("thumbs.redb");
        std::fs::write(&path, b"not a redb file at all").expect("write garbage");

        let db = open_thumb_db_at(&path).expect("the cache must be recreated");
        let txn = db.begin_write().expect("write txn");
        {
            let mut table = txn.open_table(THUMBS_TABLE).expect("open table");
            table.insert(1u128, [7u8, 8, 9].as_slice()).expect("insert");
        }
        txn.commit().expect("commit");

        let txn = db.begin_read().expect("read txn");
        let table = txn.open_table(THUMBS_TABLE).expect("open table");
        assert_eq!(
            table.get(1u128).expect("get").map(|v| v.value().to_vec()),
            Some(vec![7, 8, 9])
        );
    }

    #[test]
    fn cache_held_by_another_process_is_left_alone() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("thumbs.redb");

        let _held = open_thumb_db_at(&path).expect("first opener");
        assert!(
            open_thumb_db_at(&path).is_none(),
            "the second opener must back off instead of recreating the file"
        );
        assert!(
            path.exists(),
            "another process's cache file must not be deleted"
        );
    }

    /// Parses the envelope independently of [`encode_envelope_bytes`] and prints a byte layout,
    /// so a shifted field shows in the snapshot.
    fn describe_envelope(bytes: &[u8]) -> String {
        let mut out = String::new();
        let mut pos = 0usize;

        let take = |out: &mut String, pos: &mut usize, n: usize, label: &str| -> Vec<u8> {
            let slice = bytes.get(*pos..*pos + n).unwrap_or_default().to_vec();
            out.push_str(&format!(
                "{:04}  {:<24} {}
",
                *pos,
                label,
                slice
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<Vec<_>>()
                    .join(" ")
            ));
            *pos += n;
            slice
        };

        let count = u32::from_le_bytes(
            take(&mut out, &mut pos, 4, "count")
                .try_into()
                .unwrap_or_default(),
        );

        for i in 0..count {
            let path_len = u32::from_le_bytes(
                take(&mut out, &mut pos, 4, &format!("[{i}] path_len"))
                    .try_into()
                    .unwrap_or_default(),
            ) as usize;
            take(&mut out, &mut pos, path_len, &format!("[{i}] path"));
            let status = take(&mut out, &mut pos, 1, &format!("[{i}] status"));
            match status.first() {
                Some(1) => {
                    take(&mut out, &mut pos, 4, &format!("[{i}] width"));
                    take(&mut out, &mut pos, 4, &format!("[{i}] height"));
                    let len = u32::from_le_bytes(
                        take(&mut out, &mut pos, 4, &format!("[{i}] data_len"))
                            .try_into()
                            .unwrap_or_default(),
                    ) as usize;
                    take(&mut out, &mut pos, len, &format!("[{i}] data"));
                }
                Some(2) => {
                    let len = u32::from_le_bytes(
                        take(&mut out, &mut pos, 4, &format!("[{i}] message_len"))
                            .try_into()
                            .unwrap_or_default(),
                    ) as usize;
                    take(&mut out, &mut pos, len, &format!("[{i}] message"));
                }
                _ => {}
            }
        }

        take(&mut out, &mut pos, 1, "final");

        out.push_str(&format!(
            "{:04}  <end>
",
            pos
        ));
        assert_eq!(
            pos,
            bytes.len(),
            "parsing did not match the envelope length"
        );
        out
    }

    /// The envelope format is duplicated in `imageService.test.ts`; change both tests together.
    #[test]
    fn envelope_binary_layout() {
        let bytes = encode_envelope_bytes(
            vec![
                ("a".to_string(), ThumbOutcome::Ok(7, 9, vec![1, 2, 3])),
                ("c".to_string(), ThumbOutcome::Fail("x".to_string())),
                ("d".to_string(), ThumbOutcome::Dropped),
                ("e".to_string(), ThumbOutcome::Deferred),
            ],
            true,
        );
        insta::assert_snapshot!(describe_envelope(&bytes));
    }

    #[test]
    fn envelope_keeps_large_dimensions() {
        let bytes = encode_envelope_bytes(
            vec![("big".to_string(), ThumbOutcome::Ok(70000, 1, Vec::new()))],
            false,
        );
        insta::assert_snapshot!(describe_envelope(&bytes));
    }

    /// The extension is deliberately foreign so the check does not depend on installed codecs.
    #[cfg(windows)]
    #[test]
    fn shell_thumbnail_refuses_instead_of_returning_a_file_icon() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("frame.rinva-no-such-format");
        std::fs::write(&path, b"not an image at all").unwrap();

        let result =
            crate::windows_thumbnail::get_shell_thumbnail_image(path.to_str().unwrap(), 64, 64);

        assert!(
            result.is_err(),
            "an image was returned instead of a failure {:?}",
            result.map(|img| (img.width(), img.height()))
        );
    }

    #[cfg(windows)]
    #[test]
    fn shell_thumbnail_preserves_orientation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("orient.png");
        let img = image::RgbaImage::from_fn(64, 64, |_, y| {
            if y < 32 {
                image::Rgba([255, 0, 0, 255])
            } else {
                image::Rgba([0, 0, 255, 255])
            }
        });
        image::DynamicImage::ImageRgba8(img).save(&path).unwrap();

        let thumb =
            crate::windows_thumbnail::get_shell_thumbnail_image(path.to_str().unwrap(), 32, 32)
                .unwrap();
        let rgba = thumb.to_rgba8();
        let top = rgba.get_pixel(rgba.width() / 2, 0);
        let bottom = rgba.get_pixel(rgba.width() / 2, rgba.height() - 1);
        assert!(top[0] > top[2], "the top must be red, got {top:?}");
        assert!(
            bottom[2] > bottom[0],
            "the bottom must be blue, got {bottom:?}"
        );
    }

    #[test]
    fn source_dimensions_ignore_thumbnail_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wide.png");
        let img = image::RgbaImage::new(1920, 1080);
        image::DynamicImage::ImageRgba8(img).save(&path).unwrap();

        let file = path.to_str().unwrap();
        let (thumb_w, thumb_h, _) = generate_thumbnail_bytes(file, 256, 256).unwrap();

        assert_ne!((thumb_w, thumb_h), (1920, 1080));
        assert_eq!(read_source_dimensions(file), Some((1920, 1080)));
    }

    #[test]
    fn only_full_decode_is_weighed_and_by_the_header() {
        let dir = tempfile::tempdir().unwrap();

        let png = dir.path().join("transparent.png");
        image::DynamicImage::ImageRgba8(image::RgbaImage::new(4096, 2048))
            .save(&png)
            .unwrap();
        assert!(matches!(
            begin_thumbnail(png.to_str().unwrap(), 256, 256),
            ThumbStep::FullDecode(FullDecode {
                footprint_mib: 32,
                ..
            })
        ));

        let svg = dir.path().join("vector.svg");
        std::fs::write(
            &svg,
            br#"<svg xmlns="http://www.w3.org/2000/svg" width="8000" height="8000"></svg>"#,
        )
        .unwrap();
        assert!(matches!(
            begin_thumbnail(svg.to_str().unwrap(), 256, 256),
            ThumbStep::Done(Ok(_))
        ));

        #[cfg(windows)]
        {
            let tiff = dir.path().join("flat.tiff");
            image::DynamicImage::ImageRgb8(image::RgbImage::new(4096, 2048))
                .save(&tiff)
                .unwrap();
            assert!(matches!(
                begin_thumbnail(tiff.to_str().unwrap(), 256, 256),
                ThumbStep::Done(Ok(_))
            ));
        }
    }

    #[test]
    fn full_decode_larger_than_the_budget_takes_the_whole_budget() {
        let decode = FullDecode {
            ext: "png".to_string(),
            footprint_mib: THUMBNAIL_MEMORY_BUDGET_MIB * 2,
            wic_first: false,
        };
        assert_eq!(decode.permits(), THUMBNAIL_MEMORY_BUDGET_MIB);
    }

    #[test]
    fn cache_accounting_follows_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();

        let stale = pack_entry_at(100, 8, 8, &[7u8; 40]);
        let fresh = pack_entry_at(200, 8, 8, &[7u8; 10]);
        commit_batch(&db, &[(1, stale.into())], true).unwrap();
        commit_batch(&db, &[(1, fresh.clone().into())], true).unwrap();

        assert_eq!(live_bytes(&db).unwrap(), fresh.len() as u64);

        let txn = db.begin_read().unwrap();
        let by_age = txn.open_table(THUMBS_BY_AGE_TABLE).unwrap();
        let index: Vec<(u64, u128)> = by_age
            .iter()
            .unwrap()
            .map(|entry| entry.unwrap().0.value())
            .collect();
        assert_eq!(index, vec![(200, 1)]);
    }

    #[test]
    fn remembered_failure_is_told_apart_from_a_thumbnail() {
        assert!(matches!(
            cached_outcome((0, 0, b"Failed to decode".to_vec())),
            ThumbOutcome::Fail(message) if message == "Failed to decode"
        ));
        assert!(matches!(
            cached_outcome((4, 4, vec![1, 2, 3])),
            ThumbOutcome::Ok(4, 4, data) if data == vec![1, 2, 3]
        ));
    }

    #[test]
    fn only_permanent_failures_are_remembered() {
        let decode = CommandError::new(ErrorCode::DecodeFailed, "bad");
        let locked = CommandError::new(ErrorCode::FileAccessDenied, "busy");

        assert!(failure_is_permanent("png", &decode));
        assert!(!failure_is_permanent("png", &locked));
        assert!(!failure_is_permanent("heic", &decode));
        assert!(!failure_is_permanent("cr2", &decode));
    }

    #[test]
    fn a_freshly_written_file_counts_as_being_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("download.png");
        std::fs::write(&path, b"half of a png").unwrap();
        let file = path.to_string_lossy().to_string();

        assert!(is_being_written(&file));

        let settled = std::time::SystemTime::now() - SETTLE_WINDOW * 2;
        std::fs::set_times(&path, std::fs::FileTimes::new().set_modified(settled)).unwrap();
        assert!(!is_being_written(&file));
        assert!(!is_being_written(
            &dir.path().join("missing.png").to_string_lossy()
        ));
    }

    /// The probe zips the reply with paths by position, so a shift would return foreign thumbnails.
    #[test]
    fn batch_read_keeps_order_and_misses() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();

        commit_batch(
            &db,
            &[
                (1, pack_entry_at(100, 4, 4, &[1, 2, 3]).into()),
                (3, pack_entry_at(100, 5, 5, &[9]).into()),
            ],
            // A non-durable commit is visible within the same process.
            false,
        )
        .unwrap();

        assert_eq!(
            read_stored(&db, &[1, 2, 3]),
            vec![Some((4, 4, vec![1, 2, 3])), None, Some((5, 5, vec![9]))]
        );
        assert_eq!(contains_many(&db, &[1, 2, 3]), vec![true, false, true]);

        // A slot already filled from the write queue is not overwritten from disk.
        let mut found = vec![Some((7, 7, vec![7])), None];
        read_missing_entries(&db, &[1, 3], &mut found);
        assert_eq!(found, vec![Some((7, 7, vec![7])), Some((5, 5, vec![9]))]);
    }

    fn read_stored(db: &Database, keys: &[u128]) -> Vec<Option<(u32, u32, Vec<u8>)>> {
        let mut found = vec![None; keys.len()];
        read_missing_entries(db, keys, &mut found);
        found
    }

    /// On exit the acknowledgement decides that the cache can be abandoned, so it must follow
    /// the commit.
    #[test]
    fn writer_commits_everything_queued_before_acknowledging_a_flush() {
        let dir = tempfile::tempdir().unwrap();
        let db = ThumbDb::new(Database::create(dir.path().join("thumbs.redb")).unwrap());
        let pending = PendingWrites::default();

        let (tx, rx) = std::sync::mpsc::sync_channel::<ThumbWrite>(THUMB_WRITE_QUEUE);
        let entry: Arc<[u8]> = pack_entry_at(100, 4, 4, &[1, 2, 3]).into();
        pending.hold(42, &entry);
        tx.send(ThumbWrite::Entry((42, entry.clone()))).unwrap();
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        tx.send(ThumbWrite::Barrier(Barrier::Flush(ack_tx)))
            .unwrap();
        drop(tx);

        run_thumb_writer(&db, &rx, &pending);

        assert_eq!(ack_rx.try_recv(), Ok(true), "the write was not committed");
        let db = db.db.read();
        assert_eq!(read_stored(&db, &[42]), vec![Some((4, 4, vec![1, 2, 3]))]);
        assert_eq!(live_bytes(&db).unwrap(), entry.len() as u64);
        assert!(pending.get(42).is_none());
    }

    #[test]
    fn clearing_through_the_writer_empties_and_shrinks_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("thumbs.redb");
        let db = ThumbDb::new(Database::create(&path).unwrap());
        let batch: Vec<ThumbEntry> = (0..2_000u128)
            .map(|key| (key, pack_entry_at(100, 8, 8, &[7u8; 4096]).into()))
            .collect();
        commit_batch(&db.db.read(), &batch, true).unwrap();
        let filled = std::fs::metadata(&path).unwrap().len();

        let (tx, rx) = std::sync::mpsc::sync_channel::<ThumbWrite>(THUMB_WRITE_QUEUE);
        let queued: Arc<[u8]> = pack_entry_at(200, 4, 4, &[1]).into();
        tx.send(ThumbWrite::Entry((5_000, queued))).unwrap();
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        tx.send(ThumbWrite::Barrier(Barrier::Clear(reply_tx)))
            .unwrap();
        drop(tx);
        run_thumb_writer(&db, &rx, &PendingWrites::default());

        reply_rx
            .try_recv()
            .expect("the clear was not answered")
            .expect("the clear failed");
        let cleared = db.db.read();
        assert_eq!(read_stored(&cleared, &[0, 5_000]), vec![None, None]);
        assert_eq!(live_bytes(&cleared).unwrap(), 0);
        let shrunk = std::fs::metadata(&path).unwrap().len();
        assert!(
            shrunk < filled / 4,
            "the file kept {shrunk} of {filled} bytes"
        );
    }

    /// An epoch read as absent during compaction would put the path back on its earlier key.
    #[test]
    fn reads_during_compaction_do_not_wait_and_still_see_content_epochs() {
        let dir = tempfile::tempdir().unwrap();
        let cache = ThumbDb::new(Database::create(dir.path().join("thumbs.redb")).unwrap());
        commit_batch_with_epochs(&cache.db.read(), &[], &[(7, 5 * SECOND)], true).unwrap();

        let compacting = cache.lock_for_compaction().unwrap();
        assert!(cache.read().is_none(), "a reader waits for compaction");
        assert!(cache.is_compacting());
        assert_eq!(cache.stored_epochs(&[7, 8]), Some(vec![5 * SECOND, 0]));

        drop(compacting);
        assert!(!cache.is_compacting());
        assert_eq!(cache.stored_epochs(&[7, 8]), Some(vec![5 * SECOND, 0]));
    }

    #[test]
    fn flush_into_a_stalled_full_queue_gives_up_at_the_deadline() {
        let (tx, _rx) = std::sync::mpsc::sync_channel::<ThumbWrite>(1);
        tx.send(ThumbWrite::Entry((
            1,
            pack_entry_at(100, 4, 4, &[1]).into(),
        )))
        .unwrap();
        let timeout = std::time::Duration::from_millis(50);

        let started = std::time::Instant::now();
        assert!(!flush_until(&tx, started + timeout));
        assert!(
            started.elapsed() < timeout * 20,
            "the flush outlived its deadline"
        );
    }

    #[test]
    fn a_stuck_cache_opening_is_abandoned_at_the_deadline() {
        let (release, held) = std::sync::mpsc::channel::<()>();
        let timeout = std::time::Duration::from_millis(50);

        let started = std::time::Instant::now();
        let opened = opened_until(started + timeout, move || held.recv().is_ok());

        assert_eq!(opened, None);
        assert!(started.elapsed() < timeout * 20);
        drop(release);
    }

    #[test]
    fn a_flush_repeats_a_failed_commit_until_it_succeeds() {
        const BLOCKING: TableDefinition<u128, &str> = TableDefinition::new("thumbs_v10");

        let dir = tempfile::tempdir().unwrap();
        let db = ThumbDb::new(Database::create(dir.path().join("thumbs.redb")).unwrap());
        // A table of another value type under the same name fails every commit.
        let txn = db.db.read().begin_write().unwrap();
        txn.open_table(BLOCKING).unwrap();
        txn.commit().unwrap();

        let (tx, rx) = std::sync::mpsc::sync_channel::<ThumbWrite>(THUMB_WRITE_QUEUE);
        let deadline = |timeout| std::time::Instant::now() + timeout;
        std::thread::scope(|scope| {
            let db = &db;
            scope.spawn(move || run_thumb_writer(db, &rx, &PendingWrites::default()));
            assert!(!flush_until(
                &tx,
                deadline(std::time::Duration::from_millis(50))
            ));

            scope.spawn(|| {
                let txn = db.db.read().begin_write().unwrap();
                txn.delete_table(BLOCKING).unwrap();
                txn.commit().unwrap();
            });
            assert!(flush_until(
                &tx,
                deadline(std::time::Duration::from_secs(20))
            ));
            drop(tx);
        });
    }

    #[test]
    fn gc_evicts_oldest_entries_until_under_limit() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();

        let batch: Vec<ThumbEntry> = (0..3u128)
            .map(|i| (i, pack_entry_at(100 + i as u64, 8, 8, &[0u8; 100]).into()))
            .collect();
        let entry_len = batch[0].1.len() as u64;
        commit_batch(&db, &batch, true).unwrap();
        assert_eq!(live_bytes(&db).unwrap(), entry_len * 3);

        assert_eq!(gc_database(&db, entry_len * 3).unwrap(), 0);

        let freed = gc_database(&db, entry_len * 2).unwrap();
        assert_eq!(freed, entry_len * 2);
        assert_eq!(live_bytes(&db).unwrap(), entry_len);

        let txn = db.begin_read().unwrap();
        let thumbs = txn.open_table(THUMBS_TABLE).unwrap();
        let survivors: Vec<u128> = thumbs
            .iter()
            .unwrap()
            .map(|entry| entry.unwrap().0.value())
            .collect();
        assert_eq!(survivors, vec![2], "the oldest entries must be evicted");
    }

    #[test]
    fn legacy_table_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();
        {
            let txn = db.begin_write().unwrap();
            {
                let mut legacy = txn
                    .open_table(TableDefinition::<u128, Vec<u8>>::new("thumbs"))
                    .unwrap();
                legacy.insert(1u128, vec![1u8, 2, 3]).unwrap();
            }
            txn.commit().unwrap();
        }

        drop_legacy_tables(&db).unwrap();

        let txn = db.begin_read().unwrap();
        assert!(txn.list_tables().unwrap().all(|t| t.name() != "thumbs"));
    }

    /// Times resize plus WebP encode under the current profile, to choose `opt-level`. Run:
    /// `cargo test --release -- --ignored --nocapture profile_probe`.
    #[test]
    #[ignore = "diagnostics: hot path timing under the current profile"]
    fn profile_probe_resize_and_encode() {
        let source = DynamicImage::ImageRgba8(image::RgbaImage::from_fn(3000, 2000, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8, 255])
        }));

        let started = std::time::Instant::now();
        let mut bytes = 0usize;
        for _ in 0..8 {
            let (_, _, webp) = resize_and_encode(source.clone(), 512, 1536).unwrap();
            bytes += webp.len();
        }
        println!(
            "resize+encode 8x3000x2000: {} ms ({bytes} bytes)",
            started.elapsed().as_millis()
        );

        // Second hot loop: BGRA to RGBA channel swap for shell thumbnails.
        let mut buffer = vec![0u8; 3000 * 2000 * 4];
        let started = std::time::Instant::now();
        for _ in 0..8 {
            for chunk in buffer.as_chunks_mut::<4>().0 {
                chunk.swap(0, 2);
            }
        }
        println!(
            "bgra swap 8x24M: {} ms (guard {})",
            started.elapsed().as_millis(),
            buffer[0]
        );
    }

    #[test]
    fn full_decode_footprint_follows_pixel_type_and_orientation() {
        use image::ColorType;
        let quarters = |ext, color_type, quarter_turn| {
            full_decode_quarters(
                ext,
                &SourceHeader {
                    color_type,
                    dimensions: Some((100, 100)),
                    quarter_turn,
                },
            )
        };

        assert_eq!(quarters("png", Some(ColorType::Rgb8), false), 3);
        assert_eq!(quarters("png", Some(ColorType::Rgba8), false), 4);
        assert_eq!(quarters("png", Some(ColorType::Rgb16), false), 10);
        assert_eq!(quarters("png", Some(ColorType::Rgb8), true), 6);
        assert_eq!(quarters("png", Some(ColorType::Rgb16), true), 12);
        assert_eq!(quarters("webp", Some(ColorType::Rgb8), false), 5);
        assert_eq!(quarters("nef", Some(ColorType::Rgb8), false), 3);
        assert_eq!(quarters("nef", None, false), 8);
        assert_eq!(quarters("avif", None, false), 8);
        assert_eq!(quarters("heic", None, false), 10);
        assert_eq!(quarters("jxl", None, false), 28);
    }

    /// A little-endian TIFF whose only directory holds `Orientation` and a JPEG preview.
    fn write_raw(path: &std::path::Path, orientation: u32, width: u32, height: u32) {
        let mut preview = Vec::new();
        image::RgbImage::from_pixel(width, height, image::Rgb([9, 8, 7]))
            .write_to(
                &mut std::io::Cursor::new(&mut preview),
                image::ImageFormat::Jpeg,
            )
            .unwrap();
        let offset = 8 + 2 + 3 * 12 + 4;
        let mut bytes = b"II*\0\x08\0\0\0\x03\0".to_vec();
        for (tag, kind, value) in [
            (0x0112u16, 3u16, orientation),
            (0x0201, 4, offset),
            (0x0202, 4, preview.len() as u32),
        ] {
            bytes.extend_from_slice(&tag.to_le_bytes());
            bytes.extend_from_slice(&kind.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&preview);
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn the_footprint_of_a_raw_follows_the_frame_it_shows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("photo.nef");
        write_raw(&path, 1, 1600, 1200);
        let path = path.to_string_lossy();

        assert_eq!(full_decode_footprint_mib(&path, Some((1600, 1200))), 6);
        assert_eq!(full_decode_footprint_mib(&path, Some((6000, 4000))), 184);
    }

    #[test]
    fn a_raw_replaced_during_its_decode_leaves_the_new_version_without_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("replaced.nef");
        write_raw(&path, 1, 300, 200);
        let text = path.to_string_lossy();
        let requested = SourceVersion::of(&text, None);
        let ThumbStep::FullDecode(decode) = begin_thumbnail(&text, 64, 64) else {
            panic!("a RAW preview is a full decode");
        };

        crate::content_epochs::mark_changed([&path]);
        decode.run(&text, requested, 64, 64).unwrap();

        let current = SourceVersion::of(&text, None);
        let stored = |version: SourceVersion| {
            cached_dimensions(thumb_cache_get(version.dimensions_key(&text)))
        };
        assert_eq!(stored(requested), Some((300, 200)));
        assert_eq!(stored(current), None);
    }

    #[test]
    fn a_turned_raw_preview_weighs_two_frames() {
        let dir = tempfile::tempdir().unwrap();
        let footprint = |orientation| {
            let path = dir.path().join(format!("turned{orientation}.nef"));
            write_raw(&path, orientation, 2048, 1024);
            let path = path.to_string_lossy();
            FullDecode::new(&path, "nef".to_string(), &raw_header(&path)).footprint_mib
        };

        assert_eq!(footprint(1), 6);
        assert_eq!(footprint(3), 6);
        assert_eq!(footprint(6), 12);
    }

    #[cfg(windows)]
    #[test]
    fn only_opaque_webp_tries_the_system_codec_first() {
        let dir = tempfile::tempdir().unwrap();
        let write_webp = |name: &str, alpha: u8| {
            let path = dir.path().join(name);
            let rgba = image::RgbaImage::from_pixel(64, 64, image::Rgba([10, 20, 30, alpha]));
            let webp = webpx::Encoder::new_rgba(rgba.as_raw(), 64, 64)
                .encode(webpx::Unstoppable)
                .unwrap();
            std::fs::write(&path, webp).unwrap();
            path.to_string_lossy().into_owned()
        };
        let first = |path: &str, ext: &str| {
            FullDecode::new(path, ext.to_string(), &SourceHeader::read(path, ext)).wic_first
        };

        assert!(first(&write_webp("opaque.webp", 255), "webp"));
        assert!(!first(&write_webp("clear.webp", 100), "webp"));
        assert!(first("C:/photos/missing.heic", "heic"));
    }

    /// Environment variable through which [`probe_thumbnail_decode_peak`] passes the case
    /// (`route|path`) to the child process.
    const PROBE_CASE: &str = "RINVA_THUMBNAIL_PROBE_CASE";

    /// Folder of real files for the `app` route, which uses the gallery's path and budget weight.
    const PROBE_SAMPLES: &str = "RINVA_THUMBNAIL_PROBE_SAMPLES";

    /// Time and allocation peak of a large-PNG thumbnail via `image` and WIC, which inform the
    /// WIC threshold and [`full_decode_quarters`]. Each case runs in a child process because the
    /// process peak only grows. Run:
    /// `cargo test --profile release-tests --lib -- --ignored --nocapture probe_thumbnail_decode_peak`.
    #[cfg(windows)]
    #[test]
    #[ignore = "diagnostics: thumbnail decode time and memory measurement"]
    fn probe_thumbnail_decode_peak() {
        if let Ok(case) = std::env::var(PROBE_CASE) {
            run_probe_case(&case);
            return;
        }
        if let Ok(samples) = std::env::var(PROBE_SAMPLES) {
            for entry in std::fs::read_dir(samples).unwrap().flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                probe_route(&name, &path, "app");
            }
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let sizes = [
            (1600, 1200),
            (2400, 1600),
            (3000, 2000),
            (4000, 3000),
            (6000, 4000),
            (8000, 6000),
            (8000, 8000),
            (12000, 9000),
        ];
        for (width, height) in sizes {
            for alpha in [false, true] {
                let name = format!(
                    "{width}x{height}_{}.png",
                    if alpha { "rgba" } else { "rgb" }
                );
                let path = dir.path().join(&name);
                probe_pixels(width, height, alpha).save(&path).unwrap();
                probe_routes(&name, &path);
            }
        }

        let rgb = probe_pixels(8000, 6000, false);
        let name = "8000x6000_rgb16.png";
        let path = dir.path().join(name);
        DynamicImage::ImageRgb16(rgb.to_rgb16())
            .save(&path)
            .unwrap();
        probe_routes(name, &path);

        let name = "8000x6000_rgb.bmp";
        let path = dir.path().join(name);
        rgb.save(&path).unwrap();
        probe_routes(name, &path);

        let name = "8000x6000_rgb.webp";
        let path = dir.path().join(name);
        let webp = webpx::Encoder::new_rgb(rgb.as_bytes(), 8000, 6000)
            .quality(85.0)
            .encode(webpx::Unstoppable)
            .unwrap();
        std::fs::write(&path, webp).unwrap();
        probe_routes(name, &path);
    }

    #[cfg(windows)]
    fn probe_routes(name: &str, path: &std::path::Path) {
        for route in ["image", "wic"] {
            probe_route(name, path, route);
        }
    }

    #[cfg(windows)]
    fn probe_route(name: &str, path: &std::path::Path, route: &str) {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::thumbnail::tests::probe_thumbnail_decode_peak",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PROBE_CASE, format!("{route}|{}", path.display()))
            .output()
            .unwrap();
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            if let Some((_, result)) = line.split_once("PROBE ") {
                println!("{name:<22} {route:<6} {result}");
            }
        }
    }

    /// Photo-like image (smooth gradients with noise) so codec filters and compression behave as
    /// on real files.
    #[cfg(windows)]
    fn probe_pixels(width: u32, height: u32, alpha: bool) -> DynamicImage {
        let mut seed = 0x2545_f491_u32;
        let mut noise = move || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            (seed % 24) as u8
        };
        let channel = |value: u32, span: u32| (value * 200 / span.max(1)) as u8;
        if alpha {
            DynamicImage::ImageRgba8(image::RgbaImage::from_fn(width, height, |x, y| {
                image::Rgba([
                    channel(x, width) + noise(),
                    channel(y, height) + noise(),
                    channel(x + y, width + height) + noise(),
                    if (x / 64 + y / 64) % 3 == 0 { 0 } else { 255 },
                ])
            }))
        } else {
            DynamicImage::ImageRgb8(image::RgbImage::from_fn(width, height, |x, y| {
                image::Rgb([
                    channel(x, width) + noise(),
                    channel(y, height) + noise(),
                    channel(x + y, width + height) + noise(),
                ])
            }))
        }
    }

    #[cfg(windows)]
    fn run_probe_case(case: &str) {
        let (route, path) = case.split_once('|').unwrap();
        crate::windows_thumbnail::ensure_com_initialized().unwrap();
        let (baseline, _) = process_commit();
        let started = std::time::Instant::now();
        let mut weighed = String::new();
        let result = match route {
            "wic" => wic_scaled_thumbnail(path, 256, 256).ok_or("wic failed"),
            "app" => match begin_thumbnail(path, 256, 256) {
                ThumbStep::Done(result) => {
                    weighed.push_str("light path");
                    result.map(|_| ()).map_err(|_| "app failed")
                }
                ThumbStep::FullDecode(decode) => {
                    weighed = format!("weight {} MiB", decode.footprint_mib);
                    decode
                        .run(path, SourceVersion::of(path, None), 256, 256)
                        .map(|_| ())
                        .map_err(|_| "app failed")
                }
            }
            .map(|()| (0, 0, Vec::new())),
            _ => crate::commands::image::decode_oriented(path)
                .and_then(|image| resize_and_encode(image, 256, 256))
                .map_err(|_| "image failed"),
        };
        let elapsed = started.elapsed().as_millis();
        let (_, peak) = process_commit();
        println!(
            "PROBE {elapsed:>5} ms  peak {:>5} MiB  {}  {weighed}",
            (peak.saturating_sub(baseline)) / (1024 * 1024),
            if result.is_ok() { "ok" } else { "failed" }
        );
    }

    /// Current and peak allocated memory of the process.
    #[cfg(windows)]
    fn process_commit() -> (usize, usize) {
        use windows::Win32::System::ProcessStatus::{
            GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
        };
        use windows::Win32::System::Threading::GetCurrentProcess;

        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        // SAFETY: the current-process pseudo-handle needs no closing, and the buffer is a local
        // struct of exactly the size passed.
        unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                &mut counters,
                size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            )
        }
        .unwrap();
        (counters.PagefileUsage, counters.PeakPagefileUsage)
    }

    #[test]
    fn zero_sized_thumbnail_is_refused() {
        assert!(ensure_thumbnail_size(0, 128).is_err());
        assert!(ensure_thumbnail_size(128, 0).is_err());
        assert!(ensure_thumbnail_size(128, 128).is_ok());
    }

    /// Two same-size BMP writes within a second change neither size nor time; the epoch mark is
    /// stored in the cache and survives a restart.
    #[test]
    fn a_change_that_size_and_time_hide_still_gets_a_new_key() {
        let path = "C:/photos/thumbnail_epoch_key.bmp";
        let before = thumb_cache_key(path, Some((10, 100)), 256, 256);

        crate::content_epochs::mark_changed([std::path::Path::new(path)]);
        let after = thumb_cache_key(path, Some((10, 100)), 256, 256);
        assert_ne!(before, after);

        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();
        let id = crate::content_epochs::id_of(std::path::Path::new(path));
        commit_batch_with_epochs(&db, &[], &[(id, 7)], true).unwrap();
        assert_eq!(read_content_epochs(&db, &[id, id + 1]), Some(vec![7, 0]));
    }

    const SECOND: u64 = 1_000_000_000;

    fn stored_thumbnails(db: &Database) -> Vec<u128> {
        let txn = db.begin_read().unwrap();
        let thumbs = txn.open_table(THUMBS_TABLE).unwrap();
        thumbs
            .iter()
            .unwrap()
            .map(|entry| entry.unwrap().0.value())
            .collect()
    }

    /// Without its epoch a path returns to the key a thumbnail of its earlier content may hold.
    #[test]
    fn an_epoch_is_dropped_only_after_every_older_thumbnail() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();
        let old_mark = 5_000;
        let recent_mark = 10_000 - EPOCH_KEY_MARGIN_SECS + 1;
        commit_batch_with_epochs(
            &db,
            &[(1, pack_entry_at(10_000, 4, 4, &[1]).into())],
            &[(1, old_mark * SECOND), (2, recent_mark * SECOND)],
            true,
        )
        .unwrap();

        assert_eq!(
            drop_stale_epochs(&db, 20_000, MAX_STORED_EPOCHS, u64::MAX).unwrap(),
            1
        );

        assert_eq!(
            read_content_epochs(&db, &[1, 2]),
            Some(vec![0, recent_mark * SECOND])
        );
        assert_eq!(stored_thumbnails(&db), vec![1]);
    }

    #[test]
    fn epochs_over_the_limit_evict_the_thumbnails_they_could_expose() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();
        let newer = pack_entry_at(7_000, 4, 4, &[2]);
        commit_batch_with_epochs(
            &db,
            &[
                (1, pack_entry_at(1_000, 4, 4, &[1]).into()),
                (2, newer.clone().into()),
            ],
            &[
                (1, 2_000 * SECOND),
                (2, 3_000 * SECOND),
                (3, 40_000 * SECOND),
            ],
            true,
        )
        .unwrap();

        assert_eq!(drop_stale_epochs(&db, 60_000, 1, u64::MAX).unwrap(), 2);

        assert_eq!(
            read_content_epochs(&db, &[1, 2, 3]),
            Some(vec![0, 0, 40_000 * SECOND])
        );
        assert_eq!(stored_thumbnails(&db), vec![2]);
        assert_eq!(live_bytes(&db).unwrap(), newer.len() as u64);
    }

    #[test]
    fn epochs_of_the_running_session_are_neither_dropped_nor_counted_against_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::create(dir.path().join("thumbs.redb")).unwrap();
        let thumbnail = pack_entry_at(5_000, 4, 4, &[1]);
        commit_batch_with_epochs(
            &db,
            &[(1, thumbnail.clone().into())],
            &[(1, 500 * SECOND), (2, 2_000 * SECOND), (3, 3_000 * SECOND)],
            true,
        )
        .unwrap();

        assert_eq!(
            drop_stale_epochs(&db, 60_000, 1, 2_000 * SECOND).unwrap(),
            1
        );

        assert_eq!(
            read_content_epochs(&db, &[1, 2, 3]),
            Some(vec![0, 2_000 * SECOND, 3_000 * SECOND])
        );
        assert_eq!(stored_thumbnails(&db), vec![1]);
        assert_eq!(live_bytes(&db).unwrap(), thumbnail.len() as u64);
    }

    #[test]
    fn key_from_listing_matches_key_from_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("k.png");
        std::fs::write(&path, [1u8, 2, 3, 4]).unwrap();

        let file = path.to_str().unwrap();
        let stat = file_stat(file);
        assert_ne!(stat, (0, 0), "metadata must be readable");

        assert_eq!(
            thumb_cache_key(file, Some(stat), 256, 256),
            thumb_cache_key(file, None, 256, 256)
        );
    }

    #[test]
    fn key_separates_size_mtime_and_thumbnail_size() {
        let base = thumb_cache_key("a.png", Some((10, 100)), 256, 256);

        assert_ne!(base, thumb_cache_key("b.png", Some((10, 100)), 256, 256));
        assert_ne!(base, thumb_cache_key("a.png", Some((11, 100)), 256, 256));
        assert_ne!(base, thumb_cache_key("a.png", Some((10, 101)), 256, 256));
        assert_ne!(base, thumb_cache_key("a.png", Some((10, 100)), 128, 256));
        assert_ne!(base, thumb_cache_key("a.png", Some((10, 100)), 256, 128));
    }

    #[test]
    fn pack_entry_roundtrip_and_legacy_tail() {
        let thumb = vec![1u8, 2, 3, 4, 5];
        let packed = pack_entry(7, 5, &thumb);
        assert_eq!(unpack_entry(&packed).unwrap(), (7, 5, thumb.clone()));

        // A side longer than u16 must survive packing untruncated.
        let large = pack_entry(70000, 48000, &thumb);
        assert_eq!(unpack_entry(&large).unwrap(), (70000, 48000, thumb.clone()));

        let mut legacy = packed;
        legacy.extend_from_slice(&[9u8; 16]);
        assert_eq!(unpack_entry(&legacy).unwrap(), (7, 5, thumb));
    }
}
