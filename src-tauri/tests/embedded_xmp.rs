//! XMP packets inside WebP and TIFF files. Edits of these files go to a `.xmp` sidecar and leave
//! the container as it is, so reads merge the sidecar over the embedded packet.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use rinva_lib::marks::{self, Marks};
use rinva_lib::metadata::{self, MetadataPatch};
use rinva_lib::xmp::{self, Property, Value};
use std::path::Path;

const TITLE: Property = Property {
    qname: "dc:title",
    namespace: "http://purl.org/dc/elements/1.1/",
};
const RATING: Property = Property {
    qname: "xmp:Rating",
    namespace: "http://ns.adobe.com/xap/1.0/",
};

/// Rated 3 and titled "Pier".
fn packet() -> String {
    xmp::new_packet(&[
        (TITLE, Some(Value::LangAlt("Pier".to_string()))),
        (RATING, Some(Value::Simple("3".to_string()))),
    ])
}

/// A WebP and a TIFF, each with [`packet`] inside. The TIFF's packet is padded with a NUL, as
/// some writers store it.
fn samples(dir: &Path) -> [String; 2] {
    let webp = dir.join("photo.webp");
    let pixels = [90u8; 4 * 4 * 4];
    let encoded = webpx::Encoder::new_rgba(&pixels, 4, 4)
        .lossless(true)
        .encode(webpx::Unstoppable)
        .unwrap();
    let encoded = webpx::embed_xmp(&encoded, packet().as_bytes()).unwrap();
    std::fs::write(&webp, encoded).unwrap();

    let tiff = dir.join("scan.tiff");
    let mut encoder =
        tiff::encoder::TiffEncoder::new(std::fs::File::create(&tiff).unwrap()).unwrap();
    let mut page = encoder
        .new_image::<tiff::encoder::colortype::Gray8>(4, 4)
        .unwrap();
    let mut padded = packet().into_bytes();
    padded.push(0);
    page.encoder()
        .write_tag(tiff::tags::Tag::Unknown(700), padded.as_slice())
        .unwrap();
    page.write_data(&[90u8; 16]).unwrap();

    [webp, tiff].map(|path| path.to_string_lossy().to_string())
}

fn rated(rating: u8) -> Marks {
    Marks {
        rating,
        label: None,
    }
}

#[test]
fn single_and_batch_reads_show_the_embedded_packet() {
    let dir = tempfile::tempdir().unwrap();
    let paths = samples(dir.path()).to_vec();

    let batch = rinva_lib::commands::batch::read_ordered_blocking(
        &paths,
        &std::sync::atomic::AtomicBool::new(false),
        marks::read,
    );

    assert_eq!(batch, vec![rated(3), rated(3)]);
    for path in &paths {
        assert_eq!(marks::read(path), rated(3), "{path}");
        assert_eq!(metadata::read(path).title, "Pier", "{path}");
    }
}

/// The edit goes to the sidecar. Fields it does not touch still come from the file.
#[test]
fn a_rating_written_to_the_sidecar_wins_over_the_embedded_one() {
    let dir = tempfile::tempdir().unwrap();
    for path in samples(dir.path()) {
        let bytes = std::fs::read(&path).unwrap();

        marks::write(&path, &rated(5)).unwrap();

        assert_eq!(marks::read(&path), rated(5), "{path}");
        assert_eq!(metadata::read(&path).title, "Pier", "{path}");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            bytes,
            "{path}: the file is untouched"
        );
        assert!(xmp::sidecar_path(&path).is_file(), "{path}");
    }
}

/// A field cleared in the sidecar stays cleared although the file still holds it.
#[test]
fn clearing_an_embedded_field_sticks() {
    let dir = tempfile::tempdir().unwrap();
    for path in samples(dir.path()) {
        marks::write(&path, &Marks::default()).unwrap();
        metadata::update(
            &path,
            &MetadataPatch {
                title: Some(String::new()),
                ..MetadataPatch::default()
            },
        )
        .unwrap();

        assert_eq!(marks::read(&path), Marks::default(), "{path}");
        assert_eq!(metadata::read(&path).title, "", "{path}");
    }
}
