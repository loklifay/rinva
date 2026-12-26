//! File operations over IPC, as the frontend sees them.

// Clippy treats only `#[test]` functions as test code, so helpers need an explicit allow.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use image::GenericImageView;
use rinva_lib::commands::background::{HeldCutOut, RemovalRequest, remove_background_with};
use rinva_lib::commands::cancel::CancelSignal;
use rinva_lib::commands::file_ops::{
    ConvertOptions, ExistingDestination, ResizeTarget, convert_image_cancellable, save_image_as,
};
use rinva_lib::file_edit::FileRevision;
use std::path::Path;

/// The answer of the system save dialog that confirmed replacing the file now at `path`.
fn replacing(path: &Path) -> ExistingDestination {
    ExistingDestination::Replace(FileRevision::of(path).expect("revision"))
}

fn path_of(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn tmp_leftovers(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.contains(".rinva_tmp"))
        .collect()
}

fn write_source(path: &Path) {
    let img = image::RgbaImage::from_pixel(16, 16, image::Rgba([3, 4, 5, 255]));
    image::DynamicImage::ImageRgba8(img)
        .save(path)
        .expect("write source");
}

fn set_readonly(path: &Path, readonly: bool) {
    let mut perms = std::fs::metadata(path).expect("metadata").permissions();
    perms.set_readonly(readonly);
    std::fs::set_permissions(path, perms).expect("set permissions");
}

#[tokio::test]
async fn conversion_to_a_readonly_destination_keeps_the_original() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);

    let dest = dir.path().join("occupied.png");
    std::fs::write(&dest, b"original bytes").expect("write destination");
    set_readonly(&dest, true);

    let result = convert_image_cancellable(
        ConvertOptions {
            source_path: source.to_string_lossy().to_string(),
            dest_path: dest.to_string_lossy().to_string(),
            existing: replacing(&dest),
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
    .await;

    set_readonly(&dest, false);

    assert!(
        result.is_err(),
        "writing to a protected file must return an error"
    );
    assert_eq!(
        std::fs::read(&dest).expect("re-read destination"),
        b"original bytes",
        "the protected file must stay untouched"
    );
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "debris was left next to the target after the refusal: {:?}",
        tmp_leftovers(dir.path())
    );
}

#[tokio::test]
async fn rotating_a_jpeg_keeps_its_pixels_byte_for_byte() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");

    // An asymmetric frame, since a rotation of a symmetric one cannot be told from none.
    let mut frame = image::RgbaImage::new(48, 32);
    for (x, y, pixel) in frame.enumerate_pixels_mut() {
        *pixel = image::Rgba([(x * 5) as u8, (y * 7) as u8, ((x + y) * 3) as u8, 255]);
    }
    image::DynamicImage::ImageRgba8(frame)
        .to_rgb8()
        .save_with_format(&source, image::ImageFormat::Jpeg)
        .expect("write source");

    let before = image::open(&source).expect("decode source").to_rgb8();

    save_image_as(
        source.to_string_lossy().to_string(),
        source.to_string_lossy().to_string(),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("rotate");

    // `image::open` ignores orientation, so the file's raw pixels are compared.
    let after = image::open(&source).expect("decode result").to_rgb8();
    assert_eq!(
        before, after,
        "the rotation must leave the frame itself untouched"
    );

    let file = std::fs::File::open(&source).expect("open result");
    let exif = exif::Reader::new()
        .read_from_container(&mut std::io::BufReader::new(file))
        .expect("read exif");
    let orientation = exif
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|field| field.value.get_uint(0))
        .expect("orientation tag");
    assert_eq!(orientation, 6, "a 90° clockwise rotation is tag 6");
}

#[tokio::test]
async fn a_jpeg_with_damaged_exif_is_rotated_by_pixels() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    image::RgbImage::from_pixel(48, 32, image::Rgb([3, 4, 5]))
        .save_with_format(&source, image::ImageFormat::Jpeg)
        .expect("write source");
    let mut bytes = std::fs::read(&source).expect("read source");
    bytes.splice(2..2, *b"\xFF\xE1\x00\x0EExif\0\0MM\0\0\0\0");
    std::fs::write(&source, bytes).expect("insert exif");

    let dest = dir.path().join("rotated.jpg");
    save_image_as(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("rotate");

    let rotated = image::open(&dest).expect("decode result");
    assert_eq!((rotated.width(), rotated.height()), (32, 48));
}

#[tokio::test]
async fn rotating_a_jpeg_with_xmp_before_exif_keeps_its_exif() {
    use little_exif::exif_tag::ExifTag;
    use little_exif::metadata::Metadata;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    image::RgbImage::from_pixel(48, 32, image::Rgb([3, 4, 5]))
        .save_with_format(&source, image::ImageFormat::Jpeg)
        .expect("write source");
    let mut tags = Metadata::new();
    tags.set_tag(ExifTag::Artist("Photographer".to_string()));
    tags.write_to_file(&source).expect("write exif");

    let xmp = b"http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"/>";
    let length = u16::try_from(xmp.len() + 2).expect("segment length");
    let mut bytes = std::fs::read(&source).expect("read source");
    let segment = [&[0xFF, 0xE1], &length.to_be_bytes()[..], xmp].concat();
    bytes.splice(2..2, segment);
    std::fs::write(&source, bytes).expect("insert xmp");

    let dest = dir.path().join("rotated.jpg");
    save_image_as(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("rotate");

    let file = std::fs::File::open(&dest).expect("open result");
    let exif = exif::Reader::new()
        .read_from_container(&mut std::io::BufReader::new(file))
        .expect("read exif");
    let artist = exif
        .get_field(exif::Tag::Artist, exif::In::PRIMARY)
        .map(|field| field.display_value().to_string());
    assert_eq!(artist.as_deref(), Some("\"Photographer\""));
    let rotated = image::open(&dest).expect("decode result");
    let orientation = exif
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|field| field.value.get_uint(0))
        .unwrap_or(1);
    assert_eq!(
        (rotated.width(), rotated.height(), orientation),
        (48, 32, 6),
        "the rotation must change only the tag"
    );
}

#[tokio::test]
async fn a_cancelled_conversion_writes_nothing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);

    let dest = dir.path().join("out.webp");
    let token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));

    let result = convert_image_cancellable(
        ConvertOptions {
            source_path: source.to_string_lossy().to_string(),
            dest_path: dest.to_string_lossy().to_string(),
            existing: ExistingDestination::Refuse,
            format: "webp".to_string(),
            quality: Some(80),
            png_compression: None,
            background_color: None,
            frame: None,
            svg_width: None,
            svg_height: None,
        },
        token,
    )
    .await;

    assert!(
        result.is_err(),
        "a cancelled conversion must return a refusal"
    );
    assert!(
        !dest.exists(),
        "the target must not be created after cancellation"
    );
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "debris was left next to the target after cancellation: {:?}",
        tmp_leftovers(dir.path())
    );
}

/// `resolve_output_path` cannot canonicalize a missing parent.
#[tokio::test]
async fn conversion_into_a_missing_directory_creates_nothing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);

    let dest = dir.path().join("no-such-dir").join("out.png");
    let result = convert_image_cancellable(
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
    .await;

    assert!(result.is_err());
    assert!(!dest.exists());
    assert!(!dir.path().join("no-such-dir").exists());
    assert!(tmp_leftovers(dir.path()).is_empty());
}

/// The source is deliberately not an image: a read failure would mean the batch decodes files
/// it cannot write anyway.
#[tokio::test]
async fn conversion_to_a_format_without_an_encoder_is_refused_before_decoding() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    std::fs::write(&source, b"not an image").expect("write source");

    let dest = dir.path().join("out.avif");
    let error = convert_image_cancellable(
        ConvertOptions {
            source_path: source.to_string_lossy().to_string(),
            dest_path: dest.to_string_lossy().to_string(),
            existing: ExistingDestination::Refuse,
            format: "avif".to_string(),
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
    .expect_err("a format without an encoder must be refused");

    assert_eq!(error.code(), ErrorCode::UnsupportedFormat);
    assert!(!dest.exists());
    assert!(tmp_leftovers(dir.path()).is_empty());
}

fn convert_options(source: &Path, dest: &Path, existing: ExistingDestination) -> ConvertOptions {
    ConvertOptions {
        source_path: source.to_string_lossy().to_string(),
        dest_path: dest.to_string_lossy().to_string(),
        existing,
        format: "png".to_string(),
        quality: None,
        png_compression: None,
        background_color: None,
        frame: None,
        svg_width: None,
        svg_height: None,
    }
}

#[tokio::test]
async fn svg_converts_at_the_requested_size_with_its_transparency() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("vector.svg");
    std::fs::write(
        &source,
        br##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4">
  <rect width="4" height="4" fill="#0c2238"/>
</svg>"##,
    )
    .expect("write svg");

    for (svg_width, svg_height, expected) in [
        (Some(20), None, (20, 10)),
        (None, Some(2), (4, 2)),
        (Some(6), Some(9), (6, 9)),
    ] {
        let dest = dir
            .path()
            .join(format!("vector_{}x{}.png", expected.0, expected.1));
        convert_image_cancellable(
            ConvertOptions {
                svg_width,
                svg_height,
                ..convert_options(&source, &dest, ExistingDestination::Refuse)
            },
            Default::default(),
        )
        .await
        .expect("convert");

        let result = image::open(&dest).expect("decode result").to_rgba8();
        assert_eq!(result.dimensions(), expected);
        assert_eq!(result.get_pixel(0, 0).0, [12, 34, 56, 255], "{expected:?}");
        assert_eq!(result.get_pixel(expected.0 - 1, 0).0[3], 0, "{expected:?}");
    }
}

fn write_half_transparent(path: &Path) {
    let img = image::RgbaImage::from_fn(16, 16, |x, _| {
        image::Rgba([10, 20, 30, if x < 8 { 0 } else { 255 }])
    });
    image::DynamicImage::ImageRgba8(img)
        .save(path)
        .expect("write source");
}

/// Transparency is checked on written files; the frontend compares the `supportsTransparency`
/// of its format catalog with this snapshot.
#[tokio::test]
async fn conversion_keeps_transparency_only_where_the_format_stores_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("clear.png");
    write_half_transparent(&source);

    let mut keeps = std::collections::BTreeMap::new();
    for format in ["png", "jpg", "webp", "gif", "bmp", "ico", "tiff"] {
        let dest = dir.path().join(format!("result.{format}"));
        convert_image_cancellable(
            ConvertOptions {
                format: format.to_string(),
                background_color: Some("#FF0000".to_string()),
                ..convert_options(&source, &dest, ExistingDestination::Refuse)
            },
            Default::default(),
        )
        .await
        .expect(format);

        let [red, green, blue, alpha] = image::open(&dest)
            .expect(format)
            .to_rgba8()
            .get_pixel(0, 0)
            .0;
        if alpha == 255 {
            assert!(
                red > 200 && green < 60 && blue < 60,
                "{format}: transparency is flattened onto the given background, not {:?}",
                [red, green, blue]
            );
        }
        keeps.insert(format, alpha == 0);
    }

    insta::assert_json_snapshot!("transparent_output_formats", keeps);
}

#[tokio::test]
async fn the_background_color_is_parsed_only_for_formats_without_alpha() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("clear.png");
    write_half_transparent(&source);

    for (format, accepted) in [("png", true), ("jpg", false)] {
        let dest = dir.path().join(format!("broken_background.{format}"));
        let result = convert_image_cancellable(
            ConvertOptions {
                format: format.to_string(),
                background_color: Some("#12".to_string()),
                ..convert_options(&source, &dest, ExistingDestination::Refuse)
            },
            Default::default(),
        )
        .await;

        assert_eq!(result.is_ok(), accepted, "{format}");
        assert_eq!(dest.exists(), accepted, "{format}");
    }
}

/// Repeats twice after the first play, so a copied loop count differs from the endless default.
fn write_gif(path: &Path, width: u32, height: u32, colors: &[[u8; 4]]) {
    let frames = colors.iter().map(|color| {
        image::Frame::from_parts(
            image::RgbaImage::from_pixel(width, height, image::Rgba(*color)),
            0,
            0,
            image::Delay::from_numer_denom_ms(50, 1),
        )
    });
    let file = std::fs::File::create(path).expect("create gif");
    let mut encoder = image::codecs::gif::GifEncoder::new(file);
    encoder
        .set_repeat(image::codecs::gif::Repeat::Finite(2))
        .expect("set repeat");
    encoder.encode_frames(frames).expect("write gif");
}

#[tokio::test]
async fn a_gif_converts_to_an_animated_webp_with_every_frame() {
    use image::AnimationDecoder;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("animation.gif");
    write_gif(&source, 8, 6, &[[255, 0, 0, 255], [0, 0, 255, 255]]);
    let dest = dir.path().join("animation.webp");

    convert_image_cancellable(
        ConvertOptions {
            format: "webp".to_string(),
            ..convert_options(&source, &dest, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");

    let file = std::io::BufReader::new(std::fs::File::open(&dest).expect("open result"));
    let frames = image::codecs::webp::WebPDecoder::new(file)
        .expect("decode result")
        .into_frames()
        .collect_frames()
        .expect("decode frames");
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].buffer().dimensions(), (8, 6));
    // The GIF loop count repeats after the first play, the WebP one counts every play.
    let animation = std::fs::read(&dest).expect("read result");
    let loops = webpx::AnimationDecoder::new(&animation)
        .expect("decode animation")
        .info()
        .loop_count;
    assert_eq!(loops, 3);
}

/// A PNG holds the frames only as APNG, which the conversion does not write from a GIF, so the
/// result would have one frame.
#[tokio::test]
async fn conversion_over_an_animation_into_another_format_is_refused() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("animation.gif");
    write_gif(&source, 8, 6, &[[255, 0, 0, 255], [0, 0, 255, 255]]);
    let before = std::fs::read(&source).expect("read source");

    let error = convert_image_cancellable(
        convert_options(&source, &source, ExistingDestination::Overwrite),
        Default::default(),
    )
    .await
    .expect_err("a conversion over the animation must be refused");

    assert_eq!(error.code(), ErrorCode::FramesWouldBeLost);
    assert_eq!(std::fs::read(&source).expect("re-read source"), before);
}

