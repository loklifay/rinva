//! Concurrent metadata edits of one file. Each edit reads the file, changes its field and
//! publishes a full copy, so without per-path serialization the second copy would erase the
//! first's field.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use rinva_lib::commands::exif::read_orientation;
use rinva_lib::commands::file_ops::{ExistingDestination, save_image_as};
use rinva_lib::marks::{self, Marks};
use rinva_lib::metadata::{self, MetadataPatch};
use rinva_lib::utils::Orientation;
use std::path::Path;

const ROUNDS: u8 = 20;

fn sample_jpeg(dir: &Path) -> String {
    let path = dir.join("photo.jpg");
    image::RgbImage::from_pixel(16, 16, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    path.to_string_lossy().to_string()
}

fn rating(round: u8) -> Marks {
    Marks {
        rating: round % 5 + 1,
        label: None,
    }
}

fn title(round: u8) -> MetadataPatch {
    MetadataPatch {
        title: Some(format!("Frame {round}")),
        ..MetadataPatch::default()
    }
}

/// Captions use a path with other case and separators, which on Windows is the same file and
/// must serialize with the other side.
#[test]
fn concurrent_edits_of_different_fields_keep_each_other() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = sample_jpeg(dir.path());
    let other_spelling = if cfg!(windows) {
        path.replace('\\', "/").to_uppercase()
    } else {
        path.clone()
    };

    let (lost_ratings, lost_titles) = std::thread::scope(|scope| {
        let ratings = scope.spawn(|| {
            (1..=ROUNDS)
                .filter(|&round| {
                    marks::write(&path, &rating(round)).expect("write marks");
                    marks::read(&path) != rating(round)
                })
                .count()
        });
        let titles = scope.spawn(|| {
            (1..=ROUNDS)
                .filter(|&round| {
                    metadata::update(&other_spelling, &title(round)).expect("write title");
                    metadata::read(&path).title != format!("Frame {round}")
                })
                .count()
        });
        (
            ratings.join().expect("ratings thread"),
            titles.join().expect("titles thread"),
        )
    });

    assert_eq!((lost_ratings, lost_titles), (0, 0));
    assert_eq!(marks::read(&path), rating(ROUNDS));
    assert_eq!(metadata::read(&path).title, format!("Frame {ROUNDS}"));
}

/// Whether the frame in the file is light now. The sample is dark and each inversion flips the
/// answer, showing how many pixel saves reached the file.
fn is_light(path: &str) -> bool {
    image::open(path).expect("decode").to_rgb8().get_pixel(8, 8)[0] > 127
}

/// A rating that read the file before a save would restore old pixels, and a save that read it
/// before the rating would erase it.
#[tokio::test(flavor = "multi_thread")]
async fn pixels_saved_over_the_original_and_a_concurrent_rating_keep_each_other() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = sample_jpeg(dir.path());

    let ratings = tokio::task::spawn_blocking({
        let path = path.clone();
        move || {
            for round in 1..=ROUNDS {
                marks::write(&path, &rating(round)).expect("write marks");
            }
        }
    });
    let mut lost_saves = 0;
    let mut saved_light = is_light(&path);
    for _ in 1..=ROUNDS {
        saved_light = !is_light(&path);
        save_image_as(
            path.clone(),
            path.clone(),
            ExistingDestination::Overwrite,
            0,
            false,
            false,
            true,
            None,
        )
        .await
        .expect("invert");
        if is_light(&path) != saved_light {
            lost_saves += 1;
        }
    }
    ratings.await.expect("ratings task");

    assert_eq!(lost_saves, 0);
    assert_eq!(is_light(&path), saved_light);
    assert_eq!(marks::read(&path), rating(ROUNDS));
}

/// Rename shares the queue with content edits; an edit that read the file before the rename
/// would publish to the old path and resurrect the file there.
#[tokio::test(flavor = "multi_thread")]
async fn a_rename_waits_for_an_edit_of_the_file() {
    use rinva_lib::commands::file_ops::rename_file;
    use rinva_lib::file_edit::FileEdit;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = sample_jpeg(dir.path());

    let edit = FileEdit::begin(&path);
    let rename = tokio::spawn(rename_file(path.clone(), "renamed.jpg".to_string(), None));
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(
        !rename.is_finished() && Path::new(&path).exists(),
        "the rename must not go through while an edit is in progress"
    );

    drop(edit);
    rename
        .await
        .expect("rename task")
        .expect("after the edit ends the rename must go through");
    assert!(dir.path().join("renamed.jpg").exists());
}

