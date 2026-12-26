//! ZIP/CBZ archive viewing: the directory is read at once, entries on access.

// Clippy treats only `#[test]` functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use rinva_lib::commands::print::{
    PrintItem, PrintLayout, PrintSettings, SHEET_PRINTER, preview_page, render_sheets,
};
use rinva_lib::file_edit::FileRevision;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use zip::write::SimpleFileOptions;

/// Solid-color PNG, so the unpacked entry can be identified by its color.
fn png(color: [u8; 4]) -> Vec<u8> {
    let frame = image::RgbaImage::from_pixel(4, 4, image::Rgba(color));
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(frame)
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode png");
    bytes
}

/// Uses Deflate like archives from other tools, which needs the `zip` feature `deflate-flate2`.
fn build_archive(path: &Path, entries: &[(&str, Vec<u8>)]) {
    let file = std::fs::File::create(path).expect("create archive");
    let mut writer = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in entries {
        writer.start_file(*name, options).expect("start entry");
        writer.write_all(bytes).expect("write entry");
    }
    writer.finish().expect("finish archive");
}

/// The archive registry is process-wide and keeps only a few recent archives, so parallel tests
/// serialize on this lock, held by [`Fixture`].
static REGISTRY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct Fixture {
    _registry: std::sync::MutexGuard<'static, ()>,
    _root: tempfile::TempDir,
    archive: PathBuf,
    cache: PathBuf,
}

fn fixture(name: &str, entries: &[(&str, Vec<u8>)]) -> Fixture {
    // A poisoned lock only means another test failed while holding it.
    let registry = REGISTRY_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = tempfile::tempdir().expect("tempdir");
    let archive = root.path().join(name);
    build_archive(&archive, entries);
    let cache = root.path().join("cache");
    std::fs::create_dir_all(&cache).expect("create cache root");
    Fixture {
        _registry: registry,
        _root: root,
        archive,
        cache,
    }
}

fn open(fixture: &Fixture) -> Vec<rinva_lib::models::ImageEntry> {
    rinva_lib::archive::open_at(&fixture.archive.to_string_lossy(), &fixture.cache)
        .expect("open archive")
}

#[test]
fn the_listing_arrives_before_anything_is_unpacked() {
    let fixture = fixture(
        "book.cbz",
        &[
            ("ch01/002.png", png([10, 20, 30, 255])),
            ("ch01/001.png", png([200, 0, 0, 255])),
        ],
    );

    let entries = open(&fixture);

    assert_eq!(
        entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
        vec!["001.png", "002.png"],
        "pages must arrive in natural name order"
    );
    for entry in &entries {
        assert!(
            !Path::new(&entry.path).exists(),
            "the entry was unpacked before it was requested: {}",
            entry.path
        );
    }
}

#[test]
fn an_entry_is_unpacked_on_the_first_request() {
    let red = png([200, 0, 0, 255]);
    let fixture = fixture("book.cbz", &[("ch01/001.png", red.clone())]);

    let entries = open(&fixture);
    let page = &entries[0];

    rinva_lib::archive::ensure_ready_blocking(&page.path).expect("unpack entry");

    assert_eq!(
        std::fs::read(&page.path).expect("read unpacked entry"),
        red,
        "the unpacked page must match the archive entry"
    );
    assert_eq!(
        rinva_lib::archive::owner_of(&page.path).as_deref(),
        Some(fixture.archive.as_path()),
        "the archive itself must be found by the entry path"
    );
}

#[test]
fn reopening_an_archive_reuses_what_is_already_unpacked() {
    let bytes = png([7, 7, 7, 255]);
    let fixture = fixture("book.cbz", &[("001.png", bytes.clone())]);

    let first = open(&fixture);
    rinva_lib::archive::ensure_ready_blocking(&first[0].path).expect("unpack entry");

    // A same-length mark: unpacking again would overwrite it with the entry content.
    let mut marked = std::fs::read(&first[0].path).expect("read unpacked entry");
    marked[0] ^= 0xff;
    std::fs::write(&first[0].path, &marked).expect("mark unpacked entry");

    let second = open(&fixture);
    rinva_lib::archive::ensure_ready_blocking(&second[0].path).expect("second open");

    assert_eq!(
        std::fs::read(&second[0].path).expect("read again"),
        marked,
        "what was unpacked on the previous open must stay in place"
    );
}

