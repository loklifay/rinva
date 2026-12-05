//! Directory listing over IPC. "Empty" and "failed" must differ: the gallery shows an empty
//! list as an empty folder, which would hide both a dropped disk and missing permissions.

use std::path::Path;

use rinva_lib::commands::directory::{entries_for_paths, list_images};

#[tokio::test]
async fn missing_directory_reports_an_error_instead_of_an_empty_list() {
    let dir = tempfile::tempdir().expect("tempdir");
    let missing = dir.path().join("no-such-folder");

    let result = list_images(missing.to_string_lossy().to_string(), false).await;

    assert!(
        result.is_err(),
        "a missing directory must differ from an empty one"
    );
}

#[tokio::test]
async fn a_file_path_is_not_treated_as_an_empty_directory() {
    let dir = tempfile::tempdir().expect("tempdir");
    let file = dir.path().join("photo.png");
    let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([1, 2, 3, 255]));
    image::DynamicImage::ImageRgba8(img)
        .save(&file)
        .expect("write file");

    let result = list_images(file.to_string_lossy().to_string(), false).await;

    assert!(
        result.is_err(),
        "a file instead of a directory must give an error"
    );
}

#[tokio::test]
async fn an_empty_directory_lists_nothing_without_an_error() {
    let dir = tempfile::tempdir().expect("tempdir");

    let images = list_images(dir.path().to_string_lossy().to_string(), false)
        .await
        .expect("an empty directory is read without error");

    assert!(images.is_empty());
}

#[cfg(windows)]
#[tokio::test]
async fn listing_and_path_entries_report_creation_and_modification_times() {
    use std::os::windows::fs::FileTimesExt;
    use std::time::{Duration, UNIX_EPOCH};

    let dir = tempfile::tempdir().expect("tempdir");
    let file = dir.path().join("photo.png");
    std::fs::write(&file, b"fake").expect("write photo");
    let at = |secs| UNIX_EPOCH + Duration::from_secs(secs);
    let times = std::fs::FileTimes::new()
        .set_modified(at(1_800_000_000))
        .set_created(at(1_600_000_000));
    std::fs::File::options()
        .write(true)
        .open(&file)
        .and_then(|handle| handle.set_times(times))
        .expect("set file times");

    let listed = list_images(dir.path().to_string_lossy().to_string(), false)
        .await
        .expect("list folder");
    let by_path = entries_for_paths(vec![file.to_string_lossy().to_string()])
        .await
        .expect("entries for paths");

    for entries in [listed, by_path] {
        let times: Vec<(u64, u64)> = entries.iter().map(|e| (e.modified, e.created)).collect();
        assert_eq!(times, vec![(1_800_000_000, 1_600_000_000)]);
    }
}

fn listed_names(images: &[rinva_lib::models::ImageEntry]) -> Vec<&str> {
    let mut names: Vec<&str> = images.iter().map(|e| e.name.as_str()).collect();
    names.sort_unstable();
    names
}

#[tokio::test]
async fn subfolders_are_listed_only_on_request() {
    let dir = tempfile::tempdir().expect("tempdir");
    let nested = dir.path().join("2026").join("summer");
    std::fs::create_dir_all(&nested).expect("create nested");
    std::fs::write(dir.path().join("top.png"), b"fake").expect("write top");
    std::fs::write(nested.join("deep.jpg"), b"fake").expect("write deep");
    std::fs::write(nested.join("notes.txt"), b"text").expect("write text");
    let root = dir.path().to_string_lossy().to_string();

    let flat = list_images(root.clone(), false).await.expect("list folder");
    let tree = list_images(root, true).await.expect("list subtree");

    assert_eq!(listed_names(&flat), vec!["top.png"]);
    assert_eq!(listed_names(&tree), vec!["deep.jpg", "top.png"]);
    let deep = tree
        .iter()
        .find(|e| e.name == "deep.jpg")
        .expect("deep listed");
    assert_eq!(Path::new(&deep.path), nested.join("deep.jpg"));
}

#[cfg(windows)]
#[tokio::test]
async fn hidden_subfolders_are_skipped() {
    let dir = tempfile::tempdir().expect("tempdir");
    let hidden = dir.path().join("cache");
    std::fs::create_dir(&hidden).expect("create hidden");
    std::fs::write(hidden.join("thumb.png"), b"fake").expect("write hidden file");
    std::fs::write(dir.path().join("photo.png"), b"fake").expect("write photo");
    let status = std::process::Command::new("attrib")
        .arg("+h")
        .arg(&hidden)
        .status()
        .expect("run attrib");
    assert!(status.success(), "attrib +h failed");

    let tree = list_images(dir.path().to_string_lossy().to_string(), true)
        .await
        .expect("list subtree");

    assert_eq!(listed_names(&tree), vec!["photo.png"]);
}

/// A junction rather than a symlink, since it needs no administrator rights.
#[cfg(windows)]
#[tokio::test]
async fn junctions_are_not_followed() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("photo.png"), b"fake").expect("write photo");
    let link = dir.path().join("loop");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(dir.path())
        .stdout(std::process::Stdio::null())
        .status()
        .expect("run mklink");
    assert!(status.success(), "mklink /J failed");

    let tree = list_images(dir.path().to_string_lossy().to_string(), true)
        .await
        .expect("list subtree");

    assert_eq!(listed_names(&tree), vec!["photo.png"]);
}