#[tokio::test]
async fn edits_over_an_animation_named_as_another_format_are_refused() {
    use rinva_lib::commands::image::crop_image;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("animation.png");
    write_gif(&source, 8, 6, &[[255, 0, 0, 255], [0, 0, 255, 255]]);
    let before = std::fs::read(&source).expect("read source");
    let text = source.to_string_lossy().to_string();

    let cropped = crop_image(
        text.clone(),
        0,
        0,
        4,
        4,
        0,
        false,
        false,
        false,
        Some(text.clone()),
        None,
        None,
    )
    .await
    .expect_err("a crop over the animation must be refused");
    assert_eq!(cropped.code(), ErrorCode::FramesWouldBeLost);

    let turned = save_image_as(
        text.clone(),
        text,
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect_err("a rotation over the animation must be refused");
    assert_eq!(turned.code(), ErrorCode::FramesWouldBeLost);
    assert_eq!(std::fs::read(&source).expect("re-read source"), before);
}

fn isobmff_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = ((body.len() + 8) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    out
}

/// A full box: version and flags before the body.
fn isobmff_full_box(kind: &[u8; 4], version: u8, body: &[u8]) -> Vec<u8> {
    let mut payload = vec![version, 0, 0, 0];
    payload.extend_from_slice(body);
    isobmff_box(kind, &payload)
}

/// AVIF sequence of `frames` samples in a picture track. Only the boxes the frame count reads
/// are present, so no pixels can be decoded from it.
fn avif_sequence(frames: u32) -> Vec<u8> {
    let mut file = isobmff_box(b"ftyp", b"avis\0\0\0\0avismif1");
    let mut hdlr = 0u32.to_be_bytes().to_vec();
    hdlr.extend_from_slice(b"pict");
    hdlr.extend_from_slice(&[0; 12]);
    let mut stsz = 0u32.to_be_bytes().to_vec();
    stsz.extend_from_slice(&frames.to_be_bytes());
    let stbl = isobmff_box(b"stbl", &isobmff_full_box(b"stsz", 0, &stsz));
    let mut mdia = isobmff_full_box(b"hdlr", 0, &hdlr);
    mdia.extend_from_slice(&isobmff_box(b"minf", &stbl));
    let trak = isobmff_box(b"trak", &isobmff_box(b"mdia", &mdia));
    file.extend_from_slice(&isobmff_box(b"moov", &trak));
    file.extend_from_slice(&isobmff_box(b"mdat", &[0; 16]));
    file
}

/// HEIF collection of `items` independent HEVC images.
fn heif_collection(items: u16) -> Vec<u8> {
    let mut file = isobmff_box(b"ftyp", b"heic\0\0\0\0mif1heic");
    let mut iinf = items.to_be_bytes().to_vec();
    for id in 1..=items {
        let mut infe = id.to_be_bytes().to_vec();
        infe.extend_from_slice(&0u16.to_be_bytes());
        infe.extend_from_slice(b"hvc1");
        iinf.extend_from_slice(&isobmff_full_box(b"infe", 2, &infe));
    }
    let meta = isobmff_full_box(b"meta", 0, &isobmff_full_box(b"iinf", 0, &iinf));
    file.extend_from_slice(&meta);
    file
}

/// The frame rewrite does not write HEIF or AVIF, so one frame over such a file would drop the rest.
#[tokio::test]
async fn pixel_writes_over_heif_sequences_and_collections_are_refused() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::error::ErrorCode;
    use rinva_lib::frames::FrameKind;

    let dir = tempfile::tempdir().expect("tempdir");
    for (name, bytes, kind) in [
        ("sequence.avif", avif_sequence(3), FrameKind::Sequence),
        ("collection.heic", heif_collection(2), FrameKind::Frames),
    ] {
        let source = dir.path().join(name);
        std::fs::write(&source, &bytes).expect("write source");
        let path = source.to_string_lossy().to_string();
        let overwrite = ExistingDestination::Overwrite;
        assert_eq!(
            rinva_lib::frames::frame_info(&path)
                .expect("frame info")
                .kind,
            kind,
            "{name}"
        );

        let saved = save_image_as(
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
        .expect_err("a rotation over the file must be refused");
        let fit = ResizeTarget::Fit {
            width: 4,
            height: 3,
        };
        let resized = resize_image(path.clone(), path.clone(), overwrite, fit, None)
            .await
            .expect_err("a resize over the file must be refused");
        let converted = convert_image_cancellable(
            convert_options(&source, &source, overwrite),
            Default::default(),
        )
        .await
        .expect_err("a conversion over the file must be refused");

        for error in [saved, resized, converted] {
            assert_eq!(error.code(), ErrorCode::FramesWouldBeLost, "{name}");
        }
        assert_eq!(std::fs::read(&source).expect("re-read source"), bytes);
    }
}

#[tokio::test]
async fn save_as_writes_the_frame_the_viewer_shows() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("animation.gif");
    write_gif(&source, 8, 6, &[[255, 0, 0, 255], [0, 0, 255, 255]]);
    let dest = dir.path().join("second.png");

    save_image_as(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        0,
        false,
        false,
        false,
        Some(1),
    )
    .await
    .expect("save the second frame");

    let saved = image::open(&dest).expect("decode result").to_rgba8();
    assert_eq!(saved.get_pixel(0, 0).0, [0, 0, 255, 255]);
}

#[tokio::test]
async fn resize_by_one_side_writes_that_side_and_the_rounded_other() {
    use rinva_lib::commands::file_ops::resize_image;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("strip.png");
    image::DynamicImage::ImageRgba8(image::RgbaImage::new(500, 40))
        .save(&source)
        .expect("write source");
    let dest = dir.path().join("narrow.png");

    resize_image(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        ResizeTarget::Width { width: 101 },
        None,
    )
    .await
    .expect("resize by width");

    assert_eq!(
        image::open(&dest).expect("decode result").dimensions(),
        (101, 8)
    );
}

#[test]
fn resize_targets_give_the_sides_the_dialog_shows() {
    let source = (500, 40);
    let cases = [
        (
            ResizeTarget::Fit {
                width: 101,
                height: 8,
            },
            (100, 8),
        ),
        (
            ResizeTarget::Exact {
                width: 101,
                height: 3,
            },
            (101, 3),
        ),
        (ResizeTarget::Width { width: 101 }, (101, 8)),
        (ResizeTarget::Height { height: 3 }, (38, 3)),
        (ResizeTarget::Scale { percent: 15 }, (75, 6)),
        (ResizeTarget::Width { width: 0 }, (1, 1)),
    ];
    for (target, sides) in cases {
        assert_eq!(target.sides(source), sides, "{target:?}");
    }
}

#[tokio::test]
async fn resize_takes_the_sides_of_the_frame_the_viewer_shows() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::utils::ShownFrame;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("landscape.png");
    // Red left half, blue right half: a quarter turn clockwise puts red on top.
    let frame = image::RgbaImage::from_fn(8, 6, |x, _| {
        if x < 4 {
            image::Rgba([255, 0, 0, 255])
        } else {
            image::Rgba([0, 0, 255, 255])
        }
    });
    image::DynamicImage::ImageRgba8(frame)
        .save(&source)
        .expect("write source");
    let dest = dir.path().join("portrait.png");

    resize_image(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 3,
            height: 4,
        },
        Some(ShownFrame {
            rotation: 90,
            ..ShownFrame::default()
        }),
    )
    .await
    .expect("resize the rotated frame");

    let resized = image::open(&dest).expect("decode result").to_rgba8();
    assert_eq!(resized.dimensions(), (3, 4));
    let [red, _, blue, _] = resized.get_pixel(1, 0).0;
    assert!(
        red > blue,
        "the top row must stay red, got {red} red and {blue} blue"
    );
    let [red, _, blue, _] = resized.get_pixel(1, 3).0;
    assert!(
        blue > red,
        "the bottom row must stay blue, got {red} red and {blue} blue"
    );
}

/// Each animation frame is a full canvas, and hundreds of them would exhaust memory.
#[tokio::test]
async fn a_gif_canvas_beyond_the_limit_is_refused_before_decoding_frames() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("huge.gif");
    write_gif(&source, 1, 1, &[[255, 0, 0, 255]]);
    let mut bytes = std::fs::read(&source).expect("read gif");
    let side = 20_000u16.to_le_bytes();
    bytes[6..10].copy_from_slice(&[side[0], side[1], side[0], side[1]]);
    std::fs::write(&source, bytes).expect("enlarge canvas");
    let dest = dir.path().join("huge.webp");

    let error = convert_image_cancellable(
        ConvertOptions {
            format: "webp".to_string(),
            ..convert_options(&source, &dest, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect_err("a canvas larger than the limit must be refused");

    assert_eq!(error.code(), ErrorCode::ImageTooLarge);
    assert!(!dest.exists());
    assert!(tmp_leftovers(dir.path()).is_empty());
}

/// Batch conversion picks the name by swapping the extension, and another image may sit there.
#[tokio::test]
async fn conversion_does_not_overwrite_an_occupied_destination_unless_asked() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.bmp");
    write_source(&source);
    let dest = dir.path().join("photo.png");
    std::fs::write(&dest, b"another photo").expect("write destination");

    let error = convert_image_cancellable(
        convert_options(&source, &dest, ExistingDestination::Refuse),
        Default::default(),
    )
    .await
    .expect_err("a taken name must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(
        std::fs::read(&dest).expect("re-read destination"),
        b"another photo"
    );
    assert!(tmp_leftovers(dir.path()).is_empty());

    convert_image_cancellable(
        convert_options(&source, &dest, replacing(&dest)),
        Default::default(),
    )
    .await
    .expect("a replacement the user agreed to must go through");
    assert_eq!(
        image::open(&dest).expect("decode result").dimensions(),
        (16, 16)
    );
}

/// Another program may save under the chosen name after the save dialog closed.
#[tokio::test]
async fn a_replacement_covers_only_the_file_the_save_dialog_asked_about() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.bmp");
    write_source(&source);
    let dest = dir.path().join("photo.png");
    std::fs::write(&dest, b"asked about").expect("write destination");
    let existing = replacing(&dest);
    let newer = dir.path().join("newer.png");
    std::fs::write(&newer, b"saved meanwhile").expect("write newer file");
    std::fs::rename(&newer, &dest).expect("replace destination");

    let error = convert_image_cancellable(
        convert_options(&source, &dest, existing),
        Default::default(),
    )
    .await
    .expect_err("a file the dialog did not ask about must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(
        std::fs::read(&dest).expect("re-read destination"),
        b"saved meanwhile"
    );
    assert!(tmp_leftovers(dir.path()).is_empty());
}

#[tokio::test]
async fn saving_over_the_shown_file_refuses_a_version_the_viewer_did_not_show() {
    use rinva_lib::commands::image::load_image_frame_cancellable;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("create tempdir");
    let source = dir.path().join("photo.jpg");
    write_source(&source);
    let shown = load_image_frame_cancellable(path_of(&source), 0, None, None, None)
        .await
        .expect("show")
        .revision
        .expect("revision of the shown file");
    let rotate = || {
        save_image_as(
            path_of(&source),
            path_of(&source),
            ExistingDestination::Replace(shown),
            90,
            false,
            false,
            false,
            None,
        )
    };

    let rating = rinva_lib::marks::Marks {
        rating: 4,
        label: None,
    };
    rinva_lib::marks::write(&path_of(&source), &rating).expect("rate in the app");
    rotate().await.expect("a rating from the app is accepted");

    let other = dir.path().join("other.jpg");
    write_source(&other);
    std::fs::rename(&other, &source).expect("replace outside");
    let before = std::fs::read(&source).expect("read");

    let error = rotate().await.expect_err("the file was replaced outside");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(std::fs::read(&source).expect("read"), before);
}

/// An orphan sidecar would pass to the result with foreign ratings, and consent to replace
/// covers the image itself, which does not exist under that name.
#[tokio::test]
async fn conversion_refuses_an_orphaned_sidecar_at_the_destination() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.bmp");
    write_source(&source);
    let dest = dir.path().join("photo.png");
    let orphan = dir.path().join("photo.png.xmp");
    std::fs::write(&orphan, b"orphaned marks").expect("write orphaned sidecar");

    for existing in [ExistingDestination::Refuse, ExistingDestination::Overwrite] {
        let error = convert_image_cancellable(
            convert_options(&source, &dest, existing),
            Default::default(),
        )
        .await
        .expect_err("an unowned sidecar must be refused");

        assert_eq!(error.code(), ErrorCode::FileExists, "{existing:?}");
        assert!(!dest.exists(), "{existing:?}: the target must not appear");
    }
}

/// The system name dialog knows nothing about sidecars.
#[tokio::test]
async fn saving_under_a_new_name_refuses_an_orphaned_sidecar() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    let source_text = source.to_string_lossy().to_string();
    let dest = dir.path().join("copy.png");
    let dest_text = dest.to_string_lossy().to_string();
    let orphan = dir.path().join("copy.png.xmp");
    std::fs::write(&orphan, b"orphaned marks").expect("write orphaned sidecar");

    let saved = save_image_as(
        source_text.clone(),
        dest_text.clone(),
        ExistingDestination::Refuse,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect_err("an unowned sidecar must be refused");
    let resized = resize_image(
        source_text,
        dest_text,
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 8,
            height: 8,
        },
        None,
    )
    .await
    .expect_err("an unowned sidecar must be refused");

    assert_eq!(saved.code(), ErrorCode::FileExists);
    assert_eq!(resized.code(), ErrorCode::FileExists);
    assert!(!dest.exists());
    assert_eq!(
        std::fs::read(&orphan).expect("re-read orphaned sidecar"),
        b"orphaned marks"
    );
}

#[tokio::test]
async fn batch_rename_refuses_when_a_target_is_occupied() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename};

    let dir = tempfile::tempdir().expect("tempdir");
    let first = dir.path().join("a.png");
    let second = dir.path().join("b.png");
    write_source(&first);
    write_source(&second);

    let blocked = dir.path().join("second.png");
    std::fs::create_dir(&blocked).expect("create blocking directory");

    let results = batch_rename(vec![
        BatchRenameEntry {
            path: first.to_string_lossy().to_string(),
            new_name: "first.png".to_string(),
            expected: None,
        },
        BatchRenameEntry {
            path: second.to_string_lossy().to_string(),
            new_name: "second.png".to_string(),
            expected: None,
        },
    ])
    .await
    .expect("the command must return results, not an error as a whole");

    assert!(
        results.iter().all(|r| !r.success),
        "when one is refused none may remain successful: {:?}",
        results.iter().map(|r| r.success).collect::<Vec<_>>()
    );
    assert!(first.exists(), "the first file must keep its own name");
    assert!(second.exists(), "the second file must stay in place");
    assert!(
        !dir.path().join("first.png").exists(),
        "the rename must not have stuck"
    );
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "temporary names were left after the refusal: {:?}",
        tmp_leftovers(dir.path())
    );
}

#[tokio::test]
async fn batch_rename_rolls_back_files_it_already_moved_aside() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename};

    let dir = tempfile::tempdir().expect("tempdir");
    let first = dir.path().join("a.png");
    write_source(&first);

    // The second file is removed as if by another program between listing and rename.
    let second = dir.path().join("b.png");

    let results = batch_rename(vec![
        BatchRenameEntry {
            path: first.to_string_lossy().to_string(),
            new_name: "first.png".to_string(),
            expected: None,
        },
        BatchRenameEntry {
            path: second.to_string_lossy().to_string(),
            new_name: "second.png".to_string(),
            expected: None,
        },
    ])
    .await
    .expect("the command must return results, not an error as a whole");

    assert!(
        results.iter().all(|r| !r.success),
        "when one is refused none may remain successful: {:?}",
        results.iter().map(|r| r.success).collect::<Vec<_>>()
    );
    assert!(
        results.iter().all(|r| r
            .error
            .as_deref()
            .is_some_and(|e| !e.contains("rollback failed"))),
        "the rollback must have completed fully: {:?}",
        results.iter().map(|r| r.error.clone()).collect::<Vec<_>>()
    );
    assert!(first.exists(), "the first file must return to its own name");
    assert!(
        !dir.path().join("first.png").exists(),
        "the rename must not have stuck"
    );
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "temporary names were left after the rollback: {:?}",
        tmp_leftovers(dir.path())
    );
}

/// On Windows `std::fs::rename` uses `MOVEFILE_REPLACE_EXISTING` and overwrites silently, and
/// an `exists()` check before it is racy.
#[tokio::test]
async fn move_does_not_overwrite_an_occupied_destination() {
    use rinva_lib::commands::file_ops::move_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);

    let dest = dir.path().join("occupied.png");
    std::fs::write(&dest, b"original bytes").expect("write destination");

    let result = move_file(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
        None,
    )
    .await;

    assert!(result.is_err(), "a move onto a taken name must be refused");
    assert_eq!(
        std::fs::read(&dest).expect("re-read destination"),
        b"original bytes",
        "the existing file must stay untouched"
    );
    assert!(source.exists(), "the source must stay in place");
}