/// The repack keeps the archive length and modification time, so only the entries reveal it.
#[test]
fn a_repacked_archive_shows_its_new_pages() {
    let fixture = fixture("book.cbz", &[("001.png", vec![1u8; 1000])]);
    let first = open(&fixture);
    rinva_lib::archive::ensure_ready_blocking(&first[0].path).expect("unpack entry");

    let before = std::fs::metadata(&fixture.archive).expect("archive metadata");
    build_archive(&fixture.archive, &[("001.png", vec![2u8; 1000])]);
    std::fs::File::options()
        .write(true)
        .open(&fixture.archive)
        .and_then(|file| file.set_modified(before.modified().expect("mtime")))
        .expect("restore mtime");
    assert_eq!(
        std::fs::metadata(&fixture.archive).expect("metadata").len(),
        before.len()
    );

    let second = open(&fixture);
    rinva_lib::archive::ensure_ready_blocking(&second[0].path).expect("unpack repacked entry");

    assert_eq!(
        std::fs::read(&second[0].path).expect("read unpacked entry"),
        vec![2u8; 1000],
        "the page of the repacked archive must replace the earlier one"
    );
}

/// ZIP distinguishes `A.png` from `a.png`; Windows does not.
#[test]
fn entries_differing_only_in_case_unpack_into_separate_files() {
    let red = png([200, 0, 0, 255]);
    let blue = png([0, 0, 200, 255]);
    let green = png([0, 200, 0, 255]);
    let gray = png([90, 90, 90, 255]);
    let fixture = fixture(
        "book.cbz",
        &[
            ("A.png", red.clone()),
            ("a.png", blue.clone()),
            ("ch01/001.png", green.clone()),
            ("ch02/001.png", gray.clone()),
        ],
    );

    for pass in ["first open", "repeated open"] {
        let entries = open(&fixture);
        let mut keys: Vec<String> = entries
            .iter()
            .map(|entry| rinva_lib::utils::path_compare_key(Path::new(&entry.path)))
            .collect();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), 4, "{pass}: every entry has its own path");

        let mut pages = Vec::new();
        for entry in &entries {
            rinva_lib::archive::ensure_ready_blocking(&entry.path).expect("unpack entry");
            pages.push((
                entry.name.clone(),
                std::fs::read(&entry.path).expect("read unpacked entry"),
            ));
        }
        pages.sort();
        let mut expected = vec![
            ("001.png".to_string(), green.clone()),
            ("001.png".to_string(), gray.clone()),
            ("A.png".to_string(), red.clone()),
            ("a.png".to_string(), blue.clone()),
        ];
        expected.sort();
        assert!(
            pages == expected,
            "{pass}: every name must open its own content"
        );
    }
}

/// `source.txt` is the file in the unpack directory that names the archive.
#[test]
fn a_file_named_as_a_directory_of_other_pages_unpacks_beside_them() {
    let pages = [
        ("a.png", png([200, 0, 0, 255])),
        ("a.png/01.png", png([0, 0, 200, 255])),
        ("source.txt/02.png", png([0, 200, 0, 255])),
    ];
    let mut expected: Vec<Vec<u8>> = pages.iter().map(|(_, bytes)| bytes.clone()).collect();
    expected.sort();

    for reversed in [false, true] {
        let fixture = fixture("book.cbz", &pages);
        for pass in ["first open", "repeated open"] {
            let mut entries = open(&fixture);
            if reversed {
                entries.reverse();
            }
            let mut shown: Vec<Vec<u8>> = entries
                .iter()
                .map(|entry| {
                    rinva_lib::archive::ensure_ready_blocking(&entry.path).expect("unpack entry");
                    std::fs::read(&entry.path).expect("read unpacked entry")
                })
                .collect();
            shown.sort();
            assert!(shown == expected, "{pass}: every page must be readable");
        }
    }
}

