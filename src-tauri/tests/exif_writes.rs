//! EXIF writes over metadata the file already carries.

use rinva_lib::commands::exif::{read_sync, set_exif};
use rinva_lib::file_edit::FileEdit;
use rinva_lib::models::{ExifWriteData, FieldEdit, GpsCoords};
use rinva_lib::xmp::{self, Property};

/// Camera packet: a caption and ISO duplicated from EXIF as an array.
const CAMERA_PACKET: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:PixelXDimension="8">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Пристань</rdf:li></rdf:Alt></dc:title>
<exif:ISOSpeedRatings>
<rdf:Seq>
<rdf:li>100</rdf:li>
</rdf:Seq>
</exif:ISOSpeedRatings>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>"#;

/// Writing EXIF into a PNG strips the `exif:` fields from XMP. An array field nested in
/// `rdf:Seq` must go whole; leftover tags would make the packet unreadable and lose the caption.
#[tokio::test]
async fn exif_written_into_a_png_drops_an_array_field_from_its_xmp_whole() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    let path_text = path.to_string_lossy().to_string();
    xmp::write_packet(&FileEdit::begin(&path_text), Some(CAMERA_PACKET)).expect("write packet");

    set_exif(
        path_text.clone(),
        ExifWriteData {
            date_taken: FieldEdit::Set("2024:01:15 10:30:00".to_string()),
            gps: FieldEdit::Keep,
        },
    )
    .await
    .expect("write exif");

    insta::assert_snapshot!(xmp::read_packet(&path_text).expect("read packet"));
}

fn located_jpeg(dir: &std::path::Path) -> String {
    let path = dir.join("photo.jpg");
    image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    path.to_string_lossy().to_string()
}

async fn set_gps(path: &str, gps: FieldEdit<GpsCoords>) {
    set_exif(
        path.to_string(),
        ExifWriteData {
            date_taken: FieldEdit::Keep,
            gps,
        },
    )
    .await
    .expect("write exif");
}

fn coordinates(latitude: f64, altitude: Option<f64>) -> FieldEdit<GpsCoords> {
    FieldEdit::Set(GpsCoords {
        latitude,
        longitude: 20.0,
        altitude,
    })
}

#[tokio::test]
async fn removing_the_coordinates_clears_them_and_keeps_the_date() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = located_jpeg(dir.path());
    set_exif(
        path.clone(),
        ExifWriteData {
            date_taken: FieldEdit::Set("2024:01:15 10:30:00".to_string()),
            gps: coordinates(10.0, Some(120.0)),
        },
    )
    .await
    .expect("write exif");

    set_gps(&path, FieldEdit::Remove).await;

    let exif = read_sync(&path).expect("exif stays readable");
    assert!(
        exif.gps.is_none(),
        "coordinates must be gone: {:?}",
        exif.gps
    );
    assert_eq!(exif.date_taken.as_deref(), Some("2024:01:15 10:30:00"));
}

#[tokio::test]
async fn coordinates_without_an_altitude_drop_the_stored_one() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = located_jpeg(dir.path());
    set_gps(&path, coordinates(10.0, Some(120.0))).await;

    set_gps(&path, coordinates(11.0, None)).await;

    let gps = read_sync(&path)
        .and_then(|exif| exif.gps)
        .expect("coordinates");
    assert!((gps.latitude - 11.0).abs() < 1e-6);
    assert_eq!(gps.altitude, None);
}

/// Every property a catalog reads the date taken from, and a caption that must stay.
const DATED_PACKET: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmp:CreateDate="2024-01-15T10:30:00+03:00" xmp:ModifyDate="2024-02-01T08:00:00" photoshop:DateCreated="2024-01-15T10:30:00" exif:DateTimeOriginal="2024-01-15T10:30:00" exif:DateTimeDigitized="2024-01-15T10:30:00">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Пристань</rdf:li></rdf:Alt></dc:title>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>"#;

const XMP_DATES: [Property; 5] = [
    Property {
        qname: "xmp:CreateDate",
        namespace: "http://ns.adobe.com/xap/1.0/",
    },
    Property {
        qname: "xmp:ModifyDate",
        namespace: "http://ns.adobe.com/xap/1.0/",
    },
    Property {
        qname: "photoshop:DateCreated",
        namespace: "http://ns.adobe.com/photoshop/1.0/",
    },
    Property {
        qname: "exif:DateTimeOriginal",
        namespace: "http://ns.adobe.com/exif/1.0/",
    },
    Property {
        qname: "exif:DateTimeDigitized",
        namespace: "http://ns.adobe.com/exif/1.0/",
    },
];

