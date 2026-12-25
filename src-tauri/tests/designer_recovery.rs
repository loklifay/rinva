//! Designer autosave draft: a folder with a description and immutable surface files.
//!
//! An unchanged surface is not resent, the description is published whole, an interrupted write
//! leaves earlier data intact, and a draft in the older container format still opens.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use rinva_lib::commands::recovery::{RecoveryDraft, SaveDraftArgs, SurfaceRef};
use std::io::Write;
use std::path::Path;
use zip::write::SimpleFileOptions;

fn surface(name: &str, id: &str, len: usize) -> SurfaceRef {
    SurfaceRef {
        name: name.to_string(),
        id: id.to_string(),
        len,
    }
}

/// Saves with the `sent` bytes concatenated in the envelope tail.
fn save(
    draft: &RecoveryDraft,
    manifest: serde_json::Value,
    surfaces: Vec<SurfaceRef>,
    sent: &[(&str, &[u8])],
) -> Vec<String> {
    let payload: Vec<u8> = sent.iter().flat_map(|(_, bytes)| bytes.to_vec()).collect();
    draft
        .save(
            SaveDraftArgs {
                manifest,
                surfaces,
                sent: sent.iter().map(|(id, _)| id.to_string()).collect(),
            },
            &payload,
        )
        .expect("save draft")
}

/// Parses the `load` reply by the envelope layout into the description and bytes by name.
fn load(draft: &RecoveryDraft) -> (serde_json::Value, Vec<(String, Vec<u8>)>) {
    let reply = draft.load().expect("load draft");
    let json_len = u32::from_le_bytes(reply[..4].try_into().unwrap()) as usize;
    let header: serde_json::Value = serde_json::from_slice(&reply[4..4 + json_len]).unwrap();
    let mut at = 4 + json_len;
    let mut blobs = Vec::new();
    for blob in header["blobs"].as_array().unwrap() {
        let len = blob["len"].as_u64().unwrap() as usize;
        blobs.push((
            blob["name"].as_str().unwrap().to_string(),
            reply[at..at + len].to_vec(),
        ));
        at += len;
    }
    assert_eq!(
        at,
        reply.len(),
        "the response tail matches the declared lengths"
    );
    (header["manifest"].clone(), blobs)
}

fn surface_files(root: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(root.join("designer-recovery/surfaces"))
        .expect("read surfaces")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn blob(name: &str, bytes: &[u8]) -> (String, Vec<u8>) {
    (name.to_string(), bytes.to_vec())
}

#[test]
fn an_unchanged_surface_is_not_sent_again() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());

    let missing = save(
        &draft,
        serde_json::json!({ "revision": 1 }),
        vec![
            surface("layers/0.png", "background", 4),
            surface("layers/1.png", "stroke-1", 2),
        ],
        &[("background", b"base"), ("stroke-1", b"s1")],
    );
    assert!(missing.is_empty());

    let missing = save(
        &draft,
        serde_json::json!({ "revision": 2 }),
        vec![
            surface("layers/0.png", "stroke-2", 3),
            surface("layers/1.png", "background", 4),
        ],
        &[("stroke-2", b"s22")],
    );
    assert!(missing.is_empty());

    assert_eq!(
        load(&draft),
        (
            serde_json::json!({ "revision": 2 }),
            vec![blob("layers/0.png", b"s22"), blob("layers/1.png", b"base")]
        )
    );
    assert_eq!(
        surface_files(root.path()),
        vec!["background.png", "stroke-2.png"],
        "a surface the description no longer references is removed"
    );
}

#[test]
fn a_surface_missing_from_the_folder_is_requested_and_the_draft_survives() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save(
        &draft,
        serde_json::json!({ "revision": 1 }),
        vec![surface("layers/0.png", "background", 4)],
        &[("background", b"base")],
    );

    let missing = save(
        &draft,
        serde_json::json!({ "revision": 2 }),
        vec![
            surface("layers/0.png", "background", 4),
            surface("layers/1.png", "elsewhere", 5),
            surface("masks/1.png", "elsewhere", 5),
        ],
        &[],
    );

    assert_eq!(missing, vec!["elsewhere".to_string()]);
    assert_eq!(
        load(&draft),
        (
            serde_json::json!({ "revision": 1 }),
            vec![blob("layers/0.png", b"base")]
        )
    );
}