/// The thumbnail cache key uses size and date, so they must match before and after unpacking.
#[test]
fn entry_size_and_date_are_known_before_unpacking() {
    let bytes = png([0, 128, 255, 255]);
    let fixture = fixture("book.cbz", &[("001.png", bytes.clone())]);

    let entries = open(&fixture);
    let page = &entries[0];
    let before = rinva_lib::archive::entry_stat(&page.path).expect("stat before unpacking");

    rinva_lib::archive::ensure_ready_blocking(&page.path).expect("unpack entry");

    assert_eq!(before.0, bytes.len() as u64);
    assert_eq!(
        rinva_lib::archive::entry_stat(&page.path),
        Some(before),
        "unpacking must not change the entry size and date"
    );
}

#[test]
fn an_unpacked_entry_refuses_to_be_written() {
    let fixture = fixture("book.cbz", &[("001.png", png([1, 2, 3, 255]))]);

    let entries = open(&fixture);

    assert!(
        rinva_lib::read_only::deny_write(&entries[0].path).is_err(),
        "an edit of the entry would go into the unpack cache and vanish with its cleanup"
    );
    assert!(
        rinva_lib::read_only::deny_write(&fixture.archive.to_string_lossy()).is_ok(),
        "the archive itself is not an archive entry"
    );
}

#[test]
fn a_write_to_the_unpack_cache_through_another_spelling_is_refused() {
    use rinva_lib::error::ErrorCode;
    use rinva_lib::utils::{canonicalize_normalized, resolve_output_path};

    let fixture = fixture("book.cbz", &[("001.png", png([1, 2, 3, 255]))]);
    let cache = canonicalize_normalized(&fixture.cache).expect("canonicalize cache");
    let entries = rinva_lib::archive::open_at(&fixture.archive.to_string_lossy(), &cache)
        .expect("open archive");
    let entry = Path::new(&entries[0].path);
    std::fs::create_dir_all(entry.parent().expect("entry folder")).expect("create entry folder");
    let detour = cache.with_file_name("detour");
    std::fs::create_dir(&detour).expect("create detour");
    let respelled = detour
        .join("..")
        .join("cache")
        .join(entry.strip_prefix(&cache).expect("entry under the cache"));

    let error = resolve_output_path(&respelled.to_string_lossy())
        .expect_err("the resolved destination lies in the cache");

    assert_eq!(error.code(), ErrorCode::ArchiveReadOnly);
}

#[test]
fn an_evicted_archive_is_reopened_on_request() {
    let red = png([200, 0, 0, 255]);
    let fixture = fixture("book.cbz", &[("001.png", red.clone())]);
    let page = open(&fixture).remove(0);

    push_out_of_registry(&fixture, &page.path);

    assert!(
        rinva_lib::read_only::deny_write(&page.path).is_err(),
        "eviction does not lift the write ban"
    );
    rinva_lib::archive::ensure_ready_blocking(&page.path).expect("unpack evicted entry");
    assert_eq!(
        std::fs::read(&page.path).expect("read unpacked entry"),
        red,
        "the unpacked page must match the entry of its own archive"
    );
    assert_eq!(
        rinva_lib::archive::owner_of(&page.path).as_deref(),
        Some(fixture.archive.as_path())
    );
}

/// Fast paging abandons a page before its unpack: it must not take the queue or the disk.
#[tokio::test]
async fn a_cancelled_page_request_unpacks_nothing() {
    let fixture = fixture("book.cbz", &[("001.png", png([3, 2, 1, 255]))]);
    let page = open(&fixture).remove(0);
    let stop = rinva_lib::commands::cancel::CancelSignal::new();
    stop.cancel();

    let result = rinva_lib::archive::ensure_ready_cancellable(&page.path, Some(&stop)).await;

    assert_eq!(
        result.map_err(|error| error.code()).err(),
        Some(rinva_lib::error::ErrorCode::Cancelled)
    );
    assert!(
        !Path::new(&page.path).exists(),
        "a cancelled request must not unpack the page"
    );
}

