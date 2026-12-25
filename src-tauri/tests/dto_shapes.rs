//! Snapshot of the shape of structs sent to the frontend. Sample values are meaningless:
//! `src/lib/types/dto-shapes.test.ts` checks the key set and each leaf's type against the
//! snapshot, which catches field name drift such as `is_raw` versus `isRaw`.

use rinva_lib::app_dirs::StorageInfo;
use rinva_lib::commands::batch::{BatchEditOutcome, FileFailure};
use rinva_lib::commands::duplicates::{
    DeleteDuplicatesOutcome, DuplicateGroup, DuplicateImage, DuplicateScan, ScanProgress,
    ScanRequest, SidecarRevisions,
};
use rinva_lib::commands::file_ops::{
    ConvertSource, Converted, Copied, FileDates, FramePreview, Moved, Renamed,
};
use rinva_lib::commands::print::PaperSize;
use rinva_lib::commands::trash_restore::{DeletedImageInfo, Restored, TrashOutcome};
use rinva_lib::date_taken::{DateChange, DatePreview};
use rinva_lib::error::{CommandError, ErrorCode};
use rinva_lib::file_edit::FileRevision;
use rinva_lib::frames::{FrameInfo, FrameKind};
use rinva_lib::metadata::{ListEdit, Metadata as ImageMetadata, MetadataPatch};
use rinva_lib::models::settings::DuplicateHashMethod;
use rinva_lib::models::{ImageData, ImageEntry};
use serde_json::json;