#[tokio::test]
async fn entries_for_paths_picks_only_readable_images() {
    let dir = tempfile::tempdir().expect("tempdir");

    let photo = dir.path().join("photo.png");
    let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([1, 2, 3, 255]));
    image::DynamicImage::ImageRgba8(img)
        .save(&photo)
        .expect("write image");

    let text = dir.path().join("notes.txt");
    std::fs::write(&text, b"not an image").expect("write text");

    let missing = dir.path().join("gone.png");
    let subdir = dir.path().join("nested.png");
    std::fs::create_dir(&subdir).expect("create dir");

    let entries = rinva_lib::commands::directory::entries_for_paths(vec![
        photo.to_string_lossy().to_string(),
        text.to_string_lossy().to_string(),
        missing.to_string_lossy().to_string(),
        subdir.to_string_lossy().to_string(),
    ])
    .await
    .expect("a set of paths is read without error");

    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["photo.png"]);
    assert_eq!(entries[0].extension, "png");
    assert!(entries[0].size > 0);
}

/// The caller matches entries to its list by position.
#[tokio::test]
async fn entries_for_paths_keeps_the_requested_order() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut paths = Vec::new();
    for name in ["c.png", "a.png", "b.png"] {
        let path = dir.path().join(name);
        let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([9, 9, 9, 255]));
        image::DynamicImage::ImageRgba8(img)
            .save(&path)
            .expect("write image");
        paths.push(path.to_string_lossy().to_string());
    }

    let entries = rinva_lib::commands::directory::entries_for_paths(paths)
        .await
        .expect("a set of paths is read without error");

    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["c.png", "a.png", "b.png"]);
}

/// A new subfolder arrives as a folder; the watcher event does not list its files.
#[tokio::test]
async fn probing_paths_answers_as_the_listing_would() {
    use rinva_lib::commands::directory::probe_listing_paths;

    let dir = tempfile::tempdir().expect("tempdir");
    let outside = tempfile::tempdir().expect("tempdir");
    let nested = dir.path().join("2026");
    std::fs::create_dir(&nested).expect("create nested");
    std::fs::write(dir.path().join("top.png"), b"fake").expect("write top");
    std::fs::write(nested.join("deep.jpg"), b"fake").expect("write deep");
    std::fs::write(dir.path().join("notes.txt"), b"text").expect("write text");
    std::fs::write(outside.path().join("other.png"), b"fake").expect("write other");
    let root = dir.path().to_string_lossy().to_string();
    let paths: Vec<String> = [
        dir.path().join("top.png"),
        nested.join("deep.jpg"),
        dir.path().join("notes.txt"),
        dir.path().join("gone.png"),
        nested.clone(),
        outside.path().join("other.png"),
    ]
    .iter()
    .map(|path| path.to_string_lossy().to_string())
    .collect();

    for recursive in [false, true] {
        let probe = probe_listing_paths(root.clone(), recursive, paths.clone())
            .await
            .expect("probe paths");
        let listing = list_images(root.clone(), recursive)
            .await
            .expect("list folder");

        assert_eq!(listed_names(&probe.entries), listed_names(&listing));
        assert!(!probe.uncertain);
        let folders: Vec<&Path> = probe.folders.iter().map(Path::new).collect();
        if recursive {
            assert_eq!(folders, vec![nested.as_path()]);
        } else {
            assert!(
                folders.is_empty(),
                "without subfolders the folder is not needed by the listing"
            );
        }
    }
}

#[cfg(windows)]
#[tokio::test]
async fn probing_paths_skips_hidden_subfolders() {
    use rinva_lib::commands::directory::probe_listing_paths;

    let dir = tempfile::tempdir().expect("tempdir");
    let hidden = dir.path().join("cache");
    std::fs::create_dir(&hidden).expect("create hidden");
    std::fs::write(hidden.join("thumb.png"), b"fake").expect("write hidden file");
    let status = std::process::Command::new("attrib")
        .arg("+h")
        .arg(&hidden)
        .status()
        .expect("run attrib");
    assert!(status.success(), "attrib +h failed");

    let probe = probe_listing_paths(
        dir.path().to_string_lossy().to_string(),
        true,
        vec![
            hidden.to_string_lossy().to_string(),
            hidden.join("thumb.png").to_string_lossy().to_string(),
        ],
    )
    .await
    .expect("probe paths");

    assert!(probe.entries.is_empty());
    assert!(probe.folders.is_empty());
}

/// Run: `cargo test --release --test directory -- --ignored --nocapture listing_payload`.
#[test]
#[ignore = "diagnostics: listing response weight for 50,000 files"]
fn listing_payload_size_for_a_huge_directory() {
    use rinva_lib::models::ImageEntry;

    let entries: Vec<ImageEntry> = (0..50_000u32)
        .map(|i| ImageEntry {
            path: format!(r"D:\Photos\2026\album\IMG_{i:05}.jpg"),
            name: format!("IMG_{i:05}.jpg"),
            extension: "jpg".to_string(),
            size: 4_500_000,
            modified: 1_800_000_000,
            created: 1_700_000_000,
            is_raw: false,
            is_archive: false,
        })
        .collect();

    let started = std::time::Instant::now();
    let json = serde_json::to_string(&entries).expect("serialize");
    println!(
        "list_images(50,000): {} KB JSON, build {} ms",
        json.len() / 1024,
        started.elapsed().as_millis()
    );
}