#[test]
fn a_batch_read_answers_an_archive_entry_with_an_empty_slot() {
    let fixture = fixture("book.cbz", &[("001.png", png([4, 5, 6, 255]))]);
    let entries = open(&fixture);
    let plain = fixture.archive.with_file_name("plain.png");
    std::fs::write(&plain, png([6, 5, 4, 255])).expect("write plain file");
    let plain = plain.to_string_lossy().into_owned();
    let paths = vec![plain.clone(), entries[0].path.clone(), plain.clone()];

    let answers = rinva_lib::commands::batch::read_ordered_blocking(
        &paths,
        &AtomicBool::new(false),
        |path| Some(path.to_string()),
    );

    assert_eq!(answers, vec![Some(plain.clone()), None, Some(plain)]);
}

#[test]
fn a_cancelled_batch_read_keeps_length_and_order() {
    let fixture = fixture("book.cbz", &[("001.png", png([4, 5, 6, 255]))]);
    let entries = open(&fixture);
    let mut paths: Vec<String> = (0..1024)
        .map(|index| format!("plain-{index}.png"))
        .collect();
    paths.insert(1, entries[0].path.clone());
    let cancelled = AtomicBool::new(false);

    let answers = rinva_lib::commands::batch::read_ordered_blocking(&paths, &cancelled, |path| {
        cancelled.store(true, Ordering::Relaxed);
        Some(path.to_string())
    });

    assert_eq!(answers.len(), paths.len());
    assert_eq!(answers[1], None, "an archive entry is not readable");
    for (path, answer) in paths.iter().zip(&answers) {
        if let Some(answer) = answer {
            assert_eq!(
                answer, path,
                "the answer must sit at the position of its path"
            );
        }
    }
    assert!(
        answers.iter().filter(|answer| answer.is_none()).count() > 1,
        "after cancellation the paths must be skipped"
    );
}

/// The ZIP header allows a name like `..\\..\\system32\\a.png`.
#[test]
fn an_entry_cannot_escape_the_unpack_directory() {
    let fixture = fixture(
        "evil.zip",
        &[
            ("../escaped.png", png([255, 0, 0, 255])),
            ("__MACOSX/._001.png", png([0, 255, 0, 255])),
            ("readme.txt", b"not an image".to_vec()),
            ("001.png", png([0, 0, 255, 255])),
        ],
    );

    let entries = open(&fixture);

    assert_eq!(
        entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
        vec!["001.png"],
        "only the real page must remain in the list"
    );
}

/// Five 1 KB pages against a 2.5 KB limit.
fn long_book(protected_for: std::time::Duration) -> (Fixture, Vec<String>) {
    let pages: Vec<(String, Vec<u8>)> = (0..5u8)
        .map(|page| (format!("{page:03}.png"), vec![page; 1000]))
        .collect();
    let named: Vec<(&str, Vec<u8>)> = pages
        .iter()
        .map(|(name, bytes)| (name.as_str(), bytes.clone()))
        .collect();
    let fixture = fixture("long.cbz", &named);
    let limit = rinva_lib::archive::CacheLimit {
        bytes: 2500,
        protected_for,
    };
    let paths = rinva_lib::archive::open_with_limit(
        &fixture.archive.to_string_lossy(),
        &fixture.cache,
        limit,
    )
    .expect("open archive")
    .into_iter()
    .map(|entry| entry.path)
    .collect();
    (fixture, paths)
}

#[test]
fn a_long_read_keeps_the_open_book_within_the_limit() {
    let (_fixture, pages) = long_book(std::time::Duration::ZERO);

    for page in &pages {
        rinva_lib::archive::ensure_ready_blocking(page).expect("unpack page");
        assert!(
            Path::new(page).exists(),
            "the requested page must be on disk"
        );
    }

    let unpacked = pages.iter().filter(|page| Path::new(page).exists()).count();
    assert!(unpacked <= 2, "{unpacked} pages on disk exceed the limit");
    rinva_lib::archive::ensure_ready_blocking(&pages[0]).expect("unpack again");
    assert_eq!(
        std::fs::read(&pages[0]).expect("read page"),
        vec![0u8; 1000]
    );
}