/// A metadata publish restores the file times it read before the write, so dates set during it
/// would be undone.
#[tokio::test(flavor = "multi_thread")]
async fn setting_file_dates_waits_for_an_edit_of_the_file() {
    use rinva_lib::commands::file_ops::set_file_dates;
    use rinva_lib::file_edit::FileEdit;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = sample_jpeg(dir.path());
    let modified_before = std::fs::metadata(&path)
        .expect("metadata")
        .modified()
        .expect("modified time");

    let edit = FileEdit::begin(&path);
    let dates = tokio::spawn(set_file_dates(path.clone(), None, Some(1_000_000_000)));
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let modified_meanwhile = std::fs::metadata(&path)
        .expect("metadata")
        .modified()
        .expect("modified time");
    assert!(
        !dates.is_finished() && modified_meanwhile == modified_before,
        "file dates must not change while an edit is in progress"
    );

    drop(edit);
    dates
        .await
        .expect("dates task")
        .expect("after the edit ends the dates must be set");
    let modified_after = std::fs::metadata(&path)
        .expect("metadata")
        .modified()
        .expect("modified time");
    assert_eq!(
        modified_after,
        std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000)
    );
}

/// A sidecar published by an edit while the rename waited moves with the image; a plan made
/// before the wait would not know it and leave it, with its rating, under the old name.
#[tokio::test(flavor = "multi_thread")]
async fn a_sidecar_published_while_a_rename_waits_moves_with_the_image() {
    use rinva_lib::commands::file_ops::rename_file;
    use rinva_lib::file_edit::FileEdit;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.tiff");
    image::RgbImage::from_pixel(16, 16, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    let path = path.to_string_lossy().to_string();

    let edit = FileEdit::begin(&path);
    let rename = tokio::spawn(rename_file(path.clone(), "renamed.tiff".to_string(), None));
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    std::fs::write(dir.path().join("photo.tiff.xmp"), "<x:xmpmeta/>").expect("publish sidecar");
    drop(edit);

    rename
        .await
        .expect("rename task")
        .expect("after the edit ends the rename must go through");
    assert!(dir.path().join("renamed.tiff").exists());
    assert!(dir.path().join("renamed.tiff.xmp").exists());
    assert!(!dir.path().join("photo.tiff.xmp").exists());
}

/// Background removal does not hold the edit queue during the model request, so a rotation can
/// save between its read and write, and a write over the changed file must be refused.
#[tokio::test(flavor = "multi_thread")]
async fn background_removal_over_the_original_keeps_a_rotation_saved_meanwhile() {
    use rinva_lib::commands::background::{HeldCutOut, RemovalRequest, remove_background_with};
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    image::RgbaImage::from_pixel(16, 8, image::Rgba([3, 4, 5, 255]))
        .save(&path)
        .expect("write sample");
    let path = path.to_string_lossy().to_string();

    let overwrite = ExistingDestination::Overwrite;
    let error = remove_background_with(
        &HeldCutOut::default(),
        RemovalRequest {
            id: 1,
            source: path.clone(),
            previewed: None,
            destination: path.clone(),
            existing: overwrite,
            cancel: rinva_lib::commands::cancel::CancelSignal::new(),
        },
        async |frame| {
            save_image_as(
                path.clone(),
                path.clone(),
                overwrite,
                90,
                false,
                false,
                false,
                None,
            )
            .await
            .expect("rotate");
            Ok(frame.to_rgba8())
        },
    )
    .await
    .expect_err("a write over a changed file must be refused");

    assert_eq!(error.code(), ErrorCode::FileChanged);
    let saved = image::open(&path).expect("decode");
    assert_eq!((saved.width(), saved.height()), (8, 16));
}

/// Quarter turns in each of the two tasks. The count is odd: the orientation tag keeps turns
/// modulo four and tasks in lockstep lose every second turn, which an even count would hide.
const QUARTER_TURNS: u8 = 21;

/// A lossless rotation adds the angle to the file's orientation; reading it before a neighboring
/// rotation publishes would lose a quarter turn.
#[tokio::test(flavor = "multi_thread")]
async fn concurrent_lossless_rotations_add_up() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = sample_jpeg(dir.path());

    let rotate_quarters = || async {
        for _ in 1..=QUARTER_TURNS {
            save_image_as(
                path.clone(),
                path.clone(),
                ExistingDestination::Overwrite,
                90,
                false,
                false,
                false,
                None,
            )
            .await
            .expect("rotate");
        }
    };
    tokio::join!(rotate_quarters(), rotate_quarters());

    let quarters = 2 * i32::from(QUARTER_TURNS);
    assert_eq!(
        read_orientation(Path::new(&path)),
        Orientation::from_view(quarters * 90, false, false)
    );
}