#[tokio::test]
async fn copy_does_not_overwrite_an_occupied_destination() {
    use rinva_lib::commands::file_ops::copy_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);

    let dest = dir.path().join("occupied.png");
    std::fs::write(&dest, b"original bytes").expect("write destination");

    let result = copy_file(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
    )
    .await;

    assert!(result.is_err(), "a copy onto a taken name must be refused");
    assert_eq!(
        std::fs::read(&dest).expect("re-read destination"),
        b"original bytes",
        "the existing file must stay untouched"
    );
}

/// For formats whose marks live in a sibling `.xmp`, a copy without it loses ratings and captions.
#[tokio::test]
async fn copy_takes_the_sidecar_along_and_keeps_the_source() {
    use rinva_lib::commands::file_ops::copy_file;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.bmp");
    write_source(&source);
    let sidecar = source_dir.path().join("scan.bmp.xmp");
    std::fs::write(&sidecar, b"<x:xmpmeta/>").expect("write sidecar");

    let dest = dest_dir.path().join("scan.bmp");
    let copied = copy_file(
        source.to_string_lossy().to_string(),
        dest.to_string_lossy().to_string(),
    )
    .await
    .expect("copy")
    .path;

    assert!(copied.ends_with("scan.bmp"), "got: {copied}");
    assert_eq!(
        std::fs::read(&dest).expect("read copy"),
        std::fs::read(&source).expect("read source")
    );
    assert_eq!(
        std::fs::read(dest_dir.path().join("scan.bmp.xmp")).expect("read copied sidecar"),
        b"<x:xmpmeta/>"
    );
    assert!(sidecar.exists(), "the source sidecar must stay in place");
    assert!(
        tmp_leftovers(dest_dir.path()).is_empty(),
        "debris was left next to the copy: {:?}",
        tmp_leftovers(dest_dir.path())
    );
}

/// A copy of a copy bumps its number instead of gaining a second `(2) (2)` suffix.
#[tokio::test]
async fn duplicate_takes_the_next_free_number() {
    use rinva_lib::commands::file_ops::duplicate_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    std::fs::write(dir.path().join("photo (2).png"), b"taken").expect("occupy (2)");

    let first = duplicate_file(source.to_string_lossy().to_string())
        .await
        .expect("duplicate")
        .path;
    assert!(first.ends_with("photo (3).png"), "got: {first}");

    let second = duplicate_file(first.clone())
        .await
        .expect("duplicate copy")
        .path;
    assert!(second.ends_with("photo (4).png"), "got: {second}");
    assert_eq!(
        std::fs::read(dir.path().join("photo (2).png")).expect("re-read (2)"),
        b"taken",
        "the taken number must stay untouched"
    );
}

#[tokio::test]
async fn suggested_name_skips_occupied_numbers() {
    use rinva_lib::commands::file_ops::suggest_free_name;

    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("photo.png"), b"a").expect("write");
    std::fs::write(dir.path().join("photo (2).png"), b"b").expect("write");

    let suggested = suggest_free_name(dir.path().join("photo.png").to_string_lossy().to_string())
        .await
        .expect("suggest");

    assert_eq!(suggested, "photo (3).png");
}

#[tokio::test]
async fn rename_does_not_overwrite_an_occupied_name() {
    use rinva_lib::commands::file_ops::rename_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);

    let dest = dir.path().join("occupied.png");
    std::fs::write(&dest, b"original bytes").expect("write destination");

    let result = rename_file(
        source.to_string_lossy().to_string(),
        "occupied.png".to_string(),
        None,
    )
    .await;

    assert!(
        result.is_err(),
        "a rename onto a taken name must be refused"
    );
    assert_eq!(
        std::fs::read(&dest).expect("re-read destination"),
        b"original bytes"
    );
    assert!(source.exists(), "the source must stay in place");
}

/// A case change renames a file onto itself, so the name is taken by that file, not a foreign one.
#[tokio::test]
async fn rename_allows_changing_only_the_letter_case() {
    use rinva_lib::commands::file_ops::rename_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);

    let renamed = rename_file(
        source.to_string_lossy().to_string(),
        "PHOTO.png".to_string(),
        None,
    )
    .await
    .expect("a case change must go through")
    .path;

    assert!(renamed.ends_with("PHOTO.png"), "got: {renamed}");
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "debris was left nearby: {:?}",
        tmp_leftovers(dir.path())
    );
}

#[tokio::test]
async fn rename_takes_the_sidecar_along() {
    use rinva_lib::commands::file_ops::rename_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("capture.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    let sidecar = dir.path().join("capture.nef.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");

    rename_file(
        source.to_string_lossy().to_string(),
        "sunset.nef".to_string(),
        None,
    )
    .await
    .expect("rename");

    assert_eq!(
        std::fs::read(dir.path().join("sunset.nef.xmp")).expect("read moved sidecar"),
        b"marks"
    );
    assert!(
        !sidecar.exists(),
        "the sidecar must not stay under the old name"
    );
}

/// A Lightroom `<stem>.xmp` sidecar follows a new stem; an extension-only change keeps the
/// stem and the sidecar.
#[tokio::test]
async fn rename_takes_a_base_name_sidecar_along() {
    use rinva_lib::commands::file_ops::rename_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    let sidecar = dir.path().join("IMG_0001.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");

    let renamed = rename_file(
        source.to_string_lossy().to_string(),
        "sunset.nef".to_string(),
        None,
    )
    .await
    .expect("rename")
    .path;

    assert_eq!(
        std::fs::read(dir.path().join("sunset.xmp")).expect("read moved sidecar"),
        b"marks"
    );
    assert!(
        !sidecar.exists(),
        "the sidecar must not stay under the old stem"
    );

    rename_file(renamed, "sunset.dng".to_string(), None)
        .await
        .expect("rename extension");
    assert_eq!(
        std::fs::read(dir.path().join("sunset.xmp")).expect("read kept sidecar"),
        b"marks"
    );
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "debris was left nearby: {:?}",
        tmp_leftovers(dir.path())
    );
}

#[tokio::test]
async fn duplicate_copies_a_base_name_sidecar() {
    use rinva_lib::commands::file_ops::duplicate_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    let sidecar = dir.path().join("IMG_0001.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");

    let copy = duplicate_file(source.to_string_lossy().to_string())
        .await
        .expect("duplicate")
        .path;

    assert!(copy.ends_with("IMG_0001 (2).nef"), "got: {copy}");
    assert_eq!(
        std::fs::read(dir.path().join("IMG_0001 (2).xmp")).expect("read copied sidecar"),
        b"marks"
    );
    assert_eq!(std::fs::read(&sidecar).expect("re-read sidecar"), b"marks");
}

#[tokio::test]
async fn move_takes_the_sidecar_along() {
    use rinva_lib::commands::file_ops::move_file;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.bmp");
    write_source(&source);
    let sidecar = source_dir.path().join("scan.bmp.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");

    move_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("scan.bmp")
            .to_string_lossy()
            .to_string(),
        None,
    )
    .await
    .expect("move");

    assert!(dest_dir.path().join("scan.bmp").exists());
    assert_eq!(
        std::fs::read(dest_dir.path().join("scan.bmp.xmp")).expect("read moved sidecar"),
        b"marks"
    );
    assert!(!source.exists(), "the source must disappear");
    assert!(
        !sidecar.exists(),
        "the sidecar must not stay with the source"
    );
}

/// Undo hands back the version the move returned, so it moves only the file the move produced.
#[tokio::test]
async fn moving_back_takes_the_moved_file_but_not_its_replacement() {
    use rinva_lib::commands::file_ops::move_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.bmp");
    write_source(&source);
    let target = dest_dir.path().join("scan.bmp");
    let path = |path: &std::path::Path| path.to_string_lossy().to_string();

    let moved = move_file(path(&source), path(&target), None)
        .await
        .expect("move");
    let back = move_file(path(&target), path(&source), moved.revision)
        .await
        .expect("the moved file goes back");
    move_file(path(&source), path(&target), back.revision)
        .await
        .expect("move again");
    std::fs::write(&target, b"replacement").expect("replace the moved file");

    let error = move_file(path(&target), path(&source), back.revision)
        .await
        .expect_err("a replaced file must not be moved back");

    assert_eq!(error.code(), ErrorCode::FileOutdated);
    assert_eq!(std::fs::read(&target).expect("re-read"), b"replacement");
    assert!(!source.exists(), "nothing must arrive at the old place");
}

/// A rating written in the app publishes a new file in place of the moved one.
#[tokio::test]
async fn moving_back_takes_a_file_rated_in_the_app_but_not_its_later_replacement() {
    use rinva_lib::commands::file_ops::move_file;
    use rinva_lib::error::ErrorCode;
    use rinva_lib::marks::{self, Marks};

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("photo.png");
    write_source(&source);
    let target = dest_dir.path().join("photo.png");
    let path = |path: &std::path::Path| path.to_string_lossy().to_string();
    let rating = |rating| Marks {
        rating,
        label: None,
    };

    let moved = move_file(path(&source), path(&target), None)
        .await
        .expect("move");
    marks::write(&path(&target), &rating(2)).expect("rate");
    marks::write(&path(&target), &rating(4)).expect("rate again");
    let back = move_file(path(&target), path(&source), moved.revision)
        .await
        .expect("a file rated in the app goes back");
    assert_eq!(marks::read(&path(&source)), rating(4));

    move_file(path(&source), path(&target), back.revision)
        .await
        .expect("move again");
    marks::write(&path(&target), &rating(5)).expect("rate");
    let replacement = dest_dir.path().join("replacement.png");
    std::fs::copy(&target, &replacement).expect("copy the rated file");
    std::fs::rename(&replacement, &target).expect("replace the rated file");

    let error = move_file(path(&target), path(&source), back.revision)
        .await
        .expect_err("a file replaced by another program must not be moved back");

    assert_eq!(error.code(), ErrorCode::FileOutdated);
    assert!(!source.exists(), "nothing must arrive at the old place");
}

#[tokio::test]
async fn moving_back_takes_a_file_rotated_in_the_app_but_not_another_image_saved_over_it() {
    use rinva_lib::commands::file_ops::move_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("photo.png");
    write_source(&source);
    let target = dest_dir.path().join("photo.png");
    let other = dest_dir.path().join("other.png");
    write_source(&other);
    let rotate_over_target = |from: &Path| {
        let existing = replacing(&target);
        save_image_as(
            path_of(from),
            path_of(&target),
            existing,
            90,
            false,
            false,
            false,
            None,
        )
    };

    let moved = move_file(path_of(&source), path_of(&target), None)
        .await
        .expect("move");
    rotate_over_target(&target).await.expect("rotate");
    let back = move_file(path_of(&target), path_of(&source), moved.revision)
        .await
        .expect("a file rotated in the app goes back");

    move_file(path_of(&source), path_of(&target), back.revision)
        .await
        .expect("move again");
    rotate_over_target(&other).await.expect("save the other");
    let error = move_file(path_of(&target), path_of(&source), back.revision)
        .await
        .expect_err("another image must not be moved back");

    assert_eq!(error.code(), ErrorCode::FileOutdated);
    assert!(!source.exists(), "nothing must arrive at the old place");
}

#[cfg(windows)]
#[tokio::test]
async fn a_move_whose_sidecar_cannot_move_leaves_both_in_place() {
    use rinva_lib::commands::file_ops::move_file;
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("a.png");
    write_source(&source);
    let sidecar = dir.path().join("a.png.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&sidecar)
        .expect("hold sidecar");

    let result = move_file(
        source.to_string_lossy().to_string(),
        dir.path().join("b.png").to_string_lossy().to_string(),
        None,
    )
    .await;
    drop(held);

    assert!(
        result.is_err(),
        "a move without the sidecar must be refused"
    );
    assert!(source.exists(), "the image must stay in place");
    assert_eq!(std::fs::read(&sidecar).expect("read sidecar"), b"marks");
    assert!(!dir.path().join("b.png").exists());
    assert!(tmp_leftovers(dir.path()).is_empty());
}

#[tokio::test]
async fn move_does_not_overwrite_an_occupied_sidecar_name() {
    use rinva_lib::commands::file_ops::move_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.bmp");
    write_source(&source);
    std::fs::write(source_dir.path().join("scan.bmp.xmp"), b"own marks").expect("write sidecar");
    let foreign = dest_dir.path().join("scan.bmp.xmp");
    std::fs::write(&foreign, b"foreign marks").expect("write foreign sidecar");

    let error = move_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("scan.bmp")
            .to_string_lossy()
            .to_string(),
        None,
    )
    .await
    .expect_err("a taken sidecar name must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(
        std::fs::read(&foreign).expect("re-read foreign sidecar"),
        b"foreign marks"
    );
    assert!(source.exists(), "the source must stay in place");
    assert!(!dest_dir.path().join("scan.bmp").exists());
}

/// In a swap `A ↔ B`, moving sidecars after the images would overwrite `B`'s sidecar with `A`'s
/// before `B` moved.
#[tokio::test]
async fn batch_rename_swaps_sidecars_together_with_their_images() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename};

    let dir = tempfile::tempdir().expect("tempdir");
    let first = dir.path().join("a.tif");
    let second = dir.path().join("b.tif");
    std::fs::write(&first, b"image a").expect("write first");
    std::fs::write(&second, b"image b").expect("write second");
    std::fs::write(dir.path().join("a.tif.xmp"), b"marks a").expect("write first sidecar");
    std::fs::write(dir.path().join("b.tif.xmp"), b"marks b").expect("write second sidecar");

    let results = batch_rename(vec![
        BatchRenameEntry {
            path: first.to_string_lossy().to_string(),
            new_name: "b.tif".to_string(),
            expected: None,
        },
        BatchRenameEntry {
            path: second.to_string_lossy().to_string(),
            new_name: "a.tif".to_string(),
            expected: None,
        },
    ])
    .await
    .expect("the command must return results, not an error as a whole");

    assert!(
        results.iter().all(|r| r.success),
        "the swap must go through: {:?}",
        results.iter().map(|r| r.error.clone()).collect::<Vec<_>>()
    );
    assert_eq!(std::fs::read(&second).expect("read b.tif"), b"image a");
    assert_eq!(
        std::fs::read(dir.path().join("b.tif.xmp")).expect("read b.tif.xmp"),
        b"marks a"
    );
    assert_eq!(std::fs::read(&first).expect("read a.tif"), b"image b");
    assert_eq!(
        std::fs::read(dir.path().join("a.tif.xmp")).expect("read a.tif.xmp"),
        b"marks b"
    );
    assert!(
        tmp_leftovers(dir.path()).is_empty(),
        "debris was left nearby: {:?}",
        tmp_leftovers(dir.path())
    );
}