/// Opens nine other archives: the registry keeps only a few, so the owner of `page` leaves it.
fn push_out_of_registry(fixture: &Fixture, page: &str) {
    let others = fixture.cache.parent().expect("fixture root");
    for index in 0..9 {
        let other = others.join(format!("other-{index}.cbz"));
        build_archive(&other, &[("001.png", png([0, 0, 200, 255]))]);
        rinva_lib::archive::open_at(&other.to_string_lossy(), &fixture.cache)
            .expect("open other archive");
    }
    assert_eq!(
        rinva_lib::archive::owner_of(page),
        None,
        "the first archive must be evicted from the registry"
    );
}

#[test]
fn pages_unpacked_before_a_reopening_stay_within_the_limit() {
    let (fixture, pages) = long_book(std::time::Duration::ZERO);
    let on_disk = || pages.iter().filter(|page| Path::new(page).exists()).count();

    for dropped in [false, true] {
        for page in &pages[..2] {
            rinva_lib::archive::ensure_ready_blocking(page).expect("unpack page");
        }
        if dropped {
            push_out_of_registry(&fixture, &pages[0]);
        }

        open(&fixture);
        rinva_lib::archive::ensure_ready_blocking(&pages[4]).expect("unpack a later page");

        assert!(
            on_disk() <= 2,
            "{} pages on disk exceed the limit, dropped: {dropped}",
            on_disk()
        );
    }
}

/// The WebView or WIC may still be reading a page requested a moment ago.
#[test]
fn pages_read_a_moment_ago_are_not_evicted() {
    let (_fixture, pages) = long_book(std::time::Duration::from_secs(600));

    for page in &pages {
        rinva_lib::archive::ensure_ready_blocking(page).expect("unpack page");
    }

    assert!(pages.iter().all(|page| Path::new(page).exists()));
}

/// A print job reads one page while later pages are unpacked around it.
#[test]
fn a_held_page_survives_the_unpacking_of_later_pages() {
    let (_fixture, pages) = long_book(std::time::Duration::ZERO);

    let held = rinva_lib::archive::hold_blocking(&pages[0]).expect("hold first page");
    for page in &pages[1..] {
        rinva_lib::archive::ensure_ready_blocking(page).expect("unpack page");
    }

    assert_eq!(
        std::fs::read(&pages[0]).expect("read held page"),
        vec![0u8; 1000],
        "a held page must stay on disk"
    );
    drop(held);
}

/// The archive leaves the registry while its page is read, or before an unpacked page is held.
#[test]
fn a_held_page_survives_the_sweep_after_its_archive_leaves_the_registry() {
    let red = png([200, 0, 0, 255]);
    for held_first in [true, false] {
        let fixture = fixture("book.cbz", &[("001.png", red.clone())]);
        let page = open(&fixture).remove(0);
        let hold = || rinva_lib::archive::hold_blocking(&page.path).expect("hold page");

        let held = if held_first {
            let held = hold();
            push_out_of_registry(&fixture, &page.path);
            held
        } else {
            rinva_lib::archive::ensure_ready_blocking(&page.path).expect("unpack page");
            push_out_of_registry(&fixture, &page.path);
            hold()
        };
        rinva_lib::archive::gc_at(&fixture.cache, 0);

        assert_eq!(
            std::fs::read(&page.path).expect("read held page"),
            red,
            "a held page must stay on disk, held first: {held_first}"
        );
        drop(held);
        rinva_lib::archive::gc_at(&fixture.cache, 0);
        assert!(
            !Path::new(&page.path).exists(),
            "a released page is swept like any other"
        );
    }
}

