//! Ratings and color labels.
//!
//! Stored in XMP so a mark survives a file move and is visible to Bridge, Lightroom and digiKam:
//! `xmp:Rating` (0…5) and `xmp:Label` (English color name). [`crate::xmp`] handles the packet.
//!
//! Windows Explorer reads its Rating column (`System.Rating`) from EXIF tag 18249, not XMP, and
//! only for JPEG and TIFF. PNG has no Explorer rating, so the EXIF mirror is written for JPEG only.

use crate::error::CommandResult;
use crate::file_edit::FileEdit;
use crate::utils::ext_of;
use crate::xmp::{self, Property, Value};
use std::path::Path;

/// Highest rating. Zero means unrated.
pub const MAX_RATING: u8 = 5;

/// Label colors from the Adobe vocabulary, the `xmp:Label` values Bridge, Lightroom and digiKam
/// expect.
pub const LABELS: [&str; 5] = ["Red", "Yellow", "Green", "Blue", "Purple"];

const XMP_NAMESPACE: &str = "http://ns.adobe.com/xap/1.0/";

const RATING: Property = Property {
    qname: "xmp:Rating",
    namespace: XMP_NAMESPACE,
};
const LABEL: Property = Property {
    qname: "xmp:Label",
    namespace: XMP_NAMESPACE,
};

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marks {
    /// 0…[`MAX_RATING`]; zero means unrated.
    pub rating: u8,
    /// `None` means no label.
    pub label: Option<String>,
}

/// Change of one mark. The other stays as the file stores it: a rating it shows rounded or not at
/// all must not be rewritten along with a label.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarkEdit {
    /// Zero removes the rating.
    Rating(u8),
    /// `None` removes the label, as does a value outside [`LABELS`].
    Label(Option<String>),
}

impl MarkEdit {
    /// `None` removes the property from the packet.
    fn property(&self) -> (Property, Option<Value>) {
        match self {
            Self::Rating(rating) => {
                let rating = (*rating).min(MAX_RATING);
                (
                    RATING,
                    (rating > 0).then(|| Value::Simple(rating.to_string())),
                )
            }
            Self::Label(label) => (
                LABEL,
                label
                    .as_deref()
                    .filter(|value| LABELS.contains(value))
                    .map(|value| Value::Simple(value.to_string())),
            ),
        }
    }
}

/// Rating and label of a file. Missing data is not an error: most files have none, and every
/// gallery tile asks.
pub fn read(path: &str) -> Marks {
    xmp::read_packet(path)
        .map(|packet| from_properties(&xmp::parse(&packet)))
        .unwrap_or_default()
}

fn from_properties(properties: &xmp::Properties) -> Marks {
    Marks {
        rating: properties.text(RATING).map(parse_rating).unwrap_or(0),
        label: properties.text(LABEL).and_then(parse_label),
    }
}

/// Sets both marks. Empty marks remove the entry.
pub fn write(path: &str, marks: &Marks) -> CommandResult<()> {
    write_edits(
        path,
        &[
            MarkEdit::Rating(marks.rating),
            MarkEdit::Label(marks.label.clone()),
        ],
    )
}

pub fn update(path: &str, change: &MarkEdit) -> CommandResult<()> {
    write_edits(path, std::slice::from_ref(change))
}

/// A JPEG whose Explorer rating differs from an edited rating gets it in the same publish.
fn write_edits(path: &str, changes: &[MarkEdit]) -> CommandResult<()> {
    let edit = FileEdit::begin(path);
    let edits: Vec<_> = changes.iter().map(MarkEdit::property).collect();
    let rating = changes.iter().find_map(|change| match change {
        MarkEdit::Rating(rating) => Some((*rating).min(MAX_RATING)),
        MarkEdit::Label(_) => None,
    });
    if matches!(ext_of(path).as_str(), "jpg" | "jpeg")
        && let Some(rating) = rating
        && let Some(mut metadata) = exif_needing_mirror(path, rating)
    {
        match crate::commands::exif::write_metadata_with_xmp(&mut metadata, &edit, |_| {
            edits.clone()
        }) {
            Ok(()) => return Ok(()),
            // Nothing was published, so the marks still go to XMP, only Explorer's column lags.
            Err(error) => tracing::warn!("rating not mirrored into EXIF {path}: {error}"),
        }
    }
    xmp::update(&edit, &edits)
}

