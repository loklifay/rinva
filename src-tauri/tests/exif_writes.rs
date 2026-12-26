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

#[tokio::test]
async fn exif_written_into_a_png_drops_only_the_exif_namespace_from_its_xmp() {
    const PACKET: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:camera="http://ns.adobe.com/exif/1.0/" xmlns:exif="http://example.com/other/" xmlns:q="http://example.com/quoted/" camera:PixelXDimension="8" exif:Kept="1" q:Quoted='a "b"'><camera:Flash>1</camera:Flash><exif:Note>kept</exif:Note></rdf:Description></rdf:RDF></x:xmpmeta>"#;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = plain_picture(dir.path(), "photo.png");
    let path_text = path.to_string_lossy().to_string();
    xmp::write_packet(&FileEdit::begin(&path_text), Some(PACKET)).expect("write packet");

    set_exif(path_text.clone(), dated("2024:01:15 10:30:00"))
        .await
        .expect("write exif");

    insta::assert_snapshot!(xmp::read_packet(&path_text).expect("read packet"), @r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:camera="http://ns.adobe.com/exif/1.0/" xmlns:exif="http://example.com/other/" xmlns:q="http://example.com/quoted/" exif:Kept="1" q:Quoted="a &quot;b&quot;"><exif:Note>kept</exif:Note></rdf:Description></rdf:RDF></x:xmpmeta>"#);
}

/// Bytes of `MakerNote` in [`camera_exif`]: a directory whose text is addressed from the start of
/// the block, as Canon and Panasonic do.
const MAKER_NOTE: std::ops::Range<usize> = 8..34;

/// "Ivanov" in Cyrillic, in Windows-1251.
const ARTIST: &[u8] = b"\xC8\xE2\xE0\xED\xEE\xE2";

fn entry(tag: u16, kind: u16, count: u32, field: u32) -> [u8; 12] {
    let mut entry = [0; 12];
    entry[..2].copy_from_slice(&tag.to_le_bytes());
    entry[2..4].copy_from_slice(&kind.to_le_bytes());
    entry[4..8].copy_from_slice(&count.to_le_bytes());
    entry[8..].copy_from_slice(&field.to_le_bytes());
    entry
}

fn directory(entries: &[[u8; 12]]) -> Vec<u8> {
    let count = u16::try_from(entries.len()).expect("entry count");
    [&count.to_le_bytes(), entries.as_flattened(), &[0; 4]].concat()
}

/// EXIF block of a camera with a date taken, [`ARTIST`] and [`MAKER_NOTE`]. The main directory,
/// at the end, also gets the `image` entries.
fn camera_exif(image: &[[u8; 12]]) -> Vec<u8> {
    const ASCII: u16 = 2;
    const LONG: u16 = 4;
    const UNDEFINED: u16 = 7;

    let mut main = [
        image,
        &[entry(0x013B, ASCII, 7, 54), entry(0x8769, LONG, 1, 62)],
    ]
    .concat();
    main.sort_by_key(|entry| u16::from_le_bytes([entry[0], entry[1]]));
    [
        b"II*\0".as_slice(),
        &92u32.to_le_bytes(),
        &directory(&[entry(6, ASCII, 8, 26)]),
        b"IMG:S40\0",
        b"2003:12:14 12:01:44\0",
        ARTIST,
        b"\0\0",
        &directory(&[
            entry(0x9003, ASCII, 20, 34),
            entry(0x927C, UNDEFINED, 26, 8),
        ]),
        &directory(&main),
    ]
    .concat()
}

/// A 16×16 gray TIFF of one tile with [`camera_exif`].
fn camera_tiff() -> Vec<u8> {
    const SHORT: u16 = 3;
    const LONG: u16 = 4;

    let tile = 242;
    let mut file = camera_exif(&[
        entry(256, LONG, 1, 16),
        entry(257, LONG, 1, 16),
        entry(258, SHORT, 1, 8),
        entry(259, SHORT, 1, 1),
        entry(262, SHORT, 1, 1),
        entry(277, SHORT, 1, 1),
        entry(322, LONG, 1, 16),
        entry(323, LONG, 1, 16),
        entry(324, LONG, 1, tile),
        entry(325, LONG, 1, 256),
    ]);
    assert_eq!(file.len(), tile as usize);
    file.extend(0..=255u8);
    file
}

/// Text of the field as stored, without an encoding applied.
fn stored_text(block: &[u8], tag: exif::Tag) -> Vec<u8> {
    let exif = exif::Reader::new()
        .read_raw(block.to_vec())
        .expect("readable block");
    match &exif.get_field(tag, exif::In::PRIMARY).expect("field").value {
        exif::Value::Ascii(parts) => parts.concat(),
        other => panic!("unexpected value {other:?}"),
    }
}

fn dated(date: &str) -> ExifWriteData {
    ExifWriteData {
        date_taken: FieldEdit::Set(date.to_string()),
        gps: coordinates(10.0, Some(120.0)),
    }
}

#[tokio::test]
async fn edits_of_a_jpeg_leave_the_maker_note_and_foreign_text_as_they_were() {
    use rinva_lib::commands::exif::read_orientation;
    use rinva_lib::commands::file_ops::{ExistingDestination, save_image_as};
    use rinva_lib::marks::{self, MarkEdit};
    use rinva_lib::metadata::{self, MetadataPatch};
    use rinva_lib::utils::Orientation;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = located_jpeg(dir.path());
    let file = std::path::Path::new(&path);
    let original = camera_exif(&[]);
    little_exif::block::write(file, &original).expect("write exif");
    let assert_kept = |edit: &str| {
        let block = little_exif::block::read(file).expect("read exif");
        assert_eq!(block[MAKER_NOTE], original[MAKER_NOTE], "{edit}");
        assert_eq!(stored_text(&block, exif::Tag::Artist), ARTIST, "{edit}");
    };

    set_exif(path.clone(), dated("2024:01:15 10:30:00"))
        .await
        .expect("set date and coordinates");
    assert_kept("date and coordinates");
    marks::update(&path, &MarkEdit::Rating(4)).expect("rate");
    assert_kept("rating");
    let caption = MetadataPatch {
        description: Some("Пристань".to_string()),
        ..MetadataPatch::default()
    };
    metadata::update(&path, &caption).expect("caption");
    assert_kept("caption");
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
    assert_kept("rotation");

    let exif = read_sync(&path).expect("exif");
    assert_eq!(exif.date_taken.as_deref(), Some("2024:01:15 10:30:00"));
    assert_eq!(exif.description.as_deref(), Some("Пристань"));
    assert_eq!(exif.gps.and_then(|gps| gps.altitude), Some(120.0));
    assert_eq!(read_orientation(file), Orientation::from_exif(6));

    set_exif(
        path.clone(),
        ExifWriteData {
            date_taken: FieldEdit::Remove,
            gps: FieldEdit::Remove,
        },
    )
    .await
    .expect("remove date and coordinates");
    assert_kept("removal");
}

/// A 6×4 lossless JPEG XL codestream of one color, encoded by libjxl.
const JXL_CODESTREAM: &[u8] = &[
    0xFF, 0x0A, 0x18, 0x40, 0x10, 0x09, 0x08, 0x04, 0x01, 0x00, 0x54, 0x00, 0x4B, 0x18, 0x8B, 0x15,
    0xC2, 0x41, 0xC2, 0xE1, 0x01, 0x9C, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x4C, 0x00, 0x00,
    0x00,
];

fn plain_picture(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let path = dir.join(name);
    if name.ends_with(".jxl") {
        std::fs::write(&path, JXL_CODESTREAM).expect("write jxl");
    } else {
        image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
            .save(&path)
            .expect("write sample");
    }
    path
}

fn assert_dated_over_camera_exif(block: &[u8], original: &[u8], name: &str) {
    assert_eq!(block[MAKER_NOTE], original[MAKER_NOTE], "{name}");
    assert_eq!(stored_text(block, exif::Tag::Artist), ARTIST, "{name}");
    assert_eq!(
        stored_text(block, exif::Tag::DateTimeOriginal),
        b"2024:01:15 10:30:00",
        "{name}"
    );
    assert_eq!(
        stored_text(block, exif::Tag::GPSLatitudeRef),
        b"N",
        "{name}"
    );
}

#[tokio::test]
async fn an_edit_leaves_the_maker_note_as_it_was_in_every_container() {
    let dir = tempfile::tempdir().expect("tempdir");
    let original = camera_exif(&[]);
    for name in ["photo.png", "photo.webp", "photo.jxl"] {
        let path = plain_picture(dir.path(), name);
        little_exif::block::write(&path, &original).expect("write exif");

        set_exif(
            path.to_string_lossy().to_string(),
            dated("2024:01:15 10:30:00"),
        )
        .await
        .expect("write exif");

        let block = little_exif::block::read(&path).expect("read exif");
        assert_dated_over_camera_exif(&block, &original, name);
    }
}

fn insert_png_chunk(path: &std::path::Path, kind: &[u8; 4], payload: &[u8]) {
    let mut bytes = std::fs::read(path).expect("read png");
    let checked = [kind, payload].concat();
    let length = u32::try_from(payload.len()).expect("chunk length");
    let chunk = [
        length.to_be_bytes().as_slice(),
        &checked,
        &crc32fast::hash(&checked).to_be_bytes(),
    ]
    .concat();
    bytes.splice(33..33, chunk);
    std::fs::write(path, bytes).expect("write png");
}

fn insert_app1(path: &std::path::Path, payload: &[u8]) {
    let mut bytes = std::fs::read(path).expect("read jpeg");
    let length = u16::try_from(payload.len() + 2).expect("segment length");
    let segment = [&[0xFF, 0xE1], length.to_be_bytes().as_slice(), payload].concat();
    bytes.splice(2..2, segment);
    std::fs::write(path, bytes).expect("write jpeg");
}

fn raw_profile(block: &[u8], length: usize) -> Vec<u8> {
    let digits: String = [b"Exif\0\0".as_slice(), block]
        .concat()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("\nexif\n{length:8}\n{digits}\n").into_bytes()
}

#[tokio::test]
async fn an_edit_over_damaged_or_ambiguous_exif_is_refused_and_leaves_the_file_as_it_was() {
    const KEYWORD: &[u8] = b"Raw profile type exif\0";

    let dir = tempfile::tempdir().expect("tempdir");
    let block = camera_exif(&[]);
    let profile = |text: &[u8]| [KEYWORD, text].concat();
    let whole = profile(&raw_profile(&block, block.len() + 6));

    let mut cases = Vec::new();
    for (name, chunks) in [
        ("empty", vec![(b"tEXt", profile(b""))]),
        ("one byte", vec![(b"tEXt", profile(b"\nexif\n1\n49\n"))]),
        ("no length", vec![(b"tEXt", profile(b"\nexif\n49492a00\n"))]),
        (
            "wrong length",
            vec![(b"tEXt", profile(&raw_profile(&block, block.len())))],
        ),
        ("bad zlib", vec![(b"zTXt", profile(b"\0not zlib"))]),
        ("international", vec![(b"iTXt", profile(b"\0\0\0\0text"))]),
        ("bad eXIf", vec![(b"eXIf", b"II*".to_vec())]),
        (
            "two blocks",
            vec![(b"tEXt", whole), (b"eXIf", camera_tiff())],
        ),
    ] {
        let path = plain_picture(dir.path(), &format!("{name}.png"));
        for (kind, payload) in chunks {
            insert_png_chunk(&path, kind, &payload);
        }
        cases.push(path);
    }
    for (name, blocks) in [
        ("damaged", vec![b"MM\0\0\0\0".to_vec()]),
        ("two blocks", vec![block, camera_tiff()]),
    ] {
        let path = plain_picture(dir.path(), &format!("{name}.jpg"));
        for block in blocks {
            insert_app1(&path, &[b"Exif\0\0", block.as_slice()].concat());
        }
        cases.push(path);
    }
    for name in ["damaged.webp", "damaged.jxl"] {
        let path = plain_picture(dir.path(), name);
        little_exif::block::write(&path, b"MM\0\0\0\0").expect("write exif");
        cases.push(path);
    }

    for path in &cases {
        let before = std::fs::read(path).expect("read file");

        let error = set_exif(
            path.to_string_lossy().to_string(),
            dated("2024:01:15 10:30:00"),
        )
        .await
        .expect_err(&path.to_string_lossy());

        assert_eq!(
            error.code(),
            rinva_lib::error::ErrorCode::ExifReadFailed,
            "{path:?}"
        );
        assert!(
            std::fs::read(path).expect("read file") == before,
            "{path:?}"
        );
    }
    assert_eq!(
        std::fs::read_dir(dir.path()).expect("list dir").count(),
        cases.len()
    );
}

#[tokio::test]
async fn an_edit_takes_over_the_exif_of_other_programs() {
    let dir = tempfile::tempdir().expect("tempdir");
    let original = camera_exif(&[]);
    let segment = [b"Exif\0\0", original.as_slice()].concat();

    let after_xmp = plain_picture(dir.path(), "xmp-first.jpg");
    insert_app1(&after_xmp, &segment);
    insert_app1(
        &after_xmp,
        &[b"http://ns.adobe.com/xap/1.0/\0", CAMERA_PACKET.as_bytes()].concat(),
    );
    let doubled = plain_picture(dir.path(), "same-twice.jpg");
    insert_app1(&doubled, &segment);
    insert_app1(&doubled, &segment);
    let profile = plain_picture(dir.path(), "profile.png");
    insert_png_chunk(
        &profile,
        b"tEXt",
        &[
            b"Raw profile type exif\0".as_slice(),
            &raw_profile(&original, segment.len()),
        ]
        .concat(),
    );
    let marked = plain_picture(dir.path(), "marked.webp");
    little_exif::block::write(&marked, &segment).expect("write exif");

    for path in [after_xmp, doubled, profile, marked] {
        let path_text = path.to_string_lossy().to_string();
        set_exif(path_text.clone(), dated("2024:01:15 10:30:00"))
            .await
            .expect(&path_text);

        let exif = read_sync(&path_text).expect(&path_text);
        assert_eq!(
            exif.date_taken.as_deref(),
            Some("2024:01:15 10:30:00"),
            "{path_text}"
        );
        let field = exif::Reader::new()
            .read_from_container(&mut std::io::BufReader::new(
                std::fs::File::open(&path).expect("open"),
            ))
            .expect(&path_text)
            .get_field(exif::Tag::Artist, exif::In::PRIMARY)
            .expect(&path_text)
            .value
            .clone();
        assert!(
            matches!(&field, exif::Value::Ascii(parts) if parts.concat() == ARTIST),
            "{path_text}: {field:?}"
        );
    }
}

#[tokio::test]
async fn an_xmp_chunk_with_a_cut_header_fails_the_exif_write_and_leaves_the_png_as_it_was() {
    let dir = tempfile::tempdir().expect("tempdir");
    for (kind, header) in [
        (b"iTXt", b"".as_slice()),
        (b"iTXt", b"\0\0en"),
        (b"iTXt", b"\0\0en\0keyword"),
        (b"zTXt", b""),
    ] {
        let path = plain_picture(dir.path(), "photo.png");
        insert_png_chunk(&path, kind, &[b"XML:com.adobe.xmp\0", header].concat());
        let before = std::fs::read(&path).expect("read file");

        set_exif(
            path.to_string_lossy().to_string(),
            dated("2024:01:15 10:30:00"),
        )
        .await
        .expect_err("a cut chunk cannot be rewritten");

        assert!(std::fs::read(&path).expect("read file") == before);
    }
}

/// A TIFF is an EXIF block itself, with the pixels among its values.
#[tokio::test]
async fn an_edit_of_a_tiled_tiff_leaves_its_pixels_and_maker_note_as_they_were() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.tif");
    let original = camera_tiff();
    std::fs::write(&path, &original).expect("write tiff");

    set_exif(
        path.to_string_lossy().to_string(),
        dated("2024:01:15 10:30:00"),
    )
    .await
    .expect("write exif");

    let edited = std::fs::read(&path).expect("read tiff");
    assert_dated_over_camera_exif(&edited, &original, "photo.tif");
    let pixels = image::open(&path).expect("decode tiff").to_luma8();
    assert!(pixels.into_raw().into_iter().eq(0..=255));
}