#[tokio::test]
async fn undoing_a_batch_rename_takes_the_renamed_files_but_not_a_replacement() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename};

    let dir = tempfile::tempdir().expect("tempdir");
    let first = dir.path().join("a.png");
    let second = dir.path().join("b.png");
    std::fs::write(&first, b"image a").expect("write first");
    std::fs::write(&second, b"image b").expect("write second");
    let swap = |[under_first, under_second]: [Option<_>; 2]| {
        vec![
            BatchRenameEntry {
                path: first.to_string_lossy().to_string(),
                new_name: "b.png".to_string(),
                expected: under_first,
            },
            BatchRenameEntry {
                path: second.to_string_lossy().to_string(),
                new_name: "a.png".to_string(),
                expected: under_second,
            },
        ]
    };
    // The file the first entry renamed now lies under the second name, and the other way round.
    let revisions = |results: &[rinva_lib::commands::file_ops::BatchRenameResult]| {
        [results[1].revision, results[0].revision]
    };

    let swapped = batch_rename(swap([None, None])).await.expect("swap");
    let back = batch_rename(swap(revisions(&swapped)))
        .await
        .expect("swap back");
    assert!(
        back.iter().all(|r| r.success),
        "the renamed files go back: {:?}",
        back.iter().map(|r| r.error.clone()).collect::<Vec<_>>()
    );
    assert_eq!(std::fs::read(&first).expect("read a.png"), b"image a");

    let swapped = batch_rename(swap(revisions(&back))).await.expect("swap");
    std::fs::remove_file(&first).expect("remove the renamed file");
    std::fs::write(&first, b"replacement").expect("put another file under its name");

    let refused = batch_rename(swap(revisions(&swapped)))
        .await
        .expect("the command must return results, not an error as a whole");

    assert!(
        refused.iter().all(|r| !r.success),
        "a replaced file must refuse the whole undo"
    );
    assert_eq!(
        std::fs::read(&first).expect("re-read a.png"),
        b"replacement"
    );
    assert_eq!(std::fs::read(&second).expect("re-read b.png"), b"image a");
}

/// A free image name does not guarantee that the rename overwrites nothing.
#[tokio::test]
async fn rename_does_not_overwrite_an_occupied_sidecar_name() {
    use rinva_lib::commands::file_ops::rename_file;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.tif");
    std::fs::write(&source, b"image").expect("write source");
    let sidecar = dir.path().join("source.tif.xmp");
    std::fs::write(&sidecar, b"own marks").expect("write sidecar");
    let foreign = dir.path().join("target.tif.xmp");
    std::fs::write(&foreign, b"foreign marks").expect("write foreign sidecar");

    let error = rename_file(
        source.to_string_lossy().to_string(),
        "target.tif".to_string(),
        None,
    )
    .await
    .expect_err("a taken sidecar name must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(
        std::fs::read(&foreign).expect("re-read foreign sidecar"),
        b"foreign marks"
    );
    assert_eq!(
        std::fs::read(&sidecar).expect("re-read own sidecar"),
        b"own marks"
    );
    assert!(source.exists(), "the source must stay in place");
    assert!(!dir.path().join("target.tif").exists());
}

#[tokio::test]
async fn copy_does_not_overwrite_an_occupied_sidecar_name() {
    use rinva_lib::commands::file_ops::copy_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.bmp");
    write_source(&source);
    std::fs::write(source_dir.path().join("scan.bmp.xmp"), b"own marks").expect("write sidecar");
    let foreign = dest_dir.path().join("scan.bmp.xmp");
    std::fs::write(&foreign, b"foreign marks").expect("write foreign sidecar");

    let error = copy_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("scan.bmp")
            .to_string_lossy()
            .to_string(),
    )
    .await
    .expect_err("a taken sidecar name must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(
        std::fs::read(&foreign).expect("re-read foreign sidecar"),
        b"foreign marks"
    );
    assert!(
        !dest_dir.path().join("scan.bmp").exists(),
        "an image without its own sidecar must not be copied"
    );
    assert!(
        tmp_leftovers(dest_dir.path()).is_empty(),
        "debris was left next to the target: {:?}",
        tmp_leftovers(dest_dir.path())
    );
}

#[tokio::test]
async fn duplicate_skips_a_number_whose_sidecar_name_is_taken() {
    use rinva_lib::commands::file_ops::duplicate_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("scan.tif");
    std::fs::write(&source, b"image").expect("write source");
    std::fs::write(dir.path().join("scan.tif.xmp"), b"own marks").expect("write sidecar");
    let foreign = dir.path().join("scan (2).tif.xmp");
    std::fs::write(&foreign, b"foreign marks").expect("write foreign sidecar");

    let copy = duplicate_file(source.to_string_lossy().to_string())
        .await
        .expect("duplicate")
        .path;

    assert!(copy.ends_with("scan (3).tif"), "got: {copy}");
    assert_eq!(
        std::fs::read(dir.path().join("scan (3).tif.xmp")).expect("read copied sidecar"),
        b"own marks"
    );
    assert_eq!(
        std::fs::read(&foreign).expect("re-read foreign sidecar"),
        b"foreign marks"
    );
    assert!(
        !dir.path().join("scan (2).tif").exists(),
        "the skipped number must not stay taken"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn a_copy_whose_sidecar_cannot_be_copied_is_rolled_back() {
    use rinva_lib::commands::file_ops::copy_file;
    use std::os::windows::fs::OpenOptionsExt;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.bmp");
    write_source(&source);
    let sidecar = source_dir.path().join("scan.bmp.xmp");
    std::fs::write(&sidecar, b"own marks").expect("write sidecar");
    // No share mode, as another program would hold the file.
    let _held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&sidecar)
        .expect("hold sidecar");

    let result = copy_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("scan.bmp")
            .to_string_lossy()
            .to_string(),
    )
    .await;

    assert!(
        result.is_err(),
        "a copy without the sidecar must be refused"
    );
    let left: Vec<_> = std::fs::read_dir(dest_dir.path())
        .expect("read destination")
        .flatten()
        .map(|entry| entry.file_name())
        .collect();
    assert!(
        left.is_empty(),
        "files were left in the destination: {left:?}"
    );
}

#[tokio::test]
async fn rename_refuses_an_orphaned_sidecar_at_the_target() {
    use rinva_lib::commands::file_ops::rename_file;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.tif");
    std::fs::write(&source, b"image").expect("write source");
    let orphan = dir.path().join("target.tif.xmp");
    std::fs::write(&orphan, b"orphaned marks").expect("write orphaned sidecar");

    let error = rename_file(
        source.to_string_lossy().to_string(),
        "target.tif".to_string(),
        None,
    )
    .await
    .expect_err("an orphaned sidecar must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert_eq!(
        std::fs::read(&orphan).expect("re-read orphaned sidecar"),
        b"orphaned marks"
    );
    assert!(source.exists(), "the source must stay in place");
    assert!(!dir.path().join("target.tif").exists());
}

#[tokio::test]
async fn an_own_sidecar_does_not_let_a_name_take_an_orphaned_one_of_the_other_scheme() {
    use rinva_lib::commands::file_ops::{duplicate_file, rename_file};
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("a.tif");
    std::fs::write(&source, b"image").expect("write source");
    std::fs::write(dir.path().join("a.tif.xmp"), b"own marks").expect("write sidecar");
    for orphan in ["b.xmp", "a (2).xmp"] {
        std::fs::write(dir.path().join(orphan), b"orphaned marks").expect("write orphan");
    }

    let error = rename_file(path_of(&source), "b.tif".to_string(), None)
        .await
        .expect_err("an orphaned sidecar must be refused");
    assert_eq!(error.code(), ErrorCode::FileExists);
    assert!(source.exists(), "the source must stay in place");

    let copy = duplicate_file(path_of(&source))
        .await
        .expect("duplicate")
        .path;
    assert!(copy.ends_with("a (3).tif"), "got: {copy}");
}

#[tokio::test]
async fn batch_rename_refuses_a_name_that_would_inherit_a_shared_base_name_sidecar() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename};

    let dir = tempfile::tempdir().expect("tempdir");
    for name in ["d.tif", "1.jpg", "1.nef", "1.xmp"] {
        std::fs::write(dir.path().join(name), name).expect("write file");
    }
    let entry = |from: &str, to: &str| BatchRenameEntry {
        path: path_of(&dir.path().join(from)),
        new_name: to.to_string(),
        expected: None,
    };

    let refused = batch_rename(vec![
        entry("d.tif", "1.tif"),
        entry("1.jpg", "2.jpg"),
        entry("1.nef", "3.nef"),
    ])
    .await
    .expect("the command must return results, not an error as a whole");
    assert!(
        refused.iter().all(|r| !r.success),
        "the sidecar of the leaving pair must not pass to a newcomer"
    );
    assert!(dir.path().join("d.tif").exists());

    let results = batch_rename(vec![entry("1.jpg", "1.JPG"), entry("1.nef", "3.nef")])
        .await
        .expect("the command must return results, not an error as a whole");
    assert!(
        results.iter().all(|r| r.success),
        "an image that shared the sidecar may keep its stem: {:?}",
        results.iter().map(|r| r.error.clone()).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn renaming_back_takes_the_renamed_file_but_not_its_replacement() {
    use rinva_lib::commands::file_ops::rename_file;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("a.png");
    write_source(&source);
    let target = dir.path().join("b.png");

    let renamed = rename_file(path_of(&source), "b.png".to_string(), None)
        .await
        .expect("rename");
    let back = rename_file(renamed.path, "a.png".to_string(), renamed.revision)
        .await
        .expect("the renamed file goes back");
    let again = rename_file(back.path, "b.png".to_string(), back.revision)
        .await
        .expect("rename again");
    std::fs::write(&target, b"replacement").expect("replace the renamed file");

    let error = rename_file(again.path, "a.png".to_string(), again.revision)
        .await
        .expect_err("a replaced file must not be renamed back");

    assert_eq!(error.code(), ErrorCode::FileOutdated);
    assert_eq!(std::fs::read(&target).expect("re-read"), b"replacement");
    assert!(!source.exists(), "nothing must arrive at the old name");
}

/// A Lightroom `<stem>.xmp` is read only for the sole image with that stem; otherwise it would
/// become the copy's sidecar.
#[tokio::test]
async fn copy_refuses_an_orphaned_base_name_sidecar() {
    use rinva_lib::commands::file_ops::copy_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    let orphan = dest_dir.path().join("IMG_0001.xmp");
    std::fs::write(&orphan, b"orphaned marks").expect("write orphaned sidecar");

    let error = copy_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("IMG_0001.nef")
            .to_string_lossy()
            .to_string(),
    )
    .await
    .expect_err("an unowned Lightroom sidecar must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert!(!dest_dir.path().join("IMG_0001.nef").exists());
}

/// A new file with the same stem does not inherit a foreign `<stem>.xmp`; the sidecar becomes
/// ambiguous and is not read.
#[tokio::test]
async fn a_base_name_sidecar_of_another_image_does_not_block_a_move() {
    use rinva_lib::commands::file_ops::move_file;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    std::fs::write(dest_dir.path().join("IMG_0001.jpg"), b"jpeg").expect("write owner");
    let owned = dest_dir.path().join("IMG_0001.xmp");
    std::fs::write(&owned, b"owner marks").expect("write owned sidecar");

    move_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("IMG_0001.nef")
            .to_string_lossy()
            .to_string(),
        None,
    )
    .await
    .expect("move");

    assert!(dest_dir.path().join("IMG_0001.nef").exists());
    assert_eq!(
        std::fs::read(&owned).expect("re-read owned sidecar"),
        b"owner marks"
    );
}

#[tokio::test]
async fn move_takes_a_base_name_sidecar_along() {
    use rinva_lib::commands::file_ops::move_file;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    let sidecar = source_dir.path().join("IMG_0001.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");

    move_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("IMG_0001.nef")
            .to_string_lossy()
            .to_string(),
        None,
    )
    .await
    .expect("move");

    assert!(dest_dir.path().join("IMG_0001.nef").exists());
    assert_eq!(
        std::fs::read(dest_dir.path().join("IMG_0001.xmp")).expect("read moved sidecar"),
        b"marks"
    );
    assert!(
        !sidecar.exists(),
        "the sidecar must not stay with the source"
    );
}

#[tokio::test]
async fn moving_a_base_name_sidecar_next_to_an_image_with_its_stem_is_refused() {
    use rinva_lib::commands::file_ops::move_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    let sidecar = source_dir.path().join("IMG_0001.xmp");
    std::fs::write(&sidecar, b"marks").expect("write sidecar");
    std::fs::write(dest_dir.path().join("IMG_0001.jpg"), b"jpeg").expect("write neighbor");

    let error = move_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("IMG_0001.nef")
            .to_string_lossy()
            .to_string(),
        None,
    )
    .await
    .expect_err("a sidecar that would be shared must be refused");

    assert_eq!(error.code(), ErrorCode::SidecarShared);
    assert!(source.exists(), "the source must stay in place");
    assert_eq!(std::fs::read(&sidecar).expect("re-read sidecar"), b"marks");
    assert!(!dest_dir.path().join("IMG_0001.nef").exists());
    assert!(!dest_dir.path().join("IMG_0001.xmp").exists());
    assert!(tmp_leftovers(dest_dir.path()).is_empty());
}

#[tokio::test]
async fn moving_a_base_name_sidecar_that_an_image_there_would_read_by_full_name_is_refused() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename, move_file};
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("scan.tif.png");
    std::fs::write(&source, b"png").expect("write source");
    std::fs::write(source_dir.path().join("scan.tif.xmp"), b"marks").expect("write sidecar");
    std::fs::write(dest_dir.path().join("scan.tif"), b"tiff").expect("write neighbor");

    let error = move_file(
        path_of(&source),
        path_of(&dest_dir.path().join("scan.tif.png")),
        None,
    )
    .await
    .expect_err("the sidecar must not pass to the other image");

    assert_eq!(error.code(), ErrorCode::SidecarShared);
    assert!(source.exists(), "the source must stay in place");
    assert!(!dest_dir.path().join("scan.tif.xmp").exists());

    let raw = source_dir.path().join("raw.tif");
    std::fs::write(&raw, b"tiff").expect("write raw");
    let rename = |path: &Path, new_name: &str| BatchRenameEntry {
        path: path_of(path),
        new_name: new_name.to_string(),
        expected: None,
    };
    let refused = batch_rename(vec![rename(&source, "b.tif.png"), rename(&raw, "b.tif")])
        .await
        .expect("the command must return results, not an error as a whole");
    assert!(
        refused.iter().all(|result| !result.success),
        "an image arriving in the same batch must refuse it too"
    );
}

#[tokio::test]
async fn copying_a_base_name_sidecar_next_to_an_image_with_its_stem_is_refused() {
    use rinva_lib::commands::file_ops::copy_file;
    use rinva_lib::error::ErrorCode;

    let source_dir = tempfile::tempdir().expect("tempdir");
    let dest_dir = tempfile::tempdir().expect("tempdir");
    let source = source_dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    std::fs::write(source_dir.path().join("IMG_0001.xmp"), b"marks").expect("write sidecar");
    std::fs::write(dest_dir.path().join("IMG_0001.jpg"), b"jpeg").expect("write neighbor");

    let error = copy_file(
        source.to_string_lossy().to_string(),
        dest_dir
            .path()
            .join("IMG_0001.nef")
            .to_string_lossy()
            .to_string(),
    )
    .await
    .expect_err("a sidecar that would be shared must be refused");

    assert_eq!(error.code(), ErrorCode::SidecarShared);
    assert!(!dest_dir.path().join("IMG_0001.nef").exists());
    assert!(!dest_dir.path().join("IMG_0001.xmp").exists());
    assert!(tmp_leftovers(dest_dir.path()).is_empty());
}