/// 0x4746 holds the star rating, 0x4749 the Microsoft percent rating that Explorer reads.
const EXPLORER_RATING_TAGS: [u16; 2] = [0x4746, 0x4749];

/// The file's EXIF with the Explorer rating tags set to `rating`, or `None` if they already hold
/// it (absent tags hold zero) or EXIF is unreadable.
fn exif_needing_mirror(path: &str, rating: u8) -> Option<little_exif::metadata::Metadata> {
    use little_exif::exif_tag::ExifTag;
    use little_exif::ifd::ExifTagGroup;

    // Microsoft's percent scale: five stars is 99, not 100.
    const PERCENT_BY_RATING: [u16; 6] = [0, 1, 25, 50, 75, 99];

    let Ok(mut metadata) = crate::commands::exif::open_for_write(Path::new(path)) else {
        // Writing from scratch would erase tags that failed to parse.
        tracing::warn!("rating not mirrored into EXIF {path}: metadata is unreadable");
        return None;
    };
    let wanted = [
        u16::from(rating),
        PERCENT_BY_RATING[usize::from(rating.min(MAX_RATING))],
    ];
    let stored = EXPLORER_RATING_TAGS.map(|tag| {
        metadata
            .get_tag_by_hex(tag, None)
            .next()
            .and_then(|stored| match stored {
                ExifTag::UnknownINT16U(values, _, _) => values.first().copied(),
                _ => None,
            })
            .unwrap_or(0)
    });
    if stored == wanted {
        return None;
    }
    for (tag, value) in EXPLORER_RATING_TAGS.into_iter().zip(wanted) {
        metadata.set_tag(ExifTag::UnknownINT16U(
            vec![value],
            tag,
            ExifTagGroup::GENERIC,
        ));
    }
    Some(metadata)
}

/// Some catalogers write fractional ratings (`4.5`); they round to the nearest star.
fn parse_rating(value: &str) -> u8 {
    value
        .trim()
        .parse::<f32>()
        .ok()
        .filter(|number| number.is_finite())
        .map(|number| number.round().clamp(0.0, f32::from(MAX_RATING)) as u8)
        .unwrap_or(0)
}

