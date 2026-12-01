//! RAW over IPC: display, rotation and writing a new file all take the same frame, the embedded
//! preview, and treat its profile the same way.
//!
//! The repository has no real photos, so the RAW here is synthetic: a TIFF whose first directory
//! holds only a link to a JPEG preview, as in NEF, ARW and PEF. It has no sensor data, and the
//! `image` crate cannot open it as TIFF.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use image::{ImageDecoder, ImageEncoder};
use rinva_lib::commands::file_ops::{
    ConvertOptions, ExistingDestination, convert_image_cancellable,
};
use rinva_lib::commands::image::{
    ViewTransform, get_color_profile, load_image_frame_cancellable, transform_image_cancellable,
};
use std::path::Path;

async fn load_shown(path: &str) -> rinva_lib::models::ImageData {
    load_image_frame_cancellable(path.to_owned(), 0, None, None, None)
        .await
        .expect("load raw")
}

async fn rotate_quarter(path: &str) -> rinva_lib::models::ImageData {
    let quarter = ViewTransform {
        rotation: 90,
        flip_horizontal: false,
        flip_vertical: false,
        invert: false,
        straighten_degrees: 0.0,
    };
    transform_image_cancellable(path.to_owned(), quarter, None, None, None)
        .await
        .expect("rotate raw")
}

const PREVIEW_ICC: &[u8] = b"rinva test adobe rgb profile";

/// A 1200×800 JPEG with a profile, as a camera writes its preview in Adobe RGB mode.
fn preview_jpeg() -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90);
    encoder
        .set_icc_profile(PREVIEW_ICC.to_vec())
        .expect("set icc");
    let frame = image::RgbImage::from_pixel(1200, 800, image::Rgb([90, 120, 150]));
    encoder
        .write_image(frame.as_raw(), 1200, 800, image::ExtendedColorType::Rgb8)
        .expect("encode preview");
    bytes
}

/// Little-endian TIFF: one directory with `JpegInterchangeFormat` and
/// `JpegInterchangeFormatLength`, followed by the preview.
fn write_raw(path: &Path) {
    write_raw_with(path, &[]);
}

/// The same RAW with an `Orientation` tag, how a camera marks a portrait shot without rotating
/// the preview.
fn write_turned_raw(path: &Path, orientation: u16) {
    let mut entry = 0x0112u16.to_le_bytes().to_vec();
    entry.extend_from_slice(&3u16.to_le_bytes());
    entry.extend_from_slice(&1u32.to_le_bytes());
    entry.extend_from_slice(&orientation.to_le_bytes());
    entry.extend_from_slice(&[0, 0]);
    write_raw_with(path, &[entry]);
}

/// `leading` are the entries placed before the preview pair; TIFF directory tags are in
/// ascending order.
fn write_raw_with(path: &Path, leading: &[Vec<u8>]) {
    let preview = preview_jpeg();
    let entries = u16::try_from(leading.len() + 2).expect("entry count");
    let preview_offset: u32 = 8 + 2 + u32::from(entries) * 12 + 4;
    let mut file = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
    file.extend_from_slice(&entries.to_le_bytes());
    for entry in leading {
        file.extend_from_slice(entry);
    }
    for (tag, value) in [
        (0x0201u16, preview_offset),
        (
            0x0202,
            u32::try_from(preview.len()).expect("preview length"),
        ),
    ] {
        file.extend_from_slice(&tag.to_le_bytes());
        file.extend_from_slice(&4u16.to_le_bytes());
        file.extend_from_slice(&1u32.to_le_bytes());
        file.extend_from_slice(&value.to_le_bytes());
    }
    file.extend_from_slice(&0u32.to_le_bytes());
    file.extend_from_slice(&preview);
    std::fs::write(path, file).expect("write raw");
}

fn decoded_facts(path: &Path) -> ((u32, u32), Option<Vec<u8>>) {
    let mut decoder = image::ImageReader::open(path)
        .expect("open result")
        .with_guessed_format()
        .expect("guess format")
        .into_decoder()
        .expect("decoder");
    let icc = decoder.icc_profile().expect("icc");
    (decoder.dimensions(), icc)
}

fn cached(data: &str) -> &Path {
    Path::new(data.strip_prefix("asset:").expect("asset marker"))
}

/// Rotation starts from the displayed frame. The preview profile is carried by neither display
/// nor rotation and is not reported, as a profile toggle would control something absent.
#[tokio::test]
async fn a_rotated_raw_is_the_shown_preview_without_its_profile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("capture.nef");
    write_raw(&source);
    let path = source.to_string_lossy().to_string();

    let shown = load_shown(&path).await;
    let rotated = rotate_quarter(&path).await;

    assert_eq!((shown.width, shown.height), (1200, 800));
    assert_eq!(decoded_facts(cached(&shown.data)), ((1200, 800), None));
    assert_eq!((rotated.width, rotated.height), (800, 1200));
    assert_eq!(decoded_facts(cached(&rotated.data)), ((800, 1200), None));
    assert!(
        get_color_profile(path)
            .await
            .expect("color profile")
            .is_none()
    );
}

/// A portrait shot displays upright and rotation and conversion start from it; the RAW tag is
/// applied once, the same way on every path.
#[tokio::test]
async fn a_turned_raw_is_shown_rotated_and_edited_as_shown() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("portrait.nef");
    write_turned_raw(&source, 6);
    let path = source.to_string_lossy().to_string();
    let dest = dir.path().join("portrait.png");

    let shown = load_shown(&path).await;
    let rotated = rotate_quarter(&path).await;
    convert_image_cancellable(
        ConvertOptions {
            source_path: path,
            dest_path: dest.to_string_lossy().to_string(),
            existing: ExistingDestination::Refuse,
            format: "png".to_string(),
            quality: None,
            png_compression: None,
            background_color: None,
            frame: None,
            svg_width: None,
            svg_height: None,
        },
        Default::default(),
    )
    .await
    .expect("convert raw");

    assert_eq!((shown.width, shown.height), (800, 1200));
    assert_eq!(decoded_facts(cached(&shown.data)).0, (800, 1200));
    assert_eq!((rotated.width, rotated.height), (1200, 800));
    assert_eq!(decoded_facts(&dest).0, (800, 1200));
}

#[tokio::test]
async fn a_converted_raw_is_the_shown_preview_without_its_profile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("capture.nef");
    write_raw(&source);
    let dest = dir.path().join("capture.png");

    convert_image_cancellable(
        ConvertOptions {
            source_path: source.to_string_lossy().to_string(),
            dest_path: dest.to_string_lossy().to_string(),
            existing: ExistingDestination::Refuse,
            format: "png".to_string(),
            quality: None,
            png_compression: None,
            background_color: None,
            frame: None,
            svg_width: None,
            svg_height: None,
        },
        Default::default(),
    )
    .await
    .expect("convert raw");

    assert_eq!(decoded_facts(&dest), ((1200, 800), None));
}