#[tokio::test]
async fn batch_rename_carries_a_base_name_sidecar_onto_a_stem_its_neighbor_leaves() {
    use rinva_lib::commands::file_ops::{BatchRenameEntry, batch_rename};

    let dir = tempfile::tempdir().expect("tempdir");
    let raw = dir.path().join("a.nef");
    std::fs::write(&raw, b"raw bytes").expect("write raw");
    std::fs::write(dir.path().join("a.xmp"), b"marks").expect("write sidecar");
    let jpeg = dir.path().join("IMG_0001.jpg");
    std::fs::write(&jpeg, b"jpeg").expect("write neighbor");
    let raw_entry = || BatchRenameEntry {
        path: raw.to_string_lossy().to_string(),
        new_name: "IMG_0001.nef".to_string(),
        expected: None,
    };

    let refused = batch_rename(vec![raw_entry()])
        .await
        .expect("the command must return results, not an error as a whole");
    assert!(
        refused.iter().all(|r| !r.success),
        "a neighbor that stays must refuse the batch"
    );
    assert!(raw.exists(), "the source must stay in place");
    assert!(!dir.path().join("IMG_0001.xmp").exists());

    let results = batch_rename(vec![
        raw_entry(),
        BatchRenameEntry {
            path: jpeg.to_string_lossy().to_string(),
            new_name: "b.jpg".to_string(),
            expected: None,
        },
    ])
    .await
    .expect("the command must return results, not an error as a whole");

    assert!(
        results.iter().all(|r| r.success),
        "a neighbor leaving in the same batch must not refuse it: {:?}",
        results.iter().map(|r| r.error.clone()).collect::<Vec<_>>()
    );
    assert_eq!(
        std::fs::read(dir.path().join("IMG_0001.xmp")).expect("read moved sidecar"),
        b"marks"
    );
    assert!(dir.path().join("b.jpg").exists());
}

#[tokio::test]
async fn duplicate_skips_a_number_whose_stem_another_image_has() {
    use rinva_lib::commands::file_ops::duplicate_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("IMG_0001.nef");
    std::fs::write(&source, b"raw bytes").expect("write source");
    std::fs::write(dir.path().join("IMG_0001.xmp"), b"marks").expect("write sidecar");
    std::fs::write(dir.path().join("IMG_0001 (2).jpg"), b"jpeg").expect("write neighbor");

    let copy = duplicate_file(source.to_string_lossy().to_string())
        .await
        .expect("duplicate")
        .path;

    assert!(copy.ends_with("IMG_0001 (3).nef"), "got: {copy}");
    assert_eq!(
        std::fs::read(dir.path().join("IMG_0001 (3).xmp")).expect("read copied sidecar"),
        b"marks"
    );
    assert!(!dir.path().join("IMG_0001 (2).nef").exists());
    assert!(!dir.path().join("IMG_0001 (2).xmp").exists());
}

#[tokio::test]
async fn numbered_names_skip_an_orphaned_sidecar() {
    use rinva_lib::commands::file_ops::{duplicate_file, suggest_free_name};

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    let orphan = dir.path().join("photo (2).png.xmp");
    std::fs::write(&orphan, b"orphaned marks").expect("write orphaned sidecar");

    let suggested = suggest_free_name(source.to_string_lossy().to_string())
        .await
        .expect("suggest");
    assert_eq!(suggested, "photo (3).png");

    let copy = duplicate_file(source.to_string_lossy().to_string())
        .await
        .expect("duplicate")
        .path;
    assert!(copy.ends_with("photo (3).png"), "got: {copy}");
    assert_eq!(
        std::fs::read(&orphan).expect("re-read orphaned sidecar"),
        b"orphaned marks"
    );
}

/// Only provable garbage is removed: derived bytes of a dead process that nobody holds open.
/// A rename-swap neighbor holds the user's own file and stays.
#[cfg(windows)]
#[test]
fn only_abandoned_scratch_temp_siblings_are_swept() {
    use rinva_lib::atomic_write::sweep_abandoned_temp_siblings;

    let mut finished = std::process::Command::new("cmd")
        .args(["/C", "exit 0"])
        .spawn()
        .expect("spawn short-lived process");
    let dead = finished.id();
    finished.wait().expect("wait short-lived process");
    let alive = std::process::id();

    let dir = tempfile::tempdir().expect("tempdir");
    let abandoned = [
        format!(".photo.png.rinva_tmp{dead}_d3"),
        format!(".photo.rinva_tmp{dead}_d4.jpg"),
    ];
    let kept = [
        format!(".photo.png.rinva_tmp{dead}_5"),
        format!(".photo.png.rinva_tmp{alive}_d6"),
        format!(".photo.png.rinva_tmp{dead}_d7"),
        format!(".photo.rinva_tmp{dead}_d8.jpg.backup.png"),
        format!(".photo.png.rinva_tmp{dead}_d9.bak"),
    ];
    for name in abandoned.iter().chain(&kept) {
        std::fs::write(dir.path().join(name), b"bytes").expect("write leftover");
    }
    let _held = std::fs::File::open(dir.path().join(&kept[2])).expect("hold leftover");

    let removed = sweep_abandoned_temp_siblings(dir.path());

    assert_eq!(removed, abandoned.len());
    let mut left = tmp_leftovers(dir.path());
    left.sort();
    let mut expected = kept.to_vec();
    expected.sort();
    assert_eq!(left, expected);
}

/// Arbitrary ICC profile content; the encoder and decoder only carry it.
const SAMPLE_ICC: &[u8] = b"rinva test icc profile";

fn orientation_exif(tag: u16) -> Vec<u8> {
    let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
    exif.extend_from_slice(&1u16.to_le_bytes());
    exif.extend_from_slice(&0x0112u16.to_le_bytes());
    exif.extend_from_slice(&3u16.to_le_bytes());
    exif.extend_from_slice(&1u32.to_le_bytes());
    exif.extend_from_slice(&tag.to_le_bytes());
    exif.extend_from_slice(&[0, 0]);
    exif.extend_from_slice(&0u32.to_le_bytes());
    exif
}

/// A 40×20 JPEG with orientation 6 (shown as 20×40) and an ICC profile.
fn oriented_jpeg(path: &Path) {
    use image::ImageEncoder;

    let file = std::fs::File::create(path).expect("create source");
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(file, 95);
    encoder
        .set_icc_profile(SAMPLE_ICC.to_vec())
        .expect("set icc");
    encoder
        .set_exif_metadata(orientation_exif(6))
        .expect("set exif");
    let frame = image::RgbImage::from_fn(40, 20, |x, _| image::Rgb([(x * 6) as u8, 0, 0]));
    encoder
        .write_image(frame.as_raw(), 40, 20, image::ExtendedColorType::Rgb8)
        .expect("encode source");
}

fn decoded_facts(path: &Path) -> ((u32, u32), Option<Vec<u8>>, image::metadata::Orientation) {
    use image::ImageDecoder;

    let mut decoder = image::ImageReader::open(path)
        .expect("open result")
        .with_guessed_format()
        .expect("guess format")
        .into_decoder()
        .expect("decoder");
    let orientation = decoder.orientation().expect("orientation");
    let icc = decoder.icc_profile().expect("icc");
    (decoder.dimensions(), icc, orientation)
}

/// Dialog sizes refer to the displayed frame: a 10×20 box on an image shown as 20×40 gives
/// 10×20 with the rotation baked into the pixels.
#[tokio::test]
async fn resizing_in_place_keeps_metadata_and_the_visible_orientation() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::marks::{self, Marks};

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.jpg");
    oriented_jpeg(&path);
    let path_text = path.to_string_lossy().to_string();
    let rated = Marks {
        rating: 5,
        label: Some("Red".to_string()),
    };
    marks::write(&path_text, &rated).expect("write marks");

    resize_image(
        path_text.clone(),
        path_text.clone(),
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 10,
            height: 20,
        },
        None,
    )
    .await
    .expect("resize");

    let (dimensions, icc, orientation) = decoded_facts(&path);
    assert_eq!(dimensions, (10, 20));
    assert_eq!(orientation, image::metadata::Orientation::NoTransforms);
    assert_eq!(icc.as_deref(), Some(SAMPLE_ICC));
    assert_eq!(marks::read(&path_text), rated);
    assert!(tmp_leftovers(dir.path()).is_empty());
}

#[tokio::test]
async fn cropping_a_jpeg_named_as_a_png_keeps_its_orientation_and_profile() {
    use rinva_lib::commands::image::crop_image;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    oriented_jpeg(&path);
    let path_text = path.to_string_lossy().to_string();

    crop_image(
        path_text.clone(),
        0,
        10,
        20,
        30,
        0,
        false,
        false,
        false,
        Some(path_text),
        None,
        None,
    )
    .await
    .expect("crop");

    let (dimensions, icc, orientation) = decoded_facts(&path);
    assert_eq!(dimensions, (20, 30));
    assert_eq!(orientation, image::metadata::Orientation::NoTransforms);
    assert_eq!(icc.as_deref(), Some(SAMPLE_ICC));
}

/// The profile outweighs the pixels of the page: a tag read capped at the pixel bytes loses it.
#[tokio::test]
async fn resizing_a_small_tiff_in_place_keeps_its_profile() {
    use rinva_lib::commands::file_ops::resize_image;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("small.tiff");
    let profile = SAMPLE_ICC.repeat(16);
    {
        let file = std::fs::File::create(&path).expect("create source");
        let mut encoder = tiff::encoder::TiffEncoder::new(file).expect("tiff encoder");
        let mut page = encoder
            .new_image::<tiff::encoder::colortype::RGB8>(4, 4)
            .expect("tiff page");
        page.encoder()
            .write_tag(tiff::tags::Tag::IccProfile, profile.as_slice())
            .expect("write profile");
        page.write_data(&[90u8; 4 * 4 * 3]).expect("write pixels");
    }
    let path_text = path.to_string_lossy().to_string();

    resize_image(
        path_text.clone(),
        path_text,
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 2,
            height: 2,
        },
        None,
    )
    .await
    .expect("resize");

    let mut decoder = tiff::decoder::Decoder::new(std::io::BufReader::new(
        std::fs::File::open(&path).expect("open result"),
    ))
    .expect("tiff decoder");
    assert_eq!(decoder.dimensions().expect("dimensions"), (2, 2));
    assert_eq!(
        decoder
            .get_tag_u8_vec(tiff::tags::Tag::IccProfile)
            .expect("profile"),
        profile
    );
}

/// Size, resolution along each axis and compression of a single-page TIFF.
fn tiff_page_facts(
    path: &Path,
) -> (
    (u32, u32),
    [Option<tiff::decoder::ifd::Value>; 3],
    Option<tiff::decoder::ifd::Value>,
) {
    use tiff::tags::Tag;

    let mut decoder = tiff::decoder::Decoder::new(std::io::BufReader::new(
        std::fs::File::open(path).expect("open result"),
    ))
    .expect("tiff decoder");
    let mut tag = |tag| decoder.find_tag(tag).expect("read tag");
    let resolution = [
        tag(Tag::XResolution),
        tag(Tag::YResolution),
        tag(Tag::ResolutionUnit),
    ];
    let compression = tag(Tag::Compression);
    (
        decoder.dimensions().expect("dimensions"),
        resolution,
        compression,
    )
}

/// A 6×4 page at the 204 by 98 dots per inch of a standard fax, denser across than down.
fn write_fax_tiff(path: &Path) {
    let file = std::fs::File::create(path).expect("create source");
    let mut encoder = tiff::encoder::TiffEncoder::new(file).expect("tiff encoder");
    let mut page = encoder
        .new_image::<tiff::encoder::colortype::RGB8>(6, 4)
        .expect("tiff page");
    page.x_resolution(tiff::encoder::Rational { n: 204, d: 1 });
    page.y_resolution(tiff::encoder::Rational { n: 98, d: 1 });
    page.resolution_unit(tiff::tags::ResolutionUnit::Inch);
    page.write_data(&[90u8; 6 * 4 * 3]).expect("write pixels");
}

/// A quarter turn swaps the axes of a fax's resolution, a resize keeps the values, and the page
/// is written with Deflate.
#[tokio::test]
async fn rewriting_a_tiff_keeps_its_resolution_along_the_turned_axes() {
    use rinva_lib::commands::file_ops::resize_image;
    use tiff::decoder::ifd::Value;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("fax.tiff");
    write_fax_tiff(&path);
    let path_text = path.to_string_lossy().to_string();
    let turned_resolution = [
        Some(Value::Rational(98, 1)),
        Some(Value::Rational(204, 1)),
        Some(Value::Short(2)),
    ];
    let deflate = Some(Value::Short(8));

    save_image_as(
        path_text.clone(),
        path_text.clone(),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("turn");
    assert_eq!(
        tiff_page_facts(&path),
        ((4, 6), turned_resolution.clone(), deflate.clone())
    );

    resize_image(
        path_text.clone(),
        path_text,
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 2,
            height: 3,
        },
        None,
    )
    .await
    .expect("resize");
    assert_eq!(tiff_page_facts(&path), ((2, 3), turned_resolution, deflate));
}