fn parse_label(value: &str) -> Option<String> {
    LABELS
        .iter()
        .find(|known| known.eq_ignore_ascii_case(value.trim()))
        .map(|known| (*known).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xmp::sidecar_path;
    use image::{DynamicImage, ImageBuffer, Rgba};
    use std::path::PathBuf;

    fn marks(rating: u8, label: Option<&str>) -> Marks {
        Marks {
            rating,
            label: label.map(str::to_string),
        }
    }

    fn property_edits(marks: &Marks) -> [(Property, Option<Value>); 2] {
        [
            MarkEdit::Rating(marks.rating).property(),
            MarkEdit::Label(marks.label.clone()).property(),
        ]
    }

    fn sample(dir: &Path, name: &str) -> String {
        let path = dir.join(name);
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(8, 8, Rgba([10u8, 20, 30, 255])))
            .save(&path)
            .expect("write sample");
        path.to_string_lossy().to_string()
    }

    #[test]
    fn jpeg_keeps_marks_in_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &marks(4, Some("Green"))).expect("write marks");
        assert_eq!(read(&path), marks(4, Some("Green")));

        let decoded = image::open(&path).expect("decode after write");
        assert_eq!(decoded.to_rgba8().get_pixel(0, 0).0[3], 255);
    }

    #[test]
    fn png_keeps_marks_in_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "shot.png");

        write(&path, &marks(2, Some("Blue"))).expect("write marks");
        assert_eq!(read(&path), marks(2, Some("Blue")));

        let decoded = image::open(&path).expect("decode after write");
        assert_eq!(decoded.to_rgba8().get_pixel(0, 0).0, [10, 20, 30, 255]);
    }

    #[test]
    fn clearing_marks_removes_the_packet() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &marks(5, Some("Red"))).expect("write marks");
        write(&path, &Marks::default()).expect("clear marks");

        assert_eq!(read(&path), Marks::default());
    }

    #[test]
    fn other_formats_get_a_sidecar_and_keep_the_original() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("capture.nef");
        std::fs::write(&path, b"raw bytes as they are").expect("write raw");
        let path = path.to_string_lossy().to_string();

        write(&path, &marks(3, Some("Yellow"))).expect("write marks");

        assert_eq!(read(&path), marks(3, Some("Yellow")));
        assert_eq!(
            std::fs::read(&path).expect("read raw"),
            b"raw bytes as they are",
            "the original must stay byte for byte identical"
        );
        assert!(sidecar_path(&path).exists());

        write(&path, &Marks::default()).expect("clear marks");
        assert!(
            !sidecar_path(&path).exists(),
            "empty marks must not leave a sidecar"
        );
    }

    /// Lightroom and Bridge name the sidecar `<stem>.xmp`, without the image extension.
    fn foreign_sidecar(dir: &Path, stem: &str, rating: u8) -> PathBuf {
        let path = dir.join(format!("{stem}.xmp"));
        let packet = format!(
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF \
xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmp:Rating=\"{rating}\" \
dc:creator=\"Автор\"/></rdf:RDF></x:xmpmeta>"
        );
        std::fs::write(&path, packet).expect("write foreign sidecar");
        path
    }

    #[test]
    fn a_foreign_sidecar_is_read_when_the_stem_is_unambiguous() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let raw = dir.path().join("capture.nef");
        std::fs::write(&raw, b"raw bytes").expect("write raw");
        foreign_sidecar(dir.path(), "capture", 4);
        let jpeg = sample(dir.path(), "photo.jpg");
        foreign_sidecar(dir.path(), "photo", 2);

        assert_eq!(read(&raw.to_string_lossy()), marks(4, None));
        assert_eq!(read(&jpeg), marks(2, None));
    }

    /// `IMG.jpg` and `IMG.nef` share one `IMG.xmp`, so its rating belongs to neither.
    #[test]
    fn a_foreign_sidecar_shared_by_two_images_is_ignored() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let raw = dir.path().join("IMG_0001.cr2");
        std::fs::write(&raw, b"raw bytes").expect("write raw");
        let jpeg = sample(dir.path(), "IMG_0001.jpg");
        foreign_sidecar(dir.path(), "IMG_0001", 5);

        assert_eq!(read(&raw.to_string_lossy()), Marks::default());
        assert_eq!(read(&jpeg), Marks::default());
    }

    #[test]
    fn a_folder_named_like_an_image_does_not_share_a_foreign_sidecar() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let raw = dir.path().join("IMG_0001.nef");
        std::fs::write(&raw, b"raw bytes").expect("write raw");
        std::fs::create_dir(dir.path().join("IMG_0001.png")).expect("create folder");
        foreign_sidecar(dir.path(), "IMG_0001", 4);
        let paths = vec![raw.to_string_lossy().to_string()];

        let batch = crate::commands::batch::read_ordered_blocking(
            &paths,
            &std::sync::atomic::AtomicBool::new(false),
            read,
        );

        assert_eq!(read(&paths[0]), marks(4, None));
        assert_eq!(batch, vec![marks(4, None)]);
    }

    /// Inputs: an own sidecar, an unambiguous foreign one, and a foreign one on a RAW+JPEG pair.
    #[test]
    fn a_batch_read_resolves_sidecars_as_single_reads_do() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let own = sample(dir.path(), "own.jpg");
        write(&own, &marks(1, Some("Red"))).expect("write own marks");
        let unique = dir.path().join("capture.nef");
        std::fs::write(&unique, b"raw bytes").expect("write raw");
        foreign_sidecar(dir.path(), "capture", 4);
        let shared_raw = dir.path().join("IMG_0001.cr2");
        std::fs::write(&shared_raw, b"raw bytes").expect("write raw");
        let shared_jpeg = sample(dir.path(), "IMG_0001.jpg");
        foreign_sidecar(dir.path(), "IMG_0001", 5);
        let paths = vec![
            own,
            unique.to_string_lossy().to_string(),
            shared_raw.to_string_lossy().to_string(),
            shared_jpeg,
        ];

        let batch = crate::commands::batch::read_ordered_blocking(
            &paths,
            &std::sync::atomic::AtomicBool::new(false),
            read,
        );

        let single: Vec<Marks> = paths.iter().map(|path| read(path)).collect();
        assert_eq!(batch, single);
        assert_eq!(
            batch,
            vec![
                marks(1, Some("Red")),
                marks(4, None),
                Marks::default(),
                Marks::default()
            ]
        );
    }

    #[test]
    fn a_watched_folder_keeps_its_stem_counts_until_the_watcher_reports_a_change() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let raw = dir.path().join("capture.nef");
        std::fs::write(&raw, b"raw bytes").expect("write raw");
        foreign_sidecar(dir.path(), "capture", 4);
        let paths = vec![raw.to_string_lossy().to_string()];
        let batch = || {
            crate::commands::batch::read_ordered_blocking(
                &paths,
                &std::sync::atomic::AtomicBool::new(false),
                read,
            )
        };
        crate::xmp::watch_stem_counts(vec![dir.path().to_path_buf()], false);

        assert_eq!(batch(), vec![marks(4, None)]);
        sample(dir.path(), "capture.jpg");
        assert_eq!(
            batch(),
            vec![marks(4, None)],
            "the score is taken from the previous batch"
        );
        crate::xmp::forget_stem_counts(dir.path());
        let after_event = batch();
        crate::xmp::unwatch_stem_counts();

        assert_eq!(after_event, vec![Marks::default()]);
        assert_eq!(read(&paths[0]), Marks::default());
    }

    #[test]
    fn writing_over_a_foreign_sidecar_keeps_it_intact() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let raw = dir.path().join("capture.nef");
        std::fs::write(&raw, b"raw bytes").expect("write raw");
        let raw = raw.to_string_lossy().to_string();
        let foreign = foreign_sidecar(dir.path(), "capture", 3);
        let foreign_before = std::fs::read(&foreign).expect("read foreign");

        write(&raw, &marks(5, Some("Red"))).expect("write marks");

        assert_eq!(read(&raw), marks(5, Some("Red")));
        let own = std::fs::read_to_string(sidecar_path(&raw)).expect("own sidecar");
        assert!(own.contains("dc:creator=\"Автор\""));
        assert_eq!(
            std::fs::read(&foreign).expect("read foreign"),
            foreign_before
        );

        write(&raw, &Marks::default()).expect("clear marks");
        assert_eq!(read(&raw), Marks::default());
    }

    #[test]
    fn clearing_marks_shadows_a_foreign_sidecar() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let jpeg = sample(dir.path(), "photo.jpg");
        let foreign = foreign_sidecar(dir.path(), "photo", 4);
        let foreign_before = std::fs::read(&foreign).expect("read foreign");

        write(&jpeg, &Marks::default()).expect("clear marks");

        assert_eq!(read(&jpeg), Marks::default());
        assert_eq!(
            std::fs::read(&foreign).expect("read foreign"),
            foreign_before
        );
    }

    #[test]
    fn sidecar_keeps_the_original_extension() {
        assert_eq!(
            sidecar_path("C:/photos/snapshot.nef"),
            PathBuf::from("C:/photos/snapshot.nef.xmp")
        );
    }

    #[test]
    fn patching_keeps_the_rest_of_a_foreign_packet() {
        let existing = "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmp:Rating=\"1\" \
dc:creator=\"Автор\"><xmp:Label>Red</xmp:Label></rdf:Description>\
</rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>";

        let (patched, other_content) =
            xmp::patch(existing, &property_edits(&marks(5, Some("Blue")))).expect("patch");
        assert!(other_content, "a foreign author is content, not skeleton");

        assert!(patched.contains("dc:creator=\"Автор\""));
        assert!(patched.contains("xmp:Rating=\"5\""));
        assert!(patched.contains("xmp:Label=\"Blue\""));
        assert!(!patched.contains("xmp:Rating=\"1\""));
        assert!(!patched.contains("<xmp:Label>"));
        assert_eq!(
            from_properties(&xmp::parse(&patched)),
            marks(5, Some("Blue"))
        );
    }

    #[test]
    fn rating_is_read_from_an_element_too() {
        let packet = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF \
xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\">\
<xmp:Rating>3</xmp:Rating></rdf:Description></rdf:RDF></x:xmpmeta>";

        assert_eq!(from_properties(&xmp::parse(packet)), marks(3, None));
    }

    #[test]
    fn unknown_values_are_dropped() {
        assert_eq!(
            property_edits(&marks(9, Some("Chartreuse"))),
            [
                (RATING, Some(Value::Simple("5".to_string()))),
                (LABEL, None)
            ]
        );
    }

    /// A rating Explorer stored, which XMP does not hold, and a half star from a catalog.
    #[test]
    fn a_label_leaves_the_stored_rating_as_it_is() {
        use little_exif::exif_tag::ExifTag;
        use little_exif::ifd::ExifTagGroup;

        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let mut exif = little_exif::metadata::Metadata::new();
        for (tag, value) in EXPLORER_RATING_TAGS.into_iter().zip([4, 75]) {
            exif.set_tag(ExifTag::UnknownINT16U(
                vec![value],
                tag,
                ExifTagGroup::GENERIC,
            ));
        }
        exif.write_to_file(Path::new(&path)).expect("write exif");
        let label = MarkEdit::Label(Some("Red".to_string()));

        update(&path, &label).expect("write label");

        assert_eq!(read(&path).label.as_deref(), Some("Red"));
        assert!(
            exif_needing_mirror(&path, 4).is_none(),
            "Explorer's rating must stay"
        );

        xmp::update(
            &FileEdit::begin(&path),
            &[(RATING, Some(Value::Simple("4.5".to_string())))],
        )
        .expect("write a fractional rating");
        update(&path, &label).expect("write label");

        let packet = xmp::parse(&xmp::read_packet(&path).expect("packet"));
        assert_eq!(packet.text(RATING), Some("4.5"));
    }

    #[test]
    fn a_rating_leaves_the_label_as_it_is() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        write(&path, &marks(2, Some("Red"))).expect("write marks");

        update(&path, &MarkEdit::Rating(4)).expect("write rating");

        assert_eq!(read(&path), marks(4, Some("Red")));
        assert!(exif_needing_mirror(&path, 4).is_none());
    }

    #[test]
    fn mark_edits_arrive_as_one_named_field() {
        for (json, edit) in [
            (r#"{"rating":3}"#, MarkEdit::Rating(3)),
            (
                r#"{"label":"Red"}"#,
                MarkEdit::Label(Some("Red".to_string())),
            ),
            (r#"{"label":null}"#, MarkEdit::Label(None)),
        ] {
            assert_eq!(
                serde_json::from_str::<MarkEdit>(json).expect("deserialize"),
                edit
            );
        }
    }

    #[test]
    fn the_rating_is_mirrored_into_the_tags_explorer_reads() {
        use little_exif::exif_tag::ExifTag;

        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &marks(4, None)).expect("write marks");

        let stored = little_exif::metadata::Metadata::new_from_path(Path::new(&path))
            .expect("metadata must appear");
        let value_of = |wanted: u16| {
            stored
                .get_tag_by_hex(wanted, None)
                .next()
                .and_then(|tag| match tag {
                    ExifTag::UnknownINT16U(values, _, _) => values.first().copied(),
                    _ => None,
                })
        };

        // 0x4746 is the star rating, 0x4749 the Microsoft percent rating.
        assert_eq!(value_of(0x4746), Some(4));
        assert_eq!(value_of(0x4749), Some(75));
    }

    #[test]
    fn clearing_the_rating_clears_the_mirrored_tags() {
        use little_exif::exif_tag::ExifTag;

        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        write(&path, &marks(5, None)).expect("write marks");

        write(&path, &Marks::default()).expect("clear marks");

        let stored = little_exif::metadata::Metadata::new_from_path(Path::new(&path))
            .expect("metadata is present");
        let value_of = |wanted: u16| {
            stored
                .get_tag_by_hex(wanted, None)
                .next()
                .and_then(|tag| match tag {
                    ExifTag::UnknownINT16U(values, _, _) => values.first().copied(),
                    _ => None,
                })
        };

        assert_eq!(value_of(0x4746), Some(0));
        assert_eq!(value_of(0x4749), Some(0));
    }

    #[test]
    fn a_label_alone_leaves_the_exif_of_a_jpeg_untouched() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &marks(0, Some("Red"))).expect("write label");

        assert_eq!(read(&path), marks(0, Some("Red")));
        assert!(
            little_exif::metadata::Metadata::new_from_path(Path::new(&path)).is_err(),
            "an unchanged rating must not create EXIF"
        );
    }

    #[test]
    fn a_fractional_rating_rounds_to_a_star() {
        assert_eq!(parse_rating("4.5"), 5);
        assert_eq!(parse_rating("2.4"), 2);
        assert_eq!(parse_rating("not a number"), 0);
    }
}