/// Crash mid-write: the new surfaces are on disk but the description is still the old one.
#[test]
fn a_write_interrupted_before_publishing_leaves_the_previous_draft() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save(
        &draft,
        serde_json::json!({ "revision": 1 }),
        vec![surface("layers/0.png", "background", 4)],
        &[("background", b"base")],
    );
    let surfaces = root.path().join("designer-recovery/surfaces");
    std::fs::write(surfaces.join("abandoned.png"), b"half").unwrap();
    std::fs::write(surfaces.join(".abandoned.png.rinva_tmp1_d0"), b"ha").unwrap();

    assert_eq!(
        load(&draft),
        (
            serde_json::json!({ "revision": 1 }),
            vec![blob("layers/0.png", b"base")]
        )
    );

    save(
        &draft,
        serde_json::json!({ "revision": 2 }),
        vec![surface("layers/0.png", "background", 4)],
        &[],
    );
    assert_eq!(surface_files(root.path()), vec!["background.png"]);
}

#[test]
fn a_payload_that_disagrees_with_its_surfaces_is_refused_before_writing() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save(
        &draft,
        serde_json::json!({ "revision": 1 }),
        vec![surface("layers/0.png", "background", 4)],
        &[("background", b"base")],
    );

    for (sent, payload) in [
        (vec!["fresh"], &b"short"[..]),
        (vec!["fresh"], &b"too long by far"[..]),
        (vec!["unused"], &b"fresh!"[..]),
        (vec!["fresh", "fresh"], &b"fresh!fresh!"[..]),
    ] {
        let result = draft.save(
            SaveDraftArgs {
                manifest: serde_json::json!({ "revision": 2 }),
                surfaces: vec![surface("layers/0.png", "fresh", 6)],
                sent: sent.iter().map(|id| id.to_string()).collect(),
            },
            payload,
        );
        assert!(result.is_err(), "{sent:?} / {} bytes", payload.len());
    }

    assert_eq!(
        load(&draft).0,
        serde_json::json!({ "revision": 1 }),
        "the previous draft is intact"
    );
    assert_eq!(surface_files(root.path()), vec!["background.png"]);
}

#[test]
fn unsafe_surface_ids_are_rejected() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    for id in ["../escape", "a/b", "", "name.png", &"x".repeat(65)] {
        let result = draft.save(
            SaveDraftArgs {
                manifest: serde_json::json!({}),
                surfaces: vec![surface("layers/0.png", id, 1)],
                sent: vec![id.to_string()],
            },
            b"x",
        );
        assert!(result.is_err(), "the identifier must be rejected: {id}");
    }
}

#[test]
fn a_truncated_surface_file_fails_the_load() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save(
        &draft,
        serde_json::json!({}),
        vec![surface("layers/0.png", "background", 4)],
        &[("background", b"base")],
    );
    std::fs::write(
        root.path()
            .join("designer-recovery/surfaces/background.png"),
        b"ba",
    )
    .unwrap();

    assert!(draft.load().is_err());
}

/// Older draft format: a single project container.
fn write_legacy_container(root: &Path) {
    let file = std::fs::File::create(root.join("designer-recovery.rinva")).expect("create zip");
    let mut zip = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("project.json", options).unwrap();
    zip.write_all(br#"{"legacy":true}"#).unwrap();
    zip.start_file("layers/0.png", options).unwrap();
    zip.write_all(b"old").unwrap();
    zip.finish().unwrap();
}

#[test]
fn a_legacy_container_opens_until_the_first_new_write_replaces_it() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    write_legacy_container(root.path());

    assert!(draft.saved_at().expect("saved at").is_some());
    assert_eq!(
        load(&draft),
        (
            serde_json::json!({ "legacy": true }),
            vec![blob("layers/0.png", b"old")]
        )
    );

    save(
        &draft,
        serde_json::json!({ "revision": 1 }),
        vec![surface("layers/0.png", "background", 4)],
        &[("background", b"base")],
    );

    assert!(!root.path().join("designer-recovery.rinva").exists());
    assert_eq!(load(&draft).0, serde_json::json!({ "revision": 1 }));
}

#[test]
fn clearing_removes_the_draft_and_the_legacy_container() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save(
        &draft,
        serde_json::json!({}),
        vec![surface("layers/0.png", "background", 4)],
        &[("background", b"base")],
    );
    write_legacy_container(root.path());

    draft.clear().expect("clear draft");

    assert_eq!(draft.saved_at().expect("saved at"), None);
    assert!(draft.load().is_err());
    assert!(!root.path().join("designer-recovery").exists());
    draft
        .clear()
        .expect("clearing an absent draft is not an error");
}

fn date_draft(root: &Path, written: std::time::SystemTime) {
    std::fs::File::options()
        .write(true)
        .open(root.join("designer-recovery/draft.json"))
        .and_then(|file| file.set_modified(written))
        .expect("date the draft");
}