/// A source without a resolution gives 72 dots per inch, not the bare 1/1 that the Windows codec
/// reads as 1 dpi.
#[tokio::test]
async fn a_tiff_from_a_source_without_a_resolution_says_72_dpi() {
    use tiff::decoder::ifd::Value;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("plain.png");
    image::RgbImage::from_pixel(4, 2, image::Rgb([9, 8, 7]))
        .save(&source)
        .expect("write source");
    let dest = dir.path().join("plain.tiff");

    convert_image_cancellable(
        ConvertOptions {
            format: "tiff".to_string(),
            ..convert_options(&source, &dest, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");

    assert_eq!(
        tiff_page_facts(&dest).1,
        [
            Some(Value::Rational(72, 1)),
            Some(Value::Rational(72, 1)),
            Some(Value::Short(2)),
        ]
    );
}

/// The density a file stores, in its container's own fields: the JFIF header of a JPEG, `pHYs` of
/// a PNG (per meter), EXIF of a WebP and the tags of a TIFF.
fn stored_density(path: &Path) -> String {
    let bytes = std::fs::read(path).expect("read result");
    match path.extension().and_then(|ext| ext.to_str()) {
        Some("jpg") => {
            let at = bytes
                .windows(5)
                .position(|window| window == b"JFIF\0")
                .expect("JFIF header");
            let number = |at: usize| u16::from_be_bytes([bytes[at], bytes[at + 1]]);
            format!(
                "JFIF unit {} {}x{}",
                bytes[at + 7],
                number(at + 8),
                number(at + 10)
            )
        }
        Some("png") => {
            let reader = png::Decoder::new(std::io::Cursor::new(bytes))
                .read_info()
                .expect("read png");
            let dims = reader.info().pixel_dims.expect("pHYs chunk");
            format!("pHYs {:?} {}x{}", dims.unit, dims.xppu, dims.yppu)
        }
        Some("webp") => {
            let exif = exif::Reader::new()
                .read_from_container(&mut std::io::Cursor::new(bytes))
                .expect("read exif");
            let field = |tag| {
                exif.get_field(tag, exif::In::PRIMARY)
                    .map(|field| field.display_value().to_string())
                    .expect("density field")
            };
            format!(
                "EXIF unit {} {}x{}",
                field(exif::Tag::ResolutionUnit),
                field(exif::Tag::XResolution),
                field(exif::Tag::YResolution)
            )
        }
        _ => format!("TIFF {:?}", tiff_page_facts(path).1),
    }
}

/// A fax converted into each container keeps its density, and converting the result back to TIFF
/// restores it: whole densities exactly, the PNG one to within its whole pixels per meter.
#[tokio::test]
async fn conversion_carries_the_resolution_between_formats() {
    let dir = tempfile::tempdir().expect("tempdir");
    let fax = dir.path().join("fax.tiff");
    write_fax_tiff(&fax);

    let mut stored = Vec::new();
    for format in ["jpg", "png", "webp"] {
        let converted = dir.path().join(format!("fax.{format}"));
        convert_image_cancellable(
            ConvertOptions {
                format: format.to_string(),
                ..convert_options(&fax, &converted, ExistingDestination::Refuse)
            },
            Default::default(),
        )
        .await
        .expect("convert");
        let back = dir.path().join(format!("from_{format}.tiff"));
        convert_image_cancellable(
            ConvertOptions {
                format: "tiff".to_string(),
                ..convert_options(&converted, &back, ExistingDestination::Refuse)
            },
            Default::default(),
        )
        .await
        .expect("convert back");
        stored.push(stored_density(&converted));
        stored.push(stored_density(&back));
    }

    assert_eq!(
        stored,
        [
            "JFIF unit 1 204x98",
            "TIFF [Some(Rational(204, 1)), Some(Rational(98, 1)), Some(Short(2))]",
            "pHYs Meter 8031x3858",
            "TIFF [Some(Rational(1019937, 5000)), Some(Rational(489966, 5000)), Some(Short(2))]",
            "EXIF unit inch 204x98",
            "TIFF [Some(Rational(204, 1)), Some(Rational(98, 1)), Some(Short(2))]",
        ]
    );
}

#[tokio::test]
async fn a_chosen_tiff_page_keeps_its_density_in_both_dialogs() {
    let dir = tempfile::tempdir().expect("tempdir");
    let fax = dir.path().join("fax.tiff");
    write_fax_tiff(&fax);
    let converted = dir.path().join("converted.jpg");
    let saved = dir.path().join("saved.jpg");

    convert_image_cancellable(
        ConvertOptions {
            format: "jpg".to_string(),
            frame: Some(0),
            ..convert_options(&fax, &converted, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");
    save_image_as(
        fax.to_string_lossy().to_string(),
        saved.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        0,
        false,
        false,
        false,
        Some(0),
    )
    .await
    .expect("save as");

    assert_eq!(
        [stored_density(&converted), stored_density(&saved)],
        ["JFIF unit 1 204x98", "JFIF unit 1 204x98"]
    );
}

/// A quarter turn that rewrites the pixels swaps the density axes of a JPEG and a PNG.
#[tokio::test]
async fn turning_a_jpeg_or_a_png_swaps_its_density_axes() {
    use image::ImageEncoder;
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::utils::ShownFrame;

    let dir = tempfile::tempdir().expect("tempdir");
    let frame = image::RgbImage::from_pixel(6, 4, image::Rgb([90, 60, 30]));
    let jpeg = dir.path().join("scan.jpg");
    let mut encoder =
        image::codecs::jpeg::JpegEncoder::new(std::fs::File::create(&jpeg).expect("create jpeg"));
    encoder.set_pixel_density(image::codecs::jpeg::PixelDensity {
        density: (300, 150),
        unit: image::codecs::jpeg::PixelDensityUnit::Inches,
    });
    encoder
        .write_image(frame.as_raw(), 6, 4, image::ExtendedColorType::Rgb8)
        .expect("encode jpeg");
    let png = dir.path().join("scan.png");
    {
        let file = std::fs::File::create(&png).expect("create png");
        let mut encoder = png::Encoder::new(file, 6, 4);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_pixel_dims(Some(png::PixelDimensions {
            xppu: 11811,
            yppu: 5906,
            unit: png::Unit::Meter,
        }));
        let mut writer = encoder.write_header().expect("png header");
        writer.write_image_data(frame.as_raw()).expect("png data");
    }

    // A JPEG turned by `save_image_as` only changes its orientation tag, so it is resized.
    let jpeg_text = jpeg.to_string_lossy().to_string();
    resize_image(
        jpeg_text.clone(),
        jpeg_text,
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 2,
            height: 3,
        },
        Some(ShownFrame {
            rotation: 90,
            ..ShownFrame::default()
        }),
    )
    .await
    .expect("turn jpeg");
    let png_text = png.to_string_lossy().to_string();
    save_image_as(
        png_text.clone(),
        png_text,
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("turn png");

    assert_eq!(
        [stored_density(&jpeg), stored_density(&png)],
        ["JFIF unit 1 150x300", "pHYs Meter 5906x11811"]
    );
}

/// Pixels twice as dense across as down, without a unit: only the aspect is known.
#[tokio::test]
async fn a_pixel_aspect_without_a_unit_survives_a_png_and_a_jpeg() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("fax.png");
    {
        let file = std::fs::File::create(&source).expect("create png");
        let mut encoder = png::Encoder::new(file, 6, 4);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_pixel_dims(Some(png::PixelDimensions {
            xppu: 2,
            yppu: 1,
            unit: png::Unit::Unspecified,
        }));
        let mut writer = encoder.write_header().expect("png header");
        writer.write_image_data(&[90; 6 * 4 * 3]).expect("png data");
    }
    let jpeg = dir.path().join("fax.jpg");
    let back = dir.path().join("back.png");

    for (from, to, format) in [(&source, &jpeg, "jpg"), (&jpeg, &back, "png")] {
        convert_image_cancellable(
            ConvertOptions {
                format: format.to_string(),
                ..convert_options(from, to, ExistingDestination::Refuse)
            },
            Default::default(),
        )
        .await
        .expect("convert");
    }

    assert_eq!(
        [stored_density(&jpeg), stored_density(&back)],
        ["JFIF unit 0 2x1", "pHYs Unspecified 2x1"]
    );
}

/// The JFIF header of an encoder that knows no density says 1:1 without a unit.
#[tokio::test]
async fn a_square_jfif_placeholder_leaves_the_density_to_exif() {
    use little_exif::exif_tag::ExifTag;
    use little_exif::rational::uR64;

    let fraction = |nominator| {
        vec![uR64 {
            nominator,
            denominator: 1,
        }]
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("scan.jpg");
    image::RgbImage::from_pixel(6, 4, image::Rgb([90, 60, 30]))
        .save(&source)
        .expect("write sample");
    let mut tags = little_exif::metadata::Metadata::new();
    tags.set_tag(ExifTag::XResolution(fraction(300)));
    tags.set_tag(ExifTag::YResolution(fraction(150)));
    tags.set_tag(ExifTag::ResolutionUnit(vec![2]));
    tags.write_to_file(&source).expect("write exif");
    assert_eq!(stored_density(&source), "JFIF unit 0 1x1");
    let converted = dir.path().join("converted.jpg");

    convert_image_cancellable(
        ConvertOptions {
            format: "jpg".to_string(),
            ..convert_options(&source, &converted, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");

    assert_eq!(stored_density(&converted), "JFIF unit 1 300x150");
}

/// Turns the `eXIf` chunk of a PNG into the text chunk other programs store EXIF in.
fn move_exif_into_a_text_chunk(path: &Path) {
    let png = std::fs::read(path).expect("read png");
    let kind_at = png
        .windows(4)
        .position(|window| window == b"eXIf")
        .expect("eXIf chunk");
    let length = png[kind_at - 4..kind_at].try_into().expect("length");
    let data_end = kind_at + 4 + u32::from_be_bytes(length) as usize;

    let exif = [b"Exif\0\0", &png[kind_at + 4..data_end]].concat();
    let hex: String = exif.iter().map(|byte| format!("{byte:02x}")).collect();
    let text = format!("\nexif\n{:8}\n{hex}\n", exif.len());
    let chunk = [
        b"zTXtRaw profile type exif\0\0".as_slice(),
        &miniz_oxide::deflate::compress_to_vec_zlib(text.as_bytes(), 6),
    ]
    .concat();

    let moved = [
        &png[..kind_at - 4],
        &u32::try_from(chunk.len() - 4)
            .expect("length")
            .to_be_bytes(),
        &chunk,
        &crc32fast::hash(&chunk).to_be_bytes(),
        &png[data_end + 4..],
    ]
    .concat();
    std::fs::write(path, moved).expect("write png");
}

/// The decoder does not report EXIF of a text chunk. Its orientation turns nothing in the viewer,
/// so it must not turn the result either.
#[tokio::test]
async fn resizing_a_png_keeps_the_date_and_coordinates_from_either_exif_chunk() {
    for (in_text_chunk, expected) in [(false, (2, 3)), (true, (3, 2))] {
        resize_a_turned_png(in_text_chunk, expected).await;
    }
}

async fn resize_a_turned_png(in_text_chunk: bool, expected: (u32, u32)) {
    use little_exif::exif_tag::ExifTag;
    use rinva_lib::commands::exif::{read_sync, set_exif};
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::models::{ExifWriteData, FieldEdit, GpsCoords};

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    image::RgbImage::from_pixel(6, 4, image::Rgb([90, 60, 30]))
        .save(&source)
        .expect("write sample");
    let mut tags = little_exif::metadata::Metadata::new();
    tags.set_tag(ExifTag::Orientation(vec![6]));
    tags.write_to_file(&source).expect("write exif");
    let path = source.to_string_lossy().to_string();
    set_exif(
        path.clone(),
        ExifWriteData {
            date_taken: FieldEdit::Set("2024:01:15 10:30:00".to_string()),
            gps: FieldEdit::Set(GpsCoords {
                latitude: 10.0,
                longitude: 20.0,
                altitude: None,
            }),
        },
    )
    .await
    .expect("write exif");
    if in_text_chunk {
        move_exif_into_a_text_chunk(&source);
    }

    resize_image(
        path.clone(),
        path.clone(),
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 3,
            height: 3,
        },
        None,
    )
    .await
    .expect("resize");

    let (dimensions, _, orientation) = decoded_facts(&source);
    assert_eq!(dimensions, expected);
    assert_eq!(orientation, image::metadata::Orientation::NoTransforms);
    let exif = read_sync(&path).expect("exif");
    assert_eq!(exif.date_taken.as_deref(), Some("2024:01:15 10:30:00"));
    let gps = exif.gps.expect("coordinates");
    assert!((gps.latitude - 10.0).abs() < 1e-6);
    assert!((gps.longitude - 20.0).abs() < 1e-6);
}

/// An XMP packet larger than a JPEG segment is stored as main and extended parts; the decoder
/// returns only the main one.
#[tokio::test]
async fn resizing_in_place_keeps_an_extended_xmp_packet() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::file_edit::FileEdit;
    use rinva_lib::marks::{self, Marks};
    use rinva_lib::xmp::{self, Property, Value};

    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.jpg");
    oriented_jpeg(&path);
    let path_text = path.to_string_lossy().to_string();
    let keywords: Vec<String> = (0..6000).map(|index| format!("keyword {index}")).collect();
    let packet = xmp::new_packet(&[(SUBJECT, Some(Value::Bag(keywords.clone())))]);
    assert!(packet.len() > 2 * 65536);
    xmp::write_packet(&FileEdit::begin(&path_text), Some(&packet)).expect("write packet");
    let rated = Marks {
        rating: 4,
        label: None,
    };
    marks::write(&path_text, &rated).expect("write marks");

    resize_image(
        path_text.clone(),
        path_text.clone(),
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 10,
            height: 20,
        },
        None,
    )
    .await
    .expect("resize");

    let packet = xmp::read_packet(&path_text).expect("read packet");
    assert_eq!(xmp::parse(&packet).list(SUBJECT), keywords.as_slice());
    assert_eq!(marks::read(&path_text), rated);
}

/// The source's sidecar does not apply to a result under another name, so its packet goes inside.
#[tokio::test]
async fn resizing_into_a_new_file_keeps_the_rating_and_captions_of_a_sidecar() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::{marks, metadata};

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.jpg");
    oriented_jpeg(&path);
    std::fs::write(
        dir.path().join("photo.jpg.xmp"),
        "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\">\
<xmp:Rating>4</xmp:Rating>\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Закат</rdf:li></rdf:Alt></dc:title>\
</rdf:Description></rdf:RDF></x:xmpmeta>",
    )
    .expect("write sidecar");
    let small = dir.path().join("small.jpg").to_string_lossy().to_string();

    resize_image(
        path.to_string_lossy().to_string(),
        small.clone(),
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 10,
            height: 20,
        },
        None,
    )
    .await
    .expect("resize");

    assert_eq!(marks::read(&small).rating, 4);
    assert_eq!(metadata::read(&small).title, "Закат");
}

/// Adds an XMP `iTXt` chunk with `prefix` (compression flag, method, language, translated
/// keyword) before `IEND`, after the pixels.
fn append_png_packet(path: &Path, prefix: &[u8], text: &[u8]) {
    let mut bytes = std::fs::read(path).expect("read png");
    let iend = bytes.len() - 12;
    let mut data = b"iTXtXML:com.adobe.xmp\0".to_vec();
    data.extend_from_slice(prefix);
    data.extend_from_slice(text);
    let length = u32::try_from(data.len() - 4).expect("chunk length");
    let mut chunk = length.to_be_bytes().to_vec();
    chunk.extend_from_slice(&data);
    chunk.extend_from_slice(&crc32fast::hash(&data).to_be_bytes());
    bytes.splice(iend..iend, chunk);
    std::fs::write(path, bytes).expect("write png");
}

/// Decoders stop reading metadata at the first `IDAT`, and other programs put the packet after it.
#[tokio::test]
async fn resizing_in_place_keeps_an_xmp_packet_after_the_pixels() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::xmp::{self, Property, Value};

    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    write_source(&path);
    let keywords = vec!["sea".to_string(), "sunset".to_string()];
    let packet = xmp::new_packet(&[(SUBJECT, Some(Value::Bag(keywords.clone())))]);
    append_png_packet(&path, &[0, 0, 0, 0], packet.as_bytes());
    let path_text = path.to_string_lossy().to_string();

    resize_image(
        path_text.clone(),
        path_text.clone(),
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 8,
            height: 8,
        },
        None,
    )
    .await
    .expect("resize");

    let packet = xmp::read_packet(&path_text).expect("read packet");
    assert_eq!(xmp::parse(&packet).list(SUBJECT), keywords.as_slice());
}

#[test]
fn a_caption_edit_keeps_the_keywords_of_an_xmp_packet_after_the_pixels() {
    use rinva_lib::metadata::{self, ListEdit, MetadataPatch};
    use rinva_lib::xmp::{self, Property, Value};

    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    write_source(&path);
    let packet = xmp::new_packet(&[(SUBJECT, Some(Value::Bag(vec!["sea".to_string()])))]);
    append_png_packet(&path, &[0, 0, 0, 0], packet.as_bytes());
    let path_text = path.to_string_lossy().to_string();

    metadata::update(
        &path_text,
        &MetadataPatch {
            keywords: Some(ListEdit {
                add: vec!["evening".to_string()],
                remove: Vec::new(),
            }),
            ..MetadataPatch::default()
        },
    )
    .expect("add a keyword");

    assert_eq!(metadata::read(&path_text).keywords, ["sea", "evening"]);
}

/// The writer drops every packet it recognizes, so a packet it cannot carry would be erased.
#[tokio::test]
async fn pixel_writes_over_a_file_whose_xmp_cannot_be_carried_are_refused() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::error::ErrorCode;
    use rinva_lib::file_edit::FileEdit;
    use rinva_lib::marks::{self, Marks};
    use rinva_lib::xmp::{self, Property, Value};

    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let compressed = dir.path().join("compressed.png");
    write_source(&compressed);
    append_png_packet(&compressed, &[1, 0, 0, 0], b"x\x9c\x03\x00");
    // Its extended part is over the read limit, so only the main part could be carried.
    let extended = dir.path().join("extended.jpg");
    oriented_jpeg(&extended);
    let keywords: Vec<String> = (0..60_000)
        .map(|index| format!("keyword {index}"))
        .collect();
    let packet = xmp::new_packet(&[(SUBJECT, Some(Value::Bag(keywords)))]);
    assert!(packet.len() > 1024 * 1024);
    xmp::write_packet(&FileEdit::begin(&extended.to_string_lossy()), Some(&packet))
        .expect("write packet");

    for path in [&compressed, &extended] {
        let before = std::fs::read(path).expect("read source");
        let path_text = path.to_string_lossy().to_string();

        let error = resize_image(
            path_text.clone(),
            path_text.clone(),
            ExistingDestination::Overwrite,
            ResizeTarget::Fit {
                width: 8,
                height: 8,
            },
            None,
        )
        .await
        .expect_err("a packet that cannot be carried must not be erased");
        let rated = Marks {
            rating: 5,
            label: None,
        };
        let rating = marks::write(&path_text, &rated).expect_err("nor erased by a rating");

        assert_eq!(error.code(), ErrorCode::ExifReadFailed, "{path_text}");
        assert_eq!(rating.code(), ErrorCode::ExifReadFailed, "{path_text}");
        assert_eq!(std::fs::read(path).expect("re-read source"), before);

        let copy = dir.path().join("copy.png");
        resize_image(
            path_text,
            copy.to_string_lossy().to_string(),
            ExistingDestination::Refuse,
            ResizeTarget::Fit {
                width: 8,
                height: 8,
            },
            None,
        )
        .await
        .expect("a new file may go without the packet");
        std::fs::remove_file(&copy).expect("remove copy");
    }
}

#[tokio::test]
async fn a_conversion_with_a_packet_too_large_to_read_back_is_refused() {
    use rinva_lib::error::ErrorCode;
    use rinva_lib::xmp::{self, Property, Value};

    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.tif");
    write_source(&source);
    let keywords = (0..60_000)
        .map(|index| format!("keyword {index}"))
        .collect();
    let packet = xmp::new_packet(&[(SUBJECT, Some(Value::Bag(keywords)))]);
    assert!(packet.len() > 1024 * 1024);
    std::fs::write(dir.path().join("photo.tif.xmp"), packet).expect("write sidecar");

    for format in ["png", "jpg"] {
        let dest = dir.path().join(format!("result.{format}"));
        std::fs::write(&dest, b"previous").expect("write destination");

        let error = convert_image_cancellable(
            ConvertOptions {
                format: format.to_string(),
                ..convert_options(&source, &dest, ExistingDestination::Overwrite)
            },
            Default::default(),
        )
        .await
        .expect_err("the packet would be lost to the readers");

        assert_eq!(error.code(), ErrorCode::ExifWriteFailed, "{format}");
        assert_eq!(std::fs::read(&dest).expect("read destination"), b"previous");
    }
    assert_eq!(std::fs::read_dir(dir.path()).expect("list dir").count(), 4);
}

/// The orientation tag is not carried over; it would rotate the rotated frame twice.
#[tokio::test]
async fn conversion_writes_the_visible_frame_with_its_profile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    oriented_jpeg(&source);
    let dest = dir.path().join("photo.png");

    convert_image_cancellable(
        convert_options(&source, &dest, ExistingDestination::Refuse),
        Default::default(),
    )
    .await
    .expect("convert");

    let (dimensions, icc, orientation) = decoded_facts(&dest);
    assert_eq!(dimensions, (20, 40));
    assert_eq!(orientation, image::metadata::Orientation::NoTransforms);
    assert_eq!(icc.as_deref(), Some(SAMPLE_ICC));
}