#[test]
fn a_print_preview_shows_pages_evicted_while_its_sheet_was_unpacked() {
    let page = png([200, 0, 0, 255]);
    let fixture = fixture(
        "book.cbz",
        &[
            ("001.png", page.clone()),
            ("002.png", page.clone()),
            ("003.png", page.clone()),
        ],
    );
    let limit = rinva_lib::archive::CacheLimit {
        bytes: page.len() as u64,
        protected_for: std::time::Duration::ZERO,
    };
    let pages = rinva_lib::archive::open_with_limit(
        &fixture.archive.to_string_lossy(),
        &fixture.cache,
        limit,
    )
    .expect("open archive");
    for page in &pages {
        rinva_lib::archive::ensure_ready_blocking(&page.path).expect("unpack page");
    }
    assert!(
        !Path::new(&pages[0].path).exists(),
        "the first page must be evicted by the later ones"
    );

    let items: Vec<PrintItem> = pages
        .iter()
        .map(|page| {
            serde_json::from_value(serde_json::json!({ "path": page.path })).expect("print item")
        })
        .collect();
    let preview =
        preview_page(&items, &contact_sheet(), 200.0, 300.0, 0, SHEET_PRINTER).expect("preview");

    assert_eq!(
        preview
            .cells
            .iter()
            .map(|cell| cell.item)
            .collect::<Vec<_>>(),
        vec![0, 1, 2]
    );
}

#[test]
fn a_page_unpacked_again_after_it_was_shown_is_printed() {
    let fixture = fixture("book.cbz", &[("001.png", png([200, 0, 0, 255]))]);
    let page = open(&fixture).remove(0).path;
    rinva_lib::archive::ensure_ready_blocking(&page).expect("unpack page");
    let shown = FileRevision::of(Path::new(&page)).expect("revision");
    std::fs::remove_file(&page).expect("evict the page");
    let item = serde_json::from_value(serde_json::json!({ "path": page, "revision": shown }))
        .expect("print item");
    let settings = PrintSettings {
        printer_name: String::new(),
        grayscale: false,
        layout: contact_sheet(),
    };

    let mut sheets = 0;
    render_sheets(&[item], &settings, (100.0, 150.0), |_| {
        sheets += 1;
        Ok(())
    })
    .expect("render");

    assert_eq!(sheets, 1);
    assert_ne!(FileRevision::of(Path::new(&page)).expect("revision"), shown);
}

fn contact_sheet() -> PrintLayout {
    serde_json::from_value(serde_json::json!({
        "copies": 1,
        "orientation": "portrait",
        "scaleMode": "fit",
        "customScale": 100.0,
        "centerOnPage": true,
        "margins": { "top": 0.0, "bottom": 0.0, "left": 0.0, "right": 0.0 },
        "rows": 2,
        "columns": 2,
        "caption": "fileName"
    }))
    .expect("print layout")
}

#[test]
fn a_page_deleted_from_outside_is_unpacked_again() {
    let red = png([200, 0, 0, 255]);
    let fixture = fixture("book.cbz", &[("001.png", red.clone())]);
    let page = open(&fixture).remove(0);
    rinva_lib::archive::ensure_ready_blocking(&page.path).expect("unpack page");

    std::fs::remove_file(&page.path).expect("delete the unpacked page");
    let held = rinva_lib::archive::hold_blocking(&page.path).expect("hold page");

    assert_eq!(std::fs::read(&page.path).expect("read page"), red);
    drop(held);
}

#[test]
fn the_sweep_keeps_the_open_archive_and_evicts_the_rest() {
    let fixture = fixture("book.cbz", &[("001.png", png([9, 9, 9, 255]))]);

    let entries = open(&fixture);
    rinva_lib::archive::ensure_ready_blocking(&entries[0].path).expect("unpack entry");

    let stale = fixture.cache.join("00000000deadbeef");
    std::fs::create_dir_all(&stale).expect("create stale dir");
    std::fs::write(stale.join("old.png"), vec![0u8; 4096]).expect("write stale file");

    rinva_lib::archive::gc_at(&fixture.cache, 0);

    assert!(!stale.exists(), "the orphaned directory must go");
    assert!(
        Path::new(&entries[0].path).exists(),
        "cleanup must not touch the directory of an open archive"
    );
}