#[test]
fn a_shorter_block_leaves_nothing_of_a_longer_one_in_the_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let short = camera_exif(&[]);
    let long = [short.as_slice(), &[7; 400]].concat();
    for extension in ["jpg", "png", "webp", "jxl"] {
        let direct = plain_picture(dir.path(), &format!("direct.{extension}"));
        little_exif::block::write(&direct, &short).expect("write short block");
        let replaced = plain_picture(dir.path(), &format!("replaced.{extension}"));
        little_exif::block::write(&replaced, &long).expect("write long block");

        little_exif::block::write(&replaced, &short).expect("write short block");

        assert!(
            std::fs::read(&replaced).expect("read replaced")
                == std::fs::read(&direct).expect("read direct"),
            "{extension}"
        );
    }
}

/// The length field of a JPEG segment has 16 bits, so a block that grows past it cannot be stored.
#[tokio::test]
async fn a_jpeg_without_room_for_more_exif_stays_as_it_was_and_takes_the_rating_in_xmp() {
    use rinva_lib::marks::{self, MarkEdit};

    let dir = tempfile::tempdir().expect("tempdir");
    let path = located_jpeg(dir.path());
    let mut full = camera_exif(&[]);
    full.resize(usize::from(u16::MAX) - 8, 0);
    little_exif::block::write(std::path::Path::new(&path), &full).expect("write exif");
    let before = std::fs::read(&path).expect("read file");

    let refused = set_exif(path.clone(), dated("2024:01:15 10:30:00")).await;

    assert!(refused.is_err());
    assert!(std::fs::read(&path).expect("read file") == before);
    assert_eq!(std::fs::read_dir(dir.path()).expect("list dir").count(), 1);

    marks::update(&path, &MarkEdit::Rating(4)).expect("rate");
    assert_eq!(marks::read(&path).rating, 4);
    let block = little_exif::block::read(std::path::Path::new(&path)).expect("read exif");
    assert!(block == full);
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