#[tokio::test]
async fn conversion_to_jpeg_keeps_the_profile_and_the_rating() {
    use rinva_lib::marks::{self, Marks};

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    oriented_jpeg(&source);
    let rated = Marks {
        rating: 3,
        label: Some("Blue".to_string()),
    };
    marks::write(&source.to_string_lossy(), &rated).expect("write marks");
    let dest = dir.path().join("photo_converted.jpg");

    convert_image_cancellable(
        ConvertOptions {
            format: "jpg".to_string(),
            ..convert_options(&source, &dest, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");

    let (dimensions, icc, orientation) = decoded_facts(&dest);
    assert_eq!(dimensions, (20, 40));
    assert_eq!(orientation, image::metadata::Orientation::NoTransforms);
    assert_eq!(icc.as_deref(), Some(SAMPLE_ICC));
    assert_eq!(marks::read(&dest.to_string_lossy()), rated);
}

/// Lossy conversion and a lossless save both write the WebP with the source's profile, EXIF
/// without the rotation the pixels took, and XMP.
#[tokio::test]
async fn writing_webp_keeps_the_profile_the_date_and_the_title() {
    use rinva_lib::date_taken;
    use rinva_lib::file_edit::FileEdit;
    use rinva_lib::xmp::{self, Property, Value};

    const TITLE: Property = Property {
        qname: "dc:title",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    oriented_jpeg(&source);
    let source_text = source.to_string_lossy().to_string();
    let taken = date_taken::parse_exif("2021:02:03 04:05:06").expect("date");
    date_taken::write(&source_text, taken).expect("write date");
    let packet = xmp::new_packet(&[(TITLE, Some(Value::LangAlt("Pier".to_string())))]);
    xmp::write_packet(&FileEdit::begin(&source_text), Some(&packet)).expect("write packet");

    let converted = dir.path().join("converted.webp");
    convert_image_cancellable(
        ConvertOptions {
            format: "webp".to_string(),
            ..convert_options(&source, &converted, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");
    let saved = dir.path().join("saved.webp");
    save_image_as(
        source_text,
        saved.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        0,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("save as");

    for result in [&converted, &saved] {
        let result_text = result.to_string_lossy().to_string();
        let (dimensions, icc, orientation) = decoded_facts(result);
        assert_eq!(dimensions, (20, 40), "{result_text}");
        assert_eq!(
            orientation,
            image::metadata::Orientation::NoTransforms,
            "{result_text}"
        );
        assert_eq!(icc.as_deref(), Some(SAMPLE_ICC), "{result_text}");
        assert_eq!(date_taken::read(&result_text), Some(taken), "{result_text}");
        let embedded = webpx::get_xmp(&std::fs::read(result).expect("read result"))
            .expect("read chunk")
            .expect("XMP chunk");
        let embedded = String::from_utf8(embedded).expect("UTF-8 packet");
        assert_eq!(
            xmp::parse(&embedded).text(TITLE),
            Some("Pier"),
            "{result_text}"
        );
    }
}

/// A 6×4 lossless JPEG XL codestream of one color, encoded by libjxl.
const JXL_CODESTREAM: &[u8] = &[
    0xFF, 0x0A, 0x18, 0x40, 0x10, 0x09, 0x08, 0x04, 0x01, 0x00, 0x54, 0x00, 0x4B, 0x18, 0x8B, 0x15,
    0xC2, 0x41, 0xC2, 0xE1, 0x01, 0x9C, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x4C, 0x00, 0x00,
    0x00,
];

fn jxl_box(kind: &[u8; 4], content: &[u8]) -> Vec<u8> {
    let mut bytes = u32::try_from(content.len() + 8)
        .expect("box length")
        .to_be_bytes()
        .to_vec();
    bytes.extend_from_slice(kind);
    bytes.extend_from_slice(content);
    bytes
}

/// A JPEG XL container with `exif` (a TIFF block) and `packet` in their boxes before the
/// codestream.
fn jxl_with_metadata(path: &Path, exif: &[u8], packet: &str) {
    let mut file = jxl_box(b"JXL ", &[0x0D, 0x0A, 0x87, 0x0A]);
    file.extend(jxl_box(b"ftyp", b"jxl \0\0\0\0jxl "));
    let mut exif_box = 0u32.to_be_bytes().to_vec();
    exif_box.extend_from_slice(exif);
    file.extend(jxl_box(b"Exif", &exif_box));
    file.extend(jxl_box(b"xml ", packet.as_bytes()));
    file.extend(jxl_box(b"jxlc", JXL_CODESTREAM));
    std::fs::write(path, file).expect("write jxl");
}

/// The codestream carries its own orientation and the decoder applies it, so the EXIF orientation
/// must neither turn the frame nor reach the result.
#[tokio::test]
async fn resizing_and_saving_a_jxl_keep_its_date_captions_and_profile() {
    use image::ImageDecoder;
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::date_taken;
    use rinva_lib::xmp::{self, Property, Value};

    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    const TIFF_ORIENTATION: Property = Property {
        qname: "tiff:Orientation",
        namespace: "http://ns.adobe.com/tiff/1.0/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let dated = dir.path().join("dated.jpg");
    oriented_jpeg(&dated);
    let taken = date_taken::parse_exif("2021:02:03 04:05:06").expect("date");
    date_taken::write(&dated.to_string_lossy(), taken).expect("write date");
    let exif = image::ImageReader::open(&dated)
        .expect("open dated")
        .into_decoder()
        .expect("decoder")
        .exif_metadata()
        .expect("read exif")
        .expect("exif present");
    let keywords = vec!["sea".to_string(), "pier".to_string()];
    let packet = xmp::new_packet(&[
        (SUBJECT, Some(Value::Bag(keywords.clone()))),
        (TIFF_ORIENTATION, Some(Value::Simple("6".to_string()))),
    ]);
    let source = dir.path().join("photo.jxl");
    jxl_with_metadata(&source, &exif, &packet);
    let source_text = source.to_string_lossy().to_string();

    let resized = dir.path().join("resized.jpg");
    resize_image(
        source_text.clone(),
        resized.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 3,
            height: 3,
        },
        None,
    )
    .await
    .expect("resize");
    let saved = dir.path().join("saved.png");
    save_image_as(
        source_text,
        saved.to_string_lossy().to_string(),
        ExistingDestination::Refuse,
        0,
        false,
        false,
        false,
        None,
    )
    .await
    .expect("save as");

    for (result, dimensions) in [(&resized, (3, 2)), (&saved, (6, 4))] {
        let result_text = result.to_string_lossy().to_string();
        let (decoded, icc, orientation) = decoded_facts(result);
        assert_eq!(decoded, dimensions, "{result_text}");
        assert_eq!(
            orientation,
            image::metadata::Orientation::NoTransforms,
            "{result_text}"
        );
        assert!(icc.is_some(), "{result_text}: the profile must be carried");
        assert_eq!(date_taken::read(&result_text), Some(taken), "{result_text}");
        let carried = xmp::parse(&xmp::read_packet(&result_text).expect("read packet"));
        assert_eq!(carried.list(SUBJECT), keywords.as_slice(), "{result_text}");
        assert_eq!(carried.text(TIFF_ORIENTATION), None, "{result_text}");
    }
}

/// The viewer reads a JPEG XL's rating from its sidecar, not from the `xml ` box, whose other
/// properties still describe the photo.
#[tokio::test]
async fn resizing_a_jxl_merges_its_sidecar_over_the_embedded_packet() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::marks;
    use rinva_lib::xmp::{self, Property, Value};

    const RATING: Property = Property {
        qname: "xmp:Rating",
        namespace: "http://ns.adobe.com/xap/1.0/",
    };
    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jxl");
    let keywords = vec!["sea".to_string(), "pier".to_string()];
    let embedded = xmp::new_packet(&[
        (RATING, Some(Value::Simple("1".to_string()))),
        (SUBJECT, Some(Value::Bag(keywords.clone()))),
    ]);
    jxl_with_metadata(&source, &[], &embedded);
    let sidecar = xmp::new_packet(&[(RATING, Some(Value::Simple("5".to_string())))]);
    std::fs::write(dir.path().join("photo.jxl.xmp"), sidecar).expect("write sidecar");
    let resized = dir.path().join("resized.jpg").to_string_lossy().to_string();

    resize_image(
        source.to_string_lossy().to_string(),
        resized.clone(),
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 3,
            height: 3,
        },
        None,
    )
    .await
    .expect("resize");

    assert_eq!(marks::read(&resized).rating, 5);
    let carried = xmp::parse(&xmp::read_packet(&resized).expect("read packet"));
    assert_eq!(carried.list(SUBJECT), keywords.as_slice());
}

/// The viewer shows a JPEG XL's own packet under its sidecar, and a field cleared in the sidecar
/// stays cleared although the file still holds it.
#[tokio::test]
async fn a_jxl_shows_its_embedded_packet_under_the_sidecar() {
    use rinva_lib::marks::{self, Marks};
    use rinva_lib::metadata::{self, ListEdit, MetadataPatch};
    use rinva_lib::xmp::{self, Property, Value};

    const RATING: Property = Property {
        qname: "xmp:Rating",
        namespace: "http://ns.adobe.com/xap/1.0/",
    };
    const SUBJECT: Property = Property {
        qname: "dc:subject",
        namespace: "http://purl.org/dc/elements/1.1/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jxl");
    let embedded = xmp::new_packet(&[
        (RATING, Some(Value::Simple("1".to_string()))),
        (SUBJECT, Some(Value::Bag(vec!["sea".to_string()]))),
    ]);
    jxl_with_metadata(&source, &[], &embedded);
    let path = source.to_string_lossy().to_string();
    let bytes = std::fs::read(&source).expect("read source");

    let rated = |rating| Marks {
        rating,
        label: None,
    };
    assert_eq!(marks::read(&path), rated(1));
    marks::write(&path, &rated(4)).expect("write marks");
    assert_eq!(marks::read(&path), rated(4));
    assert_eq!(metadata::read(&path).keywords, ["sea"]);

    metadata::update(
        &path,
        &MetadataPatch {
            keywords: Some(ListEdit {
                add: Vec::new(),
                remove: vec!["sea".to_string()],
            }),
            ..MetadataPatch::default()
        },
    )
    .expect("clear keywords");
    assert_eq!(metadata::read(&path).keywords, Vec::<String>::new());
    assert_eq!(marks::read(&path), rated(4));
    assert_eq!(std::fs::read(&source).expect("read source"), bytes);
}

/// Boxes may follow the codestream further away than the decoder reads ahead.
#[tokio::test]
async fn a_jxl_with_its_boxes_after_the_frame_shows_and_carries_them() {
    use little_exif::exif_tag::ExifTag;
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::xmp::{self, Property, Value};
    use rinva_lib::{date_taken, marks};

    const RATING: Property = Property {
        qname: "xmp:Rating",
        namespace: "http://ns.adobe.com/xap/1.0/",
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jxl");
    let mut tags = little_exif::metadata::Metadata::new();
    tags.set_tag(ExifTag::DateTimeOriginal("2021:02:03 04:05:06".to_string()));
    let mut exif_box = 0u32.to_be_bytes().to_vec();
    exif_box.extend(tags.encode().expect("encode exif"));
    let packet = xmp::new_packet(&[(RATING, Some(Value::Simple("4".to_string())))]);
    let mut file = jxl_box(b"JXL ", &[0x0D, 0x0A, 0x87, 0x0A]);
    file.extend(jxl_box(b"ftyp", b"jxl \0\0\0\0jxl "));
    file.extend(jxl_box(b"jxlc", JXL_CODESTREAM));
    file.extend(jxl_box(b"free", &[0; 20_000]));
    file.extend(jxl_box(b"xml ", packet.as_bytes()));
    file.extend(jxl_box(b"Exif", &exif_box));
    std::fs::write(&source, file).expect("write jxl");
    let resized = dir.path().join("resized.jpg").to_string_lossy().to_string();

    resize_image(
        source.to_string_lossy().to_string(),
        resized.clone(),
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 3,
            height: 3,
        },
        None,
    )
    .await
    .expect("resize");

    assert_eq!(marks::read(&source.to_string_lossy()).rating, 4);
    assert_eq!(marks::read(&resized).rating, 4);
    assert_eq!(
        date_taken::read(&resized),
        date_taken::parse_exif("2021:02:03 04:05:06")
    );
}

/// A JPEG XL keeps its density only in EXIF. A TIFF made from it gets the same values.
#[tokio::test]
async fn a_jxl_gives_its_exif_density_to_the_result() {
    use little_exif::exif_tag::ExifTag;
    use little_exif::rational::uR64;
    use tiff::decoder::ifd::Value;

    let fraction = |nominator| {
        vec![uR64 {
            nominator,
            denominator: 1,
        }]
    };
    let mut tags = little_exif::metadata::Metadata::new();
    tags.set_tag(ExifTag::XResolution(fraction(300)));
    tags.set_tag(ExifTag::YResolution(fraction(150)));
    tags.set_tag(ExifTag::ResolutionUnit(vec![2]));
    let exif = tags.encode().expect("encode exif");
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("scan.jxl");
    jxl_with_metadata(&source, &exif, "");
    let dest = dir.path().join("scan.tiff");

    convert_image_cancellable(
        ConvertOptions {
            format: "tiff".to_string(),
            ..convert_options(&source, &dest, ExistingDestination::Refuse)
        },
        Default::default(),
    )
    .await
    .expect("convert");

    assert_eq!(
        tiff_page_facts(&dest).1,
        [
            Some(Value::Rational(300, 1)),
            Some(Value::Rational(150, 1)),
            Some(Value::Short(2)),
        ]
    );
}

fn removal(source: &Path, destination: &Path, existing: ExistingDestination) -> RemovalRequest {
    RemovalRequest {
        id: 1,
        source: source.to_string_lossy().to_string(),
        previewed: None,
        destination: destination.to_string_lossy().to_string(),
        existing,
        cancel: CancelSignal::new(),
    }
}

#[tokio::test]
async fn background_removal_writes_the_visible_frame_with_its_profile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    oriented_jpeg(&source);
    let dest = dir.path().join("photo_nobg.png");

    let result = remove_background_with(
        &HeldCutOut::default(),
        removal(&source, &dest, ExistingDestination::Refuse),
        async |frame| Ok(frame.to_rgba8()),
    )
    .await
    .expect("remove background");

    let shown = result
        .data
        .strip_prefix("asset:")
        .expect("the result is an asset marker");
    assert_eq!(
        std::fs::canonicalize(shown).expect("resolve shown file"),
        std::fs::canonicalize(&dest).expect("resolve written file"),
        "the written file is the result, not a cached copy"
    );
    let (dimensions, icc, orientation) = decoded_facts(&dest);
    assert_eq!(dimensions, (20, 40));
    assert_eq!(orientation, image::metadata::Orientation::NoTransforms);
    assert_eq!(icc.as_deref(), Some(SAMPLE_ICC));
}

#[tokio::test]
async fn background_removal_reports_the_size_of_the_provider_result() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.jpg");
    oriented_jpeg(&source);
    let dest = dir.path().join("photo_nobg.png");

    let result = remove_background_with(
        &HeldCutOut::default(),
        removal(&source, &dest, ExistingDestination::Refuse),
        async |_| Ok(image::RgbaImage::new(10, 20)),
    )
    .await
    .expect("remove background");

    assert_eq!((result.width, result.height), (10, 20));
    assert_eq!(decoded_facts(&dest).0, (10, 20));
}

#[tokio::test]
async fn background_removal_of_a_source_replaced_after_its_preview_is_refused() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    let dest = dir.path().join("photo_nobg.png");
    let previewed = FileRevision::of(&source).expect("revision");
    std::fs::remove_file(&source).expect("remove source");
    image::RgbaImage::from_pixel(8, 8, image::Rgba([9, 9, 9, 255]))
        .save(&source)
        .expect("replace source");
    let asked = std::sync::atomic::AtomicBool::new(false);

    let error = remove_background_with(
        &HeldCutOut::default(),
        RemovalRequest {
            previewed: Some(previewed),
            ..removal(&source, &dest, ExistingDestination::Refuse)
        },
        async |frame| {
            asked.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(frame.to_rgba8())
        },
    )
    .await
    .expect_err("another picture than the previewed one must be refused");

    assert_eq!(error.code(), ErrorCode::FileChanged);
    assert!(!asked.load(std::sync::atomic::Ordering::Relaxed));
    assert!(!dest.exists());
}

/// A cloud request is paid, so the answer to a name conflict must not repeat it.
#[tokio::test]
async fn background_removal_asks_the_provider_once_across_a_name_conflict() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    let dest = dir.path().join("photo_nobg.png");
    let free = dir.path().join("photo_nobg (2).png");
    let requests = std::sync::atomic::AtomicUsize::new(0);
    let provider = async |frame: image::DynamicImage| {
        requests.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        std::fs::write(&dest, b"another program").expect("take the name");
        Ok(frame.to_rgba8())
    };
    let held = HeldCutOut::default();

    let error = remove_background_with(
        &held,
        removal(&source, &dest, ExistingDestination::Refuse),
        provider,
    )
    .await
    .expect_err("a taken name must be refused");
    assert_eq!(error.code(), ErrorCode::FileExists);
    remove_background_with(
        &held,
        removal(&source, &free, ExistingDestination::Refuse),
        provider,
    )
    .await
    .expect("save under a free name");

    assert_eq!(requests.load(std::sync::atomic::Ordering::Relaxed), 1);
    assert!(free.exists());
    assert_eq!(std::fs::read(&dest).expect("read dest"), b"another program");

    remove_background_with(
        &held,
        removal(&source, &dest, ExistingDestination::Overwrite),
        provider,
    )
    .await
    .expect("a saved cut-out is not held");
    assert_eq!(requests.load(std::sync::atomic::Ordering::Relaxed), 2);
}

/// A cloud request is paid, so a refusal known in advance must come before it.
#[tokio::test]
async fn background_removal_refuses_an_orphaned_sidecar_before_asking_the_provider() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    let dest = dir.path().join("photo_nobg.png");
    std::fs::write(dir.path().join("photo_nobg.png.xmp"), b"orphaned marks")
        .expect("write orphaned sidecar");
    let asked = std::sync::atomic::AtomicBool::new(false);

    let error = remove_background_with(
        &HeldCutOut::default(),
        removal(&source, &dest, ExistingDestination::Overwrite),
        async |frame| {
            asked.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(frame.to_rgba8())
        },
    )
    .await
    .expect_err("an unowned sidecar must be refused");

    assert_eq!(error.code(), ErrorCode::FileExists);
    assert!(!asked.load(std::sync::atomic::Ordering::Relaxed));
    assert!(!dest.exists());
}

/// The result is one PNG frame, so written over its own APNG source it would drop the others.
#[tokio::test]
async fn background_removal_over_its_own_animation_is_refused() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("animation.png");
    {
        let file = std::fs::File::create(&source).expect("create apng");
        let mut encoder = png::Encoder::new(file, 4, 4);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_animated(2, 0).expect("animate");
        let mut writer = encoder.write_header().expect("write header");
        for color in [[255u8, 0, 0, 255], [0, 0, 255, 255]] {
            writer
                .write_image_data(&color.repeat(16))
                .expect("write frame");
        }
        writer.finish().expect("finish apng");
    }
    let before = std::fs::read(&source).expect("read source");
    let asked = std::sync::atomic::AtomicBool::new(false);

    let error = remove_background_with(
        &HeldCutOut::default(),
        removal(&source, &source, ExistingDestination::Overwrite),
        async |frame| {
            asked.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(frame.to_rgba8())
        },
    )
    .await
    .expect_err("one frame over the animation must be refused");

    assert_eq!(error.code(), ErrorCode::FramesWouldBeLost);
    assert!(
        !asked.load(std::sync::atomic::Ordering::Relaxed),
        "the provider must not be asked"
    );
    assert_eq!(std::fs::read(&source).expect("re-read source"), before);
}