#[test]
fn dto_shapes_snapshot() {
    let image_entry = ImageEntry {
        path: "C:\\photos\\a.jpg".into(),
        name: "a.jpg".into(),
        extension: "jpg".into(),
        size: 1,
        modified: 2,
        created: 5,
        is_raw: false,
        is_archive: false,
    };

    let image_data = ImageData {
        data: "asset:C:\\photos\\a.jpg".into(),
        width: 3,
        height: 4,
        format: "jpeg".into(),
        vector: false,
        revision: Some(FileRevision::try_from("1.2.3.4".to_string()).expect("revision")),
        downscaled: false,
    };

    let deleted = DeletedImageInfo {
        original_path: "C:\\photos\\a.jpg".into(),
        name: "a.jpg".into(),
        thumbnail: "blob:thumb".into(),
        started_at: 4,
        deleted_at: 5,
        size: 6,
        revision: Some(FileRevision::try_from("1.2.3.4".to_string()).expect("revision")),
    };

    let duplicate_group = DuplicateGroup {
        id: 7,
        images: vec![DuplicateImage {
            path: "C:\\photos\\a.jpg".into(),
            name: "a.jpg".into(),
            size: 8,
            modified: 17,
            width: 9,
            height: 10,
            is_best: true,
            rank: 0,
            revision: FileRevision::try_from("1.2.3.4".to_string()).expect("revision"),
            epoch: "18".into(),
            sidecars: SidecarRevisions {
                full_name: Some(
                    FileRevision::try_from("1.5.6.7".to_string()).expect("full-name revision"),
                ),
                base_name: Some(
                    FileRevision::try_from("1.8.9.a".to_string()).expect("base-name revision"),
                ),
            },
        }],
        match_type: "exact".into(),
        similarity: 100,
    };

    let duplicate_scan = DuplicateScan {
        groups: vec![duplicate_group],
        unread_folders: 2,
    };

    let scan_request = ScanRequest {
        directory: "C:\\photos".into(),
        include_subfolders: true,
        hash_method: DuplicateHashMethod::Exact,
        similarity_threshold: 90,
        min_file_size: 11,
    };

    let scan_progress = ScanProgress {
        phase: "hashing".into(),
        current: 12,
        total: 13,
    };

    let file_dates = FileDates {
        created: Some(14),
        modified: Some(15),
    };

    let frame_info = FrameInfo {
        frame_count: 16,
        kind: FrameKind::Animation,
    };

    let converted = Converted {
        kept_every_frame: true,
    };

    let convert_source = ConvertSource {
        frames: frame_info.clone(),
        has_alpha: true,
    };

    let frame_preview = FramePreview {
        data_url: "data:image/png;base64,".into(),
        transparent: false,
    };

    let image_metadata = ImageMetadata {
        title: "Sunset".into(),
        description: "A quiet evening".into(),
        creators: vec!["Ivanova".into()],
        keywords: vec!["sea".into()],
        copyright: "(c) 2026".into(),
        headline: "Headline".into(),
        instructions: "Do not crop".into(),
        city: "Sochi".into(),
        state: "Krasnodar".into(),
        country: "Russia".into(),
        credit: "Archive".into(),
        source: "Archive".into(),
    };

    let metadata_patch = MetadataPatch {
        title: Some("Sunset".into()),
        keywords: Some(ListEdit {
            add: vec!["sea".into()],
            remove: vec!["sky".into()],
        }),
        ..MetadataPatch::default()
    };

    let file_failure = FileFailure {
        path: "C:\\photos\\a.jpg".into(),
        error: CommandError::new(ErrorCode::DateTakenMissing, "no date").with("name", "a.jpg"),
    };

    let batch_edit_outcome = BatchEditOutcome {
        written: vec!["C:\\photos\\b.jpg".into()],
        failures: vec![file_failure.clone()],
        cancelled: true,
    };

    let trash_outcome = TrashOutcome {
        item: deleted.clone(),
        sidecar_failures: vec![file_failure.clone()],
    };

    let revision = || FileRevision::try_from("1.2.3.4".to_string()).ok();
    let renamed = Renamed {
        path: "C:\\photos\\b.jpg".into(),
        revision: revision(),
    };
    let moved = Moved {
        revision: revision(),
        sidecar_failures: vec![file_failure.clone()],
    };
    let copied = Copied {
        path: "C:\\photos\\b.jpg".into(),
        revision: revision(),
    };
    let restored = Restored {
        revision: revision(),
        sidecar_failures: vec![file_failure.clone()],
    };

    let delete_duplicates_outcome = DeleteDuplicatesOutcome {
        failed: vec!["C:\\photos\\b.jpg".into()],
        outdated: vec!["C:\\photos\\c.jpg".into()],
        withheld: vec!["C:\\photos\\d.jpg".into()],
        sidecar_failures: vec![file_failure.clone()],
    };

    let date_changes = [
        DateChange::Set {
            value: "2024:01:15 10:30:00".into(),
        },
        DateChange::Shift { seconds: -3600 },
        DateChange::FromModified,
    ];

    let date_preview = DatePreview {
        before: Some("2024:01:15 10:30:00".into()),
        after: Some("2024:01:15 09:30:00".into()),
    };

    let storage_info = StorageInfo {
        portable: true,
        root: "E:\\Rinva\\data".into(),
        marker: "portable.txt".into(),
    };

    let paper_size = PaperSize {
        width_mm: 215.9,
        height_mm: 279.4,
    };

    insta::assert_json_snapshot!(
        "dto_shapes",
        json!({
            "ImageEntry": image_entry,
            "ImageData": image_data,
            "DeletedImageInfo": deleted,
            "DuplicateScan": duplicate_scan,
            "ScanRequest": scan_request,
            "ScanProgress": scan_progress,
            "FileDates": file_dates,
            "FrameInfo": frame_info,
            "ConvertSource": convert_source,
            "Converted": converted,
            "FramePreview": frame_preview,
            "ImageMetadata": image_metadata,
            "MetadataPatch": metadata_patch,
            "FileFailure": file_failure,
            "BatchEditOutcome": batch_edit_outcome,
            "TrashOutcome": trash_outcome,
            "Restored": restored,
            "Renamed": renamed,
            "Moved": moved,
            "Copied": copied,
            "DeleteDuplicatesOutcome": delete_duplicates_outcome,
            "DateChangeSet": date_changes[0],
            "DateChangeShift": date_changes[1],
            "DateChangeFromModified": date_changes[2],
            "DatePreview": date_preview,
            "StorageInfo": storage_info,
            "PaperSize": paper_size,
        })
    );
}