#[test]
fn a_draft_dated_before_1970_is_still_offered() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save_marked(&draft, root.path(), 1, 0);
    date_draft(
        root.path(),
        std::time::UNIX_EPOCH - std::time::Duration::from_secs(5),
    );

    assert_eq!(draft.offered_at().expect("offer"), Some(-5000));
}

/// Saves a one-surface draft marked by `revision`, written `age` seconds ago.
fn save_marked(draft: &RecoveryDraft, root: &Path, revision: u32, age: u64) {
    save(
        draft,
        serde_json::json!({ "revision": revision }),
        vec![surface("layers/0.png", &format!("surface-{revision}"), 4)],
        &[(&format!("surface-{revision}"), b"base")],
    );
    date_draft(
        root,
        std::time::SystemTime::now() - std::time::Duration::from_secs(age),
    );
}

#[test]
fn a_draft_set_aside_waits_while_autosave_goes_on_and_is_offered_once_no_draft_is_left() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save_marked(&draft, root.path(), 1, 60);

    assert!(draft.set_aside().expect("set aside"));
    assert_eq!(draft.saved_at().expect("saved at"), None);
    save_marked(&draft, root.path(), 2, 0);

    assert!(draft.offered_at().expect("offer").is_some());
    assert_eq!(load(&draft).0, serde_json::json!({ "revision": 2 }));

    draft.clear().expect("clear the current draft");
    assert!(draft.offered_at().expect("offer").is_some());
    assert_eq!(load(&draft).0, serde_json::json!({ "revision": 1 }));
    assert_eq!(
        load(&draft).1,
        vec![blob("layers/0.png", b"base")],
        "the aside draft keeps its surfaces"
    );
}

#[test]
fn with_both_aside_slots_taken_setting_aside_fails_and_keeps_every_draft() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save_marked(&draft, root.path(), 1, 120);
    draft.set_aside().expect("set aside the first");
    save_marked(&draft, root.path(), 2, 60);
    draft.set_aside().expect("set aside the second");
    save_marked(&draft, root.path(), 3, 0);

    assert!(draft.set_aside().is_err(), "a third draft has no free slot");

    assert_eq!(load(&draft).0, serde_json::json!({ "revision": 3 }));
    for revision in [1, 2] {
        draft.clear().expect("decide about the offered draft");
        draft.offered_at().expect("offer the oldest aside draft");
        assert_eq!(
            load(&draft).0,
            serde_json::json!({ "revision": revision }),
            "the older aside draft is offered first"
        );
    }
}

#[test]
fn a_draft_that_did_not_open_is_offered_after_a_newer_one() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save_marked(&draft, root.path(), 1, 120);
    assert!(draft.set_aside_unopened().expect("set aside the damaged"));
    save_marked(&draft, root.path(), 2, 60);
    draft.set_aside().expect("set aside the newer");

    for revision in [2, 1] {
        assert!(draft.offered_at().expect("offer").is_some());
        assert_eq!(load(&draft).0, serde_json::json!({ "revision": revision }));
        draft.clear().expect("decide about the offered draft");
    }
}

#[test]
fn a_superseded_container_does_not_hide_the_draft_set_aside() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save_marked(&draft, root.path(), 1, 0);
    write_legacy_container(root.path());

    assert!(draft.set_aside().expect("set aside"));

    assert!(draft.offered_at().expect("offer").is_some());
    assert_eq!(load(&draft).0, serde_json::json!({ "revision": 1 }));
}

#[test]
fn a_superseded_container_that_stays_keeps_the_draft_in_place() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    save_marked(&draft, root.path(), 1, 0);
    std::fs::create_dir(root.path().join("designer-recovery.rinva")).expect("block the removal");

    assert!(draft.set_aside().is_err());

    assert_eq!(load(&draft).0, serde_json::json!({ "revision": 1 }));
}

#[test]
fn setting_aside_without_a_draft_moves_nothing() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());

    assert!(!draft.set_aside().expect("set aside"));
    assert_eq!(draft.offered_at().expect("offer"), None);
}

#[test]
fn a_legacy_container_is_set_aside_and_offered_back() {
    let root = tempfile::tempdir().expect("create tempdir");
    let draft = RecoveryDraft::in_data_dir(root.path());
    write_legacy_container(root.path());

    assert!(draft.set_aside().expect("set aside"));
    assert!(!root.path().join("designer-recovery.rinva").exists());

    assert!(draft.offered_at().expect("offer").is_some());
    assert_eq!(load(&draft).0, serde_json::json!({ "legacy": true }));
}
