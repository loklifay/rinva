//! Clipboard image snapshots: a pasted PNG is cached as a file, repeating the paste reuses the
//! file, old snapshots are cleaned up, and the snapshot is read-only.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::io::Cursor;
use std::path::Path;

/// Solid-color PNG; different colors give different snapshots.
fn png(color: [u8; 4]) -> Vec<u8> {
    let frame = image::RgbaImage::from_pixel(4, 4, image::Rgba(color));
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(frame)
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode png");
    bytes
}

fn snapshots_in(root: &Path) -> usize {
    std::fs::read_dir(root).expect("read snapshot root").count()
}

#[test]
fn a_pasted_image_lands_as_a_png_file() {
    let root = tempfile::tempdir().expect("tempdir");
    let bytes = png([10, 20, 30, 255]);

    let entry = rinva_lib::clipboard::save_at(&bytes, root.path()).expect("save snapshot");

    assert_eq!(entry.extension, "png");
    assert_eq!(entry.size, bytes.len() as u64);
    assert_eq!(
        std::fs::read(&entry.path).expect("read snapshot"),
        bytes,
        "the viewer opens the snapshot by path, so the pasted bytes must be there"
    );
}

#[test]
fn pasting_the_same_image_again_reuses_the_snapshot() {
    let root = tempfile::tempdir().expect("tempdir");
    let bytes = png([10, 20, 30, 255]);

    let first = rinva_lib::clipboard::save_at(&bytes, root.path()).expect("first paste");
    let second = rinva_lib::clipboard::save_at(&bytes, root.path()).expect("second paste");

    assert_eq!(
        first.path, second.path,
        "the viewer and thumbnail caches are keyed by path, so the same image must give the same file"
    );
    assert_eq!(snapshots_in(root.path()), 1);
}

#[test]
fn a_snapshot_overwritten_with_other_bytes_of_the_same_length_is_written_again() {
    let root = tempfile::tempdir().expect("tempdir");
    let bytes = png([10, 20, 30, 255]);
    let first = rinva_lib::clipboard::save_at(&bytes, root.path()).expect("first paste");
    let mut foreign = bytes.clone();
    if let Some(last) = foreign.last_mut() {
        *last ^= 1;
    }
    std::fs::write(&first.path, foreign).expect("overwrite snapshot");

    let second = rinva_lib::clipboard::save_at(&bytes, root.path()).expect("second paste");

    assert_eq!(first.path, second.path);
    assert_eq!(std::fs::read(&second.path).expect("read snapshot"), bytes);
}

#[test]
fn old_snapshots_are_swept_and_the_latest_one_stays() {
    let root = tempfile::tempdir().expect("tempdir");

    let mut latest = None;
    for shade in 0..10u8 {
        latest = Some(
            rinva_lib::clipboard::save_at(&png([shade, 0, 0, 255]), root.path())
                .expect("save snapshot"),
        );
    }

    assert!(
        snapshots_in(root.path()) < 10,
        "every paste would add a file to the user profile without end"
    );
    assert!(
        Path::new(&latest.expect("latest snapshot").path).exists(),
        "cleanup must not remove the snapshot that is open right now"
    );
}

#[test]
fn bytes_that_are_not_png_are_refused() {
    let root = tempfile::tempdir().expect("tempdir");
    let mut jpeg = Vec::new();
    image::DynamicImage::ImageRgb8(image::RgbImage::new(4, 4))
        .write_to(&mut Cursor::new(&mut jpeg), image::ImageFormat::Jpeg)
        .expect("encode jpeg");

    assert!(
        rinva_lib::clipboard::save_at(&jpeg, root.path()).is_err(),
        "the snapshot gets the .png extension, and a foreign format under it would not open"
    );
    assert_eq!(snapshots_in(root.path()), 0);
}

#[test]
fn a_snapshot_refuses_to_be_written() {
    let root = rinva_lib::app_dirs::data_local_dir().expect("data directory");
    let snapshot = root.join("clipboard").join("0123456789abcdef.png");

    assert!(
        rinva_lib::read_only::deny_write(&snapshot.to_string_lossy()).is_err(),
        "an edit of the snapshot would go into the cache and vanish with its cleanup"
    );
    assert!(
        rinva_lib::read_only::deny_write(
            &root.join("clipboard-old").join("a.png").to_string_lossy()
        )
        .is_ok(),
        "a neighboring directory with a similar name is not a snapshot directory"
    );
}