/// A provider can deliver its result after the user pressed "Cancel".
#[tokio::test]
async fn background_removal_cancelled_during_the_request_writes_nothing() {
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.png");
    write_source(&source);
    let dest = dir.path().join("photo_nobg.png");
    let request = removal(&source, &dest, ExistingDestination::Refuse);
    let cancel = request.cancel.clone();

    let error = remove_background_with(&HeldCutOut::default(), request, async |frame| {
        cancel.cancel();
        Ok(frame.to_rgba8())
    })
    .await
    .expect_err("a cancelled removal must not be saved");

    assert_eq!(error.code(), ErrorCode::Cancelled);
    assert!(!dest.exists());
}

/// 100000×100000 is 40 GB in one allocation, and an allocator failure would end the process.
/// With aspect preserved the limit applies to the final frame, not the box.
#[tokio::test]
async fn an_oversized_resize_is_refused_with_a_message() {
    use rinva_lib::commands::file_ops::resize_image;
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("source.png");
    write_source(&source);
    let source_text = source.to_string_lossy().to_string();
    let dest = dir.path().join("out.png");
    let dest_text = dest.to_string_lossy().to_string();

    let huge = [
        ResizeTarget::Exact {
            width: 100_000,
            height: 100_000,
        },
        ResizeTarget::Fit {
            width: 100_000,
            height: 100_000,
        },
        ResizeTarget::Width { width: 100_000 },
        ResizeTarget::Scale { percent: 2_000_000 },
    ];
    for target in huge {
        let error = resize_image(
            source_text.clone(),
            dest_text.clone(),
            ExistingDestination::Refuse,
            target,
            None,
        )
        .await
        .expect_err("a huge size must be refused");
        assert_eq!(error.code(), ErrorCode::ImageTooLarge, "{target:?}");
    }
    assert!(!dest.exists());

    resize_image(
        source_text,
        dest_text,
        ExistingDestination::Refuse,
        ResizeTarget::Fit {
            width: 100_000,
            height: 8,
        },
        None,
    )
    .await
    .expect("the frame is wider than the limit, but the image fits into it at 8×8");
    assert_eq!(
        image::open(&dest).expect("decode result").dimensions(),
        (8, 8)
    );
}

/// Each color type is resized in its own pixel type: 16-bit and float channels are not cut to
/// eight bits.
#[tokio::test]
async fn resizing_keeps_the_color_type_of_every_frame() {
    use image::{ColorType, DynamicImage};
    use rinva_lib::commands::file_ops::resize_image;

    let dir = tempfile::tempdir().expect("tempdir");
    let colors = [
        (ColorType::L8, "png"),
        (ColorType::La8, "png"),
        (ColorType::Rgb8, "png"),
        (ColorType::Rgba8, "png"),
        (ColorType::L16, "png"),
        (ColorType::La16, "png"),
        (ColorType::Rgb16, "png"),
        (ColorType::Rgba16, "png"),
        (ColorType::Rgb32F, "tiff"),
        (ColorType::Rgba32F, "tiff"),
    ];
    for (color, extension) in colors {
        let path = dir.path().join(format!("{color:?}.{extension}"));
        let gradient = DynamicImage::ImageRgba16(image::ImageBuffer::from_fn(16, 16, |x, y| {
            image::Rgba([x as u16 * 4000, y as u16 * 4000, 30000, 65535])
        }));
        let source = match color {
            ColorType::L8 => DynamicImage::ImageLuma8(gradient.to_luma8()),
            ColorType::La8 => DynamicImage::ImageLumaA8(gradient.to_luma_alpha8()),
            ColorType::Rgb8 => DynamicImage::ImageRgb8(gradient.to_rgb8()),
            ColorType::Rgba8 => DynamicImage::ImageRgba8(gradient.to_rgba8()),
            ColorType::L16 => DynamicImage::ImageLuma16(gradient.to_luma16()),
            ColorType::La16 => DynamicImage::ImageLumaA16(gradient.to_luma_alpha16()),
            ColorType::Rgb16 => DynamicImage::ImageRgb16(gradient.to_rgb16()),
            ColorType::Rgb32F => DynamicImage::ImageRgb32F(gradient.to_rgb32f()),
            ColorType::Rgba32F => DynamicImage::ImageRgba32F(gradient.to_rgba32f()),
            _ => gradient,
        };
        source.save(&path).expect("write source");
        let path_text = path.to_string_lossy().to_string();

        resize_image(
            path_text.clone(),
            path_text,
            ExistingDestination::Overwrite,
            ResizeTarget::Exact {
                width: 8,
                height: 8,
            },
            None,
        )
        .await
        .expect("resize");

        let result = image::open(&path).expect("decode result");
        assert_eq!(result.color(), color);
        assert_eq!(result.dimensions(), (8, 8), "{color:?}");
    }
}

/// Explorer moves only the listed files, so a sidecar missing from the cut stays behind with
/// the ratings and captions.
#[test]
fn a_cut_lists_each_image_with_its_sidecars_when_asked() {
    use rinva_lib::commands::file_ops::files_to_cut;

    let dir = tempfile::tempdir().expect("tempdir");
    let scan = dir.path().join("scan.bmp");
    std::fs::write(&scan, b"bmp bytes").expect("write scan");
    std::fs::write(dir.path().join("scan.bmp.xmp"), b"marks").expect("write own sidecar");
    let raw = dir.path().join("IMG_0001.nef");
    std::fs::write(&raw, b"raw bytes").expect("write raw");
    std::fs::write(dir.path().join("IMG_0001.xmp"), b"marks").expect("write base name sidecar");
    let plain = dir.path().join("plain.png");
    std::fs::write(&plain, b"png bytes").expect("write plain");
    let paths = [&scan, &raw, &plain].map(|path| path.to_string_lossy().to_string());

    let names = |with_sidecars| -> Vec<String> {
        files_to_cut(&paths, with_sidecars)
            .expect("files to cut")
            .iter()
            .map(|file| {
                file.file_name()
                    .expect("file name")
                    .to_string_lossy()
                    .to_string()
            })
            .collect()
    };

    assert_eq!(
        names(true),
        [
            "scan.bmp",
            "scan.bmp.xmp",
            "IMG_0001.nef",
            "IMG_0001.xmp",
            "plain.png"
        ]
    );
    assert_eq!(names(false), ["scan.bmp", "IMG_0001.nef", "plain.png"]);
}

/// Explorer would move the cached snapshot and leave nothing of the cut where the user sees it.
#[test]
fn a_cut_of_a_clipboard_snapshot_is_refused() {
    use rinva_lib::commands::file_ops::files_to_cut;
    use rinva_lib::error::ErrorCode;

    let root = rinva_lib::app_dirs::data_local_dir().expect("data directory");
    let snapshot = root.join("clipboard").join("0123456789abcdef.png");

    let error = files_to_cut(&[snapshot.to_string_lossy().to_string()], true)
        .expect_err("a snapshot must not be cut");
    assert_eq!(error.code(), ErrorCode::ClipboardReadOnly);
}

#[tokio::test]
async fn a_file_date_before_1970_is_written_and_read_back() {
    use rinva_lib::commands::file_ops::{get_file_dates, set_file_dates};

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("scan.png");
    write_source(&path);
    let path = path.to_string_lossy().to_string();
    let year_1960 = -315_619_200;

    set_file_dates(path.clone(), None, Some(year_1960))
        .await
        .expect("set the date");

    let dates = get_file_dates(path).await.expect("read the dates");
    assert_eq!(dates.modified, Some(year_1960));
}