const TITLE: Property = Property {
    qname: "dc:title",
    namespace: "http://purl.org/dc/elements/1.1/",
};

/// Reading falls back to `DateTime`, so removing only `DateTimeOriginal` would show another date.
#[tokio::test]
async fn removing_the_date_clears_every_place_it_is_read_from() {
    use little_exif::exif_tag::ExifTag;

    let dir = tempfile::tempdir().expect("tempdir");
    for name in ["photo.jpg", "photo.png"] {
        let path = dir.path().join(name);
        image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
            .save(&path)
            .expect("write sample");
        let mut exif = little_exif::metadata::Metadata::new();
        exif.set_tag(ExifTag::DateTimeOriginal("2024:01:15 10:30:00".to_string()));
        exif.set_tag(ExifTag::ModifyDate("2024:02:01 08:00:00".to_string()));
        exif.set_tag(ExifTag::OffsetTimeOriginal("+03:00".to_string()));
        exif.write_to_file(&path).expect("write exif");
        let path_text = path.to_string_lossy().to_string();
        xmp::write_packet(&FileEdit::begin(&path_text), Some(DATED_PACKET)).expect("write packet");
        assert!(rinva_lib::date_taken::read(&path_text).is_some(), "{name}");

        set_exif(
            path_text.clone(),
            ExifWriteData {
                date_taken: FieldEdit::Remove,
                gps: FieldEdit::Keep,
            },
        )
        .await
        .expect("remove date");

        assert_eq!(rinva_lib::date_taken::read(&path_text), None, "{name}");
        let exif = little_exif::metadata::Metadata::new_from_path(&path).expect("read exif");
        assert!(
            exif.get_tag_by_hex(0x9011, None).next().is_none(),
            "{name}: OffsetTimeOriginal must go with the date"
        );
        let packet = xmp::parse(&xmp::read_packet(&path_text).expect("read packet"));
        for property in XMP_DATES {
            assert_eq!(packet.text(property), None, "{name}: {}", property.qname);
        }
        assert_eq!(packet.text(TITLE), Some("Пристань"), "{name}");
    }
}

#[tokio::test]
async fn a_date_edit_keeps_the_rotation_of_a_png() {
    use image::ImageDecoder;
    use little_exif::exif_tag::ExifTag;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    image::RgbImage::from_pixel(8, 4, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    let mut exif = little_exif::metadata::Metadata::new();
    exif.set_tag(ExifTag::Orientation(vec![6]));
    exif.write_to_file(&path).expect("write exif");

    set_exif(
        path.to_string_lossy().to_string(),
        ExifWriteData {
            date_taken: FieldEdit::Set("2024:01:15 10:30:00".to_string()),
            gps: FieldEdit::Keep,
        },
    )
    .await
    .expect("write exif");

    let mut decoder = image::ImageReader::open(&path)
        .expect("open")
        .into_decoder()
        .expect("decoder");
    assert_eq!(
        decoder.orientation().expect("orientation"),
        image::metadata::Orientation::Rotate90
    );
}

/// Chunk CRCs that `little_exif` writes into a PNG match an independent CRC-32 in big-endian
/// order, and a chunk with a damaged CRC is refused on read.
#[test]
fn exif_written_into_a_png_carries_valid_chunk_crcs() {
    use little_exif::exif_tag::ExifTag;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    let mut exif = little_exif::metadata::Metadata::new();
    exif.set_tag(ExifTag::DateTimeOriginal("2024:01:15 10:30:00".to_string()));
    exif.write_to_file(&path).expect("write exif");

    let mut bytes = std::fs::read(&path).expect("read file");
    let mut kinds = Vec::new();
    let mut rest = bytes.get(8..).expect("signature");
    while let Some((length, after_length)) = rest.split_first_chunk::<4>() {
        let length = usize::try_from(u32::from_be_bytes(*length)).expect("length");
        let (checked, after_data) = after_length.split_at(4 + length);
        let (stored, after_chunk) = after_data.split_first_chunk::<4>().expect("crc");
        let kind = String::from_utf8_lossy(&checked[..4]).to_string();
        assert_eq!(*stored, crc32fast::hash(checked).to_be_bytes(), "{kind}");
        kinds.push(kind);
        rest = after_chunk;
    }
    assert!(kinds.iter().any(|kind| kind == "eXIf"), "{kinds:?}");

    let last = bytes.last_mut().expect("non-empty file");
    *last ^= 0xFF;
    std::fs::write(&path, &bytes).expect("damage the IEND CRC");
    assert!(little_exif::metadata::Metadata::new_from_path(&path).is_err());
}
