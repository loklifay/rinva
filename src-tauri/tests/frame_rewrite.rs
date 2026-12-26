//! Edits over files with several frames or pages: each frame shows the edit of its source
//! frame, with delays, loop count, palettes and page metadata kept.

// Test data is built in helper functions, which the `clippy.toml` relaxation does not cover.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use image::{AnimationDecoder, DynamicImage, ImageDecoder, Rgba, RgbaImage};
use rinva_lib::commands::file_ops::{
    ConvertOptions, ExistingDestination, ResizeTarget, convert_image_cancellable, resize_image,
    save_image_as,
};
use rinva_lib::commands::image::crop_image;
use rinva_lib::date_taken;
use rinva_lib::error::ErrorCode;
use rinva_lib::frames::{extract_frame, frame_dimensions, sequential_frame};
use rinva_lib::utils::apply_view_transform;
use rinva_lib::xmp::{self, Property, Value};
use std::borrow::Cow;
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};

const WIDTH: u32 = 10;
const HEIGHT: u32 = 6;
/// A finite count, so a copied loop count differs from the endless default.
const PLAYS: u32 = 3;
const PROFILE: &[u8] = b"not a real ICC profile, carried as bytes";
const XMP: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>"#;

struct Step {
    image: RgbaImage,
    x: u32,
    y: u32,
}

fn patch(width: u32, height: u32, color: [u8; 4]) -> RgbaImage {
    RgbaImage::from_pixel(width, height, Rgba(color))
}

/// Every pixel differs, so a wrong turn or offset shows.
fn backdrop() -> RgbaImage {
    RgbaImage::from_fn(WIDTH, HEIGHT, |x, y| {
        Rgba([x as u8 * 25, y as u8 * 40, 90, 255])
    })
}

/// Patches over a full first frame. The last one sits in the top-right corner, which the crop
/// tests leave out.
fn steps() -> Vec<Step> {
    [
        (backdrop(), 0, 0),
        (patch(3, 2, [200, 30, 30, 255]), 6, 1),
        (patch(2, 4, [30, 200, 30, 255]), 1, 2),
        (patch(3, 3, [0, 0, 0, 0]), 7, 3),
        (patch(2, 1, [30, 30, 200, 255]), 8, 0),
    ]
    .into_iter()
    .map(|(image, x, y)| Step { image, x, y })
    .collect()
}

const GIF_DISPOSAL: [gif::DisposalMethod; 5] = [
    gif::DisposalMethod::Keep,
    gif::DisposalMethod::Background,
    gif::DisposalMethod::Previous,
    gif::DisposalMethod::Keep,
    gif::DisposalMethod::Keep,
];

const APNG_OPS: [(png::BlendOp, png::DisposeOp); 5] = [
    (png::BlendOp::Source, png::DisposeOp::None),
    (png::BlendOp::Over, png::DisposeOp::Background),
    (png::BlendOp::Over, png::DisposeOp::Previous),
    (png::BlendOp::Source, png::DisposeOp::None),
    (png::BlendOp::Over, png::DisposeOp::None),
];

/// Each frame has its own palette.
fn write_gif(path: &Path) {
    let mut bytes = Vec::new();
    {
        let mut encoder = gif::Encoder::new(&mut bytes, WIDTH as u16, HEIGHT as u16, &[]).unwrap();
        encoder
            .set_repeat(gif::Repeat::Finite(PLAYS as u16 - 1))
            .unwrap();
        for (index, step) in steps().into_iter().enumerate() {
            let (width, height) = step.image.dimensions();
            let mut pixels = step.image.into_raw();
            let mut frame = gif::Frame::from_rgba(width as u16, height as u16, &mut pixels);
            frame.left = step.x as u16;
            frame.top = step.y as u16;
            frame.dispose = GIF_DISPOSAL[index];
            frame.delay = (index as u16 + 1) * 10;
            encoder.write_frame(&frame).unwrap();
        }
    }
    std::fs::write(path, bytes).unwrap();
}

/// `opaque` drops alpha: such a layout has no pixel that shows nothing.
fn write_apng(path: &Path, opaque: bool) {
    write_apng_with(path, opaque, |_| {});
}

/// [`write_apng`] with header chunks that `describe` adds.
fn write_apng_with(path: &Path, opaque: bool, describe: impl FnOnce(&mut png::Info<'_>)) {
    let mut bytes = Vec::new();
    {
        let mut info = png::Info::with_size(WIDTH, HEIGHT);
        info.color_type = if opaque {
            png::ColorType::Rgb
        } else {
            png::ColorType::Rgba
        };
        info.bit_depth = png::BitDepth::Eight;
        info.icc_profile = Some(Cow::Borrowed(PROFILE));
        describe(&mut info);
        let mut encoder = png::Encoder::with_info(&mut bytes, info).unwrap();
        encoder.set_animated(5, PLAYS).unwrap();
        let mut writer = encoder.write_header().unwrap();
        for (index, step) in steps().into_iter().enumerate() {
            let (blend, dispose) = APNG_OPS[index];
            let (width, height) = step.image.dimensions();
            writer.set_frame_delay(index as u16 + 1, 10).unwrap();
            writer.set_blend_op(blend).unwrap();
            writer.set_dispose_op(dispose).unwrap();
            writer.reset_frame_position().unwrap();
            writer.set_frame_dimension(width, height).unwrap();
            writer.set_frame_position(step.x, step.y).unwrap();
            let data: Vec<u8> = if opaque {
                step.image
                    .pixels()
                    .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
                    .collect()
            } else {
                step.image.into_raw()
            };
            writer.write_image_data(&data).unwrap();
        }
        writer.finish().unwrap();
    }
    std::fs::write(path, bytes).unwrap();
}

/// A gray `IDAT` poster outside the animation, then the backdrop and a red frame.
fn write_apng_with_poster(path: &Path) {
    let mut bytes = Vec::new();
    {
        let mut info = png::Info::with_size(WIDTH, HEIGHT);
        info.color_type = png::ColorType::Rgba;
        info.bit_depth = png::BitDepth::Eight;
        let mut encoder = png::Encoder::with_info(&mut bytes, info).unwrap();
        encoder.set_animated(2, PLAYS).unwrap();
        encoder.set_sep_def_img(true).unwrap();
        let mut writer = encoder.write_header().unwrap();
        for image in [
            patch(WIDTH, HEIGHT, [128, 128, 128, 255]),
            backdrop(),
            patch(WIDTH, HEIGHT, [200, 30, 30, 255]),
        ] {
            writer.write_image_data(image.as_raw()).unwrap();
        }
        writer.finish().unwrap();
    }
    std::fs::write(path, bytes).unwrap();
}

fn write_webp(path: &Path) {
    let mut canvas = RgbaImage::new(WIDTH, HEIGHT);
    let mut encoder = webpx::AnimationEncoder::with_options(WIDTH, HEIGHT, false, PLAYS).unwrap();
    encoder.set_lossless(true);
    let mut timestamp = 0;
    for (index, step) in steps().into_iter().enumerate() {
        image::imageops::replace(
            &mut canvas,
            &step.image,
            i64::from(step.x),
            i64::from(step.y),
        );
        encoder.add_frame_rgba(canvas.as_raw(), timestamp).unwrap();
        timestamp += (index as i32 + 1) * 100;
    }
    std::fs::write(path, encoder.finish(timestamp).unwrap()).unwrap();
}

fn animations(dir: &Path) -> [PathBuf; 3] {
    let gif = dir.join("animation.gif");
    write_gif(&gif);
    let apng = dir.join("animation.png");
    write_apng(&apng, false);
    let webp = dir.join("animation.webp");
    write_webp(&webp);
    [gif, apng, webp]
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn ext(path: &Path) -> String {
    path.extension().unwrap().to_string_lossy().into_owned()
}

/// Frames as a player shows them, with their delays in milliseconds. WebP is composed by libwebp:
/// the `image` decoder blends frames with an error of one level.
fn composed(path: &Path) -> Vec<(RgbaImage, u32)> {
    let reader = BufReader::new(File::open(path).unwrap());
    let frames = match ext(path).as_str() {
        "gif" => image::codecs::gif::GifDecoder::new(reader)
            .unwrap()
            .into_frames()
            .collect_frames(),
        "png" => image::codecs::png::PngDecoder::new(reader)
            .unwrap()
            .apng()
            .unwrap()
            .into_frames()
            .collect_frames(),
        _ => {
            return webpx::AnimationDecoder::new(&std::fs::read(path).unwrap())
                .unwrap()
                .decode_all()
                .unwrap()
                .into_iter()
                .map(|frame| {
                    let image = RgbaImage::from_raw(frame.width, frame.height, frame.data);
                    (image.unwrap(), frame.duration_ms)
                })
                .collect();
        }
    }
    .unwrap();
    frames
        .into_iter()
        .map(|frame| {
            let (numerator, denominator) = frame.delay().numer_denom_ms();
            (frame.into_buffer(), numerator / denominator)
        })
        .collect()
}

/// Times the animation plays, zero for endlessly.
fn plays(path: &Path) -> u32 {
    match ext(path).as_str() {
        "gif" => match gif::DecodeOptions::new()
            .read_info(File::open(path).unwrap())
            .unwrap()
            .repeat()
        {
            gif::Repeat::Infinite => 0,
            gif::Repeat::Finite(repeats) => u32::from(repeats) + 1,
        },
        "png" => {
            let reader = png::Decoder::new(BufReader::new(File::open(path).unwrap()))
                .read_info()
                .unwrap();
            reader.info().animation_control().unwrap().num_plays
        }
        _ => {
            webpx::AnimationDecoder::new(&std::fs::read(path).unwrap())
                .unwrap()
                .info()
                .loop_count
        }
    }
}

/// Fully transparent pixels match whatever color they carry.
fn assert_shows(actual: &RgbaImage, expected: &RgbaImage, context: &str) {
    assert_eq!(actual.dimensions(), expected.dimensions(), "{context}");
    for ((x, y, shown), wanted) in actual.enumerate_pixels().zip(expected.pixels()) {
        if shown[3] == 0 && wanted[3] == 0 {
            continue;
        }
        assert_eq!(shown, wanted, "{context}: pixel ({x}, {y})");
    }
}

/// Compares frame by frame: the count, each delay and what each frame shows.
fn assert_frames(path: &Path, actual: &[(RgbaImage, u32)], expected: &[(RgbaImage, u32)]) {
    assert_eq!(actual.len(), expected.len(), "{path:?}: frame count");
    for (index, ((shown, delay), (wanted, wanted_delay))) in actual.iter().zip(expected).enumerate()
    {
        assert_eq!(delay, wanted_delay, "{path:?}: delay of frame {index}");
        assert_shows(shown, wanted, &format!("{path:?}: frame {index}"));
    }
}

/// libwebp merges a frame equal to the one before into a longer one, so WebP is compared by what
/// plays when.
fn merged(frames: &[(RgbaImage, u32)]) -> Vec<(RgbaImage, u32)> {
    let mut merged: Vec<(RgbaImage, u32)> = Vec::new();
    for (frame, delay) in frames {
        let shows_the_same = merged.last().is_some_and(|(last, _)| {
            last.pixels()
                .zip(frame.pixels())
                .all(|(a, b)| a == b || (a[3] == 0 && b[3] == 0))
        });
        match merged.last_mut() {
            Some((_, last_delay)) if shows_the_same => *last_delay += delay,
            _ => merged.push((frame.clone(), *delay)),
        }
    }
    merged
}

fn edited(
    frames: &[(RgbaImage, u32)],
    edit: impl Fn(DynamicImage) -> DynamicImage,
) -> Vec<(RgbaImage, u32)> {
    frames
        .iter()
        .map(|(frame, delay)| {
            (
                edit(DynamicImage::ImageRgba8(frame.clone())).into_rgba8(),
                *delay,
            )
        })
        .collect()
}

#[tokio::test]
async fn turning_an_animation_turns_every_frame() {
    let dir = tempfile::tempdir().unwrap();
    for path in animations(dir.path()) {
        let before = composed(&path);

        save_image_as(
            text(&path),
            text(&path),
            ExistingDestination::Overwrite,
            90,
            true,
            false,
            true,
            None,
        )
        .await
        .unwrap();

        let expected = edited(&before, |frame| {
            apply_view_transform(frame, 90, true, false, true)
        });
        assert_frames(&path, &composed(&path), &expected);
        assert_eq!(plays(&path), PLAYS, "{path:?}");
    }
}

fn stored_gif(path: &Path) -> Vec<gif::Frame<'static>> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::Indexed);
    options
        .read_info(File::open(path).unwrap())
        .unwrap()
        .into_iter()
        .map(Result::unwrap)
        .collect()
}

/// Turned frames keep their own size, palette, transparency and disposal.
#[tokio::test]
async fn a_turned_gif_keeps_its_stored_frames() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("animation.gif");
    write_gif(&path);
    let before = stored_gif(&path);

    save_image_as(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        270,
        false,
        false,
        false,
        None,
    )
    .await
    .unwrap();

    let after = stored_gif(&path);
    assert_eq!(after.len(), before.len());
    for (turned, stored) in after.iter().zip(&before) {
        assert_eq!((turned.width, turned.height), (stored.height, stored.width));
        assert_eq!(turned.palette, stored.palette);
        assert_eq!(turned.transparent, stored.transparent);
        assert_eq!(turned.dispose, stored.dispose);
        assert_eq!(turned.delay, stored.delay);
    }
}

fn stored_apng(path: &Path) -> Vec<png::FrameControl> {
    let mut reader = png::Decoder::new(BufReader::new(File::open(path).unwrap()))
        .read_info()
        .unwrap();
    let mut buffer = vec![0; reader.output_buffer_size().unwrap()];
    let frames = reader.info().animation_control().unwrap().num_frames;
    (0..frames)
        .map(|_| {
            reader.next_frame(&mut buffer).unwrap();
            *reader.info().frame_control().unwrap()
        })
        .collect()
}

fn icc_profile(path: &Path) -> Option<Vec<u8>> {
    let reader = BufReader::new(File::open(path).unwrap());
    image::codecs::png::PngDecoder::new(reader)
        .unwrap()
        .icc_profile()
        .unwrap()
}

/// Turned frames keep their own size, delay, blending and disposal, and the file its profile.
#[tokio::test]
async fn a_turned_apng_keeps_its_stored_frames_and_profile() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("animation.png");
    write_apng(&path, false);
    let before = stored_apng(&path);

    save_image_as(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .unwrap();

    let after = stored_apng(&path);
    assert_eq!(after.len(), before.len());
    for (turned, stored) in after.iter().zip(&before) {
        assert_eq!((turned.width, turned.height), (stored.height, stored.width));
        assert_eq!(
            (turned.delay_num, turned.delay_den),
            (stored.delay_num, stored.delay_den)
        );
        assert_eq!(turned.blend_op, stored.blend_op);
        assert_eq!(turned.dispose_op, stored.dispose_op);
    }
    assert_eq!(icc_profile(&path).as_deref(), Some(PROFILE));
}

/// 300 by 150 dots per inch, in pixels per meter.
const DENSITY: png::PixelDimensions = png::PixelDimensions {
    xppu: 11811,
    yppu: 5906,
    unit: png::Unit::Meter,
};

/// Chunks before the first `IDAT` as type and payload.
fn chunks_before_pixels(path: &Path) -> Vec<([u8; 4], Vec<u8>)> {
    let bytes = std::fs::read(path).unwrap();
    let mut chunks = Vec::new();
    let mut at = 8;
    while let Some(&[l0, l1, l2, l3, k0, k1, k2, k3]) = bytes.get(at..at + 8) {
        let kind = [k0, k1, k2, k3];
        if &kind == b"IDAT" {
            break;
        }
        let end = at + 8 + u32::from_be_bytes([l0, l1, l2, l3]) as usize;
        chunks.push((kind, bytes[at + 8..end].to_vec()));
        at = end + 4;
    }
    chunks
}

#[tokio::test]
async fn a_rewritten_apng_keeps_its_density_and_xmp_before_the_pixels() {
    let dir = tempfile::tempdir().unwrap();
    let packet = xmp::new_packet(&[(TITLE, Some(Value::LangAlt("Pier".to_string())))]);
    let turned = dir.path().join("turned.png");
    let resized = dir.path().join("resized.png");
    for path in [&turned, &resized] {
        write_apng_with(path, false, |info| {
            info.pixel_dims = Some(DENSITY);
            info.utf8_text.push(png::text_metadata::ITXtChunk::new(
                "XML:com.adobe.xmp",
                packet.clone(),
            ));
        });
    }

    save_image_as(
        text(&turned),
        text(&turned),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .unwrap();
    resize_image(
        text(&resized),
        text(&resized),
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 5,
            height: 5,
        },
        None,
    )
    .await
    .unwrap();

    let mut stored_packet = b"XML:com.adobe.xmp\0\0\0\0\0".to_vec();
    stored_packet.extend_from_slice(packet.as_bytes());
    for (path, (x, y)) in [
        (&turned, (DENSITY.yppu, DENSITY.xppu)),
        (&resized, (DENSITY.xppu, DENSITY.yppu)),
    ] {
        let mut density = [x.to_be_bytes(), y.to_be_bytes()].concat();
        density.push(1);
        let chunks = chunks_before_pixels(path);
        assert!(chunks.contains(&(*b"pHYs", density)), "{path:?}: density");
        assert!(
            chunks.contains(&(*b"iTXt", stored_packet.clone())),
            "{path:?}: XMP packet"
        );
        assert_eq!(
            xmp::read_packet(&text(path)),
            Some(packet.clone()),
            "{path:?}"
        );
    }
}

#[tokio::test]
async fn converting_an_animation_into_apng_applies_the_chosen_compression() {
    let dir = tempfile::tempdir().unwrap();
    for path in animations(dir.path()) {
        if ext(&path) == "png" {
            continue;
        }
        let size = |level: u8| {
            let copy = dir.path().join(format!("from_{}_{level}.png", ext(&path)));
            let options = ConvertOptions {
                dest_path: text(&copy),
                existing: ExistingDestination::Refuse,
                format: "png".to_string(),
                png_compression: Some(level),
                ..convert_over(&path, None)
            };
            async move {
                convert_image_cancellable(options, Default::default())
                    .await
                    .unwrap();
                std::fs::metadata(&copy).unwrap().len()
            }
        };

        let (fast, high) = (size(0).await, size(9).await);

        assert!(
            high < fast,
            "{path:?}: {high} bytes at the highest level, {fast} at the fastest"
        );
    }
}

const TAKEN: &str = "2021:02:03 04:05:06";
const TITLE: Property = Property {
    qname: "dc:title",
    namespace: "http://purl.org/dc/elements/1.1/",
};

/// A little-endian EXIF block whose EXIF directory holds only `DateTimeOriginal`.
fn dated_exif() -> Vec<u8> {
    const TYPE_ASCII: u16 = 2;
    const TYPE_LONG: u16 = 4;
    let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
    // The first directory at offset 8 points to the EXIF directory at 26.
    exif.extend_from_slice(&1u16.to_le_bytes());
    exif.extend_from_slice(&0x8769u16.to_le_bytes());
    exif.extend_from_slice(&TYPE_LONG.to_le_bytes());
    exif.extend_from_slice(&1u32.to_le_bytes());
    exif.extend_from_slice(&26u32.to_le_bytes());
    exif.extend_from_slice(&0u32.to_le_bytes());
    // The EXIF directory, its date stored at offset 44.
    exif.extend_from_slice(&1u16.to_le_bytes());
    exif.extend_from_slice(&0x9003u16.to_le_bytes());
    exif.extend_from_slice(&TYPE_ASCII.to_le_bytes());
    exif.extend_from_slice(&20u32.to_le_bytes());
    exif.extend_from_slice(&44u32.to_le_bytes());
    exif.extend_from_slice(&0u32.to_le_bytes());
    exif.extend_from_slice(TAKEN.as_bytes());
    exif.push(0);
    exif
}

/// The animation of [`write_webp`] with a profile, a capture date in EXIF and a title in XMP.
fn write_webp_with_metadata(path: &Path) {
    write_webp(path);
    let packet = xmp::new_packet(&[(TITLE, Some(Value::LangAlt("Pier".to_string())))]);
    let mut bytes = std::fs::read(path).unwrap();
    bytes = webpx::embed_icc(&bytes, PROFILE).unwrap();
    bytes = webpx::embed_exif(&bytes, &dated_exif()).unwrap();
    bytes = webpx::embed_xmp(&bytes, packet.as_bytes()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

/// The profile, the capture date and the title the WebP holds.
fn webp_metadata(
    path: &Path,
) -> (
    Option<Vec<u8>>,
    Option<time::PrimitiveDateTime>,
    Option<String>,
) {
    let bytes = std::fs::read(path).unwrap();
    let title = webpx::get_xmp(&bytes)
        .unwrap()
        .map(|packet| String::from_utf8(packet).unwrap())
        .and_then(|packet| xmp::parse(&packet).text(TITLE).map(str::to_string));
    (
        webpx::get_icc_profile(&bytes).unwrap(),
        date_taken::read(&text(path)),
        title,
    )
}

/// A turn encodes the frames anew and carries the file's profile, EXIF and XMP over.
#[tokio::test]
async fn a_turned_webp_animation_keeps_its_profile_date_and_title() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("animation.webp");
    write_webp_with_metadata(&path);
    let before = webp_metadata(&path);

    save_image_as(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .unwrap();

    assert_eq!(composed(&path)[0].0.dimensions(), (HEIGHT, WIDTH));
    assert_eq!(
        before,
        (
            Some(PROFILE.to_vec()),
            date_taken::parse_exif(TAKEN),
            Some("Pier".to_string())
        )
    );
    assert_eq!(webp_metadata(&path), before);
}

/// The resizing `resize_image` does: Lanczos3 on premultiplied alpha.
fn resized(frame: DynamicImage, width: u32, height: u32) -> DynamicImage {
    use fast_image_resize as fir;

    let mut target = DynamicImage::new(width, height, frame.color());
    fir::Resizer::new()
        .resize(
            &frame,
            &mut target,
            &fir::ResizeOptions::new()
                .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Lanczos3)),
        )
        .unwrap();
    target
}

/// GIF keeps one bit of alpha: below half a pixel is empty.
fn gif_alpha(frame: DynamicImage) -> DynamicImage {
    let mut frame = frame.into_rgba8();
    for pixel in frame.pixels_mut() {
        *pixel = if pixel[3] < 128 {
            Rgba([0, 0, 0, 0])
        } else {
            Rgba([pixel[0], pixel[1], pixel[2], 255])
        };
    }
    DynamicImage::ImageRgba8(frame)
}

#[tokio::test]
async fn resizing_an_animation_resizes_every_frame() {
    let dir = tempfile::tempdir().unwrap();
    for path in animations(dir.path()) {
        let before = composed(&path);

        resize_image(
            text(&path),
            text(&path),
            ExistingDestination::Overwrite,
            ResizeTarget::Fit {
                width: 5,
                height: 5,
            },
            None,
        )
        .await
        .unwrap();

        let gif = ext(&path) == "gif";
        let expected = edited(&before, |frame| {
            let frame = resized(frame, 5, 3);
            if gif { gif_alpha(frame) } else { frame }
        });
        assert_frames(&path, &composed(&path), &expected);
        assert_eq!(plays(&path), PLAYS, "{path:?}");
    }
}

/// The last frame changes only the corner outside the box: GIF and APNG keep it as an empty
/// frame with its delay, WebP lengthens the frame before.
#[tokio::test]
async fn cropping_an_animation_keeps_frames_that_leave_the_box() {
    let dir = tempfile::tempdir().unwrap();
    let opaque = dir.path().join("opaque.png");
    write_apng(&opaque, true);
    for path in animations(dir.path()).into_iter().chain([opaque]) {
        let before = composed(&path);

        let saved = crop_image(
            text(&path),
            0,
            1,
            5,
            8,
            90,
            false,
            false,
            false,
            Some(text(&path)),
            Some(2),
            None,
        )
        .await
        .unwrap();

        assert_eq!(saved, text(&path));
        let expected = edited(&before, |frame| {
            apply_view_transform(frame, 90, false, false, false).crop_imm(0, 1, 5, 8)
        });
        let after = composed(&path);
        if ext(&path) == "webp" {
            assert_eq!(merged(&after).len(), before.len() - 1, "{path:?}");
            assert_frames(&path, &merged(&after), &merged(&expected));
        } else {
            assert_frames(&path, &after, &expected);
        }
        assert_eq!(plays(&path), PLAYS, "{path:?}");
    }
}

/// A little-endian EXIF block with only the `Orientation` tag.
fn orientation_exif(tag: u8) -> Vec<u8> {
    let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0];
    exif.extend_from_slice(&[0x12, 0x01, 3, 0, 1, 0, 0, 0, tag, 0, 0, 0]);
    exif.extend_from_slice(&[0; 4]);
    exif
}

#[tokio::test]
async fn a_turned_animation_is_shown_and_cropped_in_the_same_axes() {
    let dir = tempfile::tempdir().unwrap();
    let apng = dir.path().join("turned.png");
    write_apng_with(&apng, false, |info| {
        info.exif_metadata = Some(Cow::Owned(orientation_exif(6)));
    });
    let webp = dir.path().join("turned.webp");
    write_webp(&webp);
    let bytes = webpx::embed_exif(&std::fs::read(&webp).unwrap(), &orientation_exif(6)).unwrap();
    std::fs::write(&webp, bytes).unwrap();

    for path in [apng, webp] {
        let shown = edited(&composed(&path), |frame| frame.rotate90());

        for (index, (frame, _)) in shown.iter().enumerate() {
            let index = index as u32;
            let direct = extract_frame(&text(&path), index).unwrap().into_rgba8();
            assert_shows(&direct, frame, &format!("{path:?}: frame {index}"));
            let paged = sequential_frame(&text(&path), "v1", index, None).unwrap();
            assert_eq!(paged.into_rgba8(), direct, "{path:?}: paged frame {index}");
            assert_eq!(
                frame_dimensions(&text(&path), index),
                Some((HEIGHT, WIDTH)),
                "{path:?}: frame {index}"
            );
        }

        crop_image(
            text(&path),
            0,
            1,
            5,
            8,
            0,
            false,
            false,
            false,
            Some(text(&path)),
            Some(2),
            None,
        )
        .await
        .unwrap();

        let expected = edited(&shown, |frame| frame.crop_imm(0, 1, 5, 8));
        assert_frames(&path, &merged(&composed(&path)), &merged(&expected));
    }
}

async fn straightened_crop(path: &Path) {
    crop_image(
        text(path),
        1,
        1,
        6,
        4,
        0,
        false,
        false,
        false,
        Some(text(path)),
        None,
        Some(3.0),
    )
    .await
    .unwrap();
}

/// Each frame matches the same crop of that frame saved alone.
#[tokio::test]
async fn a_straightened_crop_applies_to_every_frame() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("animation.png");
    write_apng(&path, false);
    let before = composed(&path);

    straightened_crop(&path).await;

    let mut expected = Vec::new();
    for (index, (frame, delay)) in before.iter().enumerate() {
        let single = dir.path().join(format!("frame{index}.png"));
        frame.save(&single).unwrap();
        straightened_crop(&single).await;
        expected.push((image::open(&single).unwrap().into_rgba8(), *delay));
    }
    assert_frames(&path, &composed(&path), &expected);
    assert_eq!(icc_profile(&path).as_deref(), Some(PROFILE));
}

fn convert_over(path: &Path, frame: Option<u32>) -> ConvertOptions {
    ConvertOptions {
        source_path: text(path),
        dest_path: text(path),
        existing: ExistingDestination::Overwrite,
        format: ext(path),
        quality: Some(90),
        png_compression: Some(9),
        background_color: None,
        frame,
        svg_width: None,
        svg_height: None,
    }
}

/// Lossy WebP at the requested quality is compared only by timing and canvas.
fn assert_converted(path: &Path, after: &[(RgbaImage, u32)], before: &[(RgbaImage, u32)]) {
    if ext(path) == "webp" {
        assert_eq!(after.len(), before.len(), "{path:?}: frame count");
        for ((frame, delay), (source, source_delay)) in after.iter().zip(before) {
            assert_eq!(frame.dimensions(), source.dimensions());
            assert_eq!(delay, source_delay);
        }
    } else {
        assert_frames(path, after, before);
    }
}

/// The dialog shows one frame, yet a conversion over the file into its own format keeps all.
#[tokio::test]
async fn converting_an_animation_into_its_own_format_keeps_every_frame() {
    let dir = tempfile::tempdir().unwrap();
    for path in animations(dir.path()) {
        let before = composed(&path);

        let converted = convert_image_cancellable(convert_over(&path, Some(1)), Default::default())
            .await
            .unwrap();

        assert!(
            converted.kept_every_frame,
            "{path:?}: the dialog must say so"
        );
        assert_converted(&path, &composed(&path), &before);
        assert_eq!(plays(&path), PLAYS, "{path:?}");
    }
}

/// Without a chosen frame, a conversion into a new file of the source format keeps every frame.
#[tokio::test]
async fn converting_into_a_new_file_of_the_same_format_keeps_every_frame() {
    let dir = tempfile::tempdir().unwrap();
    for path in animations(dir.path()) {
        let copy = dir.path().join(format!("copy.{}", ext(&path)));

        convert_image_cancellable(
            ConvertOptions {
                dest_path: text(&copy),
                existing: ExistingDestination::Refuse,
                ..convert_over(&path, None)
            },
            Default::default(),
        )
        .await
        .unwrap();

        assert_converted(&copy, &composed(&copy), &composed(&path));
        assert_eq!(plays(&copy), PLAYS, "{copy:?}");

        let single = dir.path().join(format!("single.{}", ext(&path)));
        let converted = convert_image_cancellable(
            ConvertOptions {
                dest_path: text(&single),
                existing: ExistingDestination::Refuse,
                ..convert_over(&path, Some(1))
            },
            Default::default(),
        )
        .await
        .unwrap();
        assert!(!converted.kept_every_frame, "{single:?}");
        let frames = rinva_lib::frames::frame_info(&text(&single)).unwrap();
        assert_eq!(frames.frame_count, 1, "{single:?}: the chosen frame alone");
    }

    let path = dir.path().join("pages.tiff");
    write_tiff(&path, (4, 8));
    let copy = dir.path().join("copy.tiff");
    convert_image_cancellable(
        ConvertOptions {
            dest_path: text(&copy),
            existing: ExistingDestination::Refuse,
            ..convert_over(&path, None)
        },
        Default::default(),
    )
    .await
    .unwrap();

    let pages =
        |path: &Path| -> Vec<DynamicImage> { tiff_pages(path).iter().map(page_image).collect() };
    assert_eq!(pages(&copy), pages(&path));
}

/// Every pair of animated containers keeps the frames, their delays and the number of plays,
/// though GIF stores repeats after the first play and APNG and WebP store all plays.
#[tokio::test]
async fn converting_an_animation_into_another_animated_format_keeps_its_timing() {
    let dir = tempfile::tempdir().unwrap();
    for path in animations(dir.path()) {
        let source = composed(&path);
        for format in ["gif", "png", "webp"] {
            if format == ext(&path) {
                continue;
            }
            let copy = dir.path().join(format!("from_{}.{format}", ext(&path)));

            convert_image_cancellable(
                ConvertOptions {
                    dest_path: text(&copy),
                    existing: ExistingDestination::Refuse,
                    format: format.to_string(),
                    ..convert_over(&path, None)
                },
                Default::default(),
            )
            .await
            .unwrap();

            let converted = composed(&copy);
            assert_eq!(converted.len(), source.len(), "{copy:?}: frame count");
            for (index, ((frame, delay), (wanted, wanted_delay))) in
                converted.iter().zip(&source).enumerate()
            {
                assert_eq!(delay, wanted_delay, "{copy:?}: delay of frame {index}");
                assert_eq!(frame.dimensions(), wanted.dimensions(), "{copy:?}");
            }
            assert_eq!(plays(&copy), PLAYS, "{copy:?}");
        }
    }
}

#[tokio::test]
async fn an_apng_with_a_sidecar_too_large_to_embed_is_left_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("animation.png");
    write_apng(&path, false);
    let title = "Pier".repeat(300_000);
    let packet = xmp::new_packet(&[(TITLE, Some(Value::LangAlt(title)))]);
    std::fs::write(dir.path().join("animation.png.xmp"), packet).unwrap();
    let before = std::fs::read(&path).unwrap();

    let error = save_image_as(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect_err("the packet would be lost to the readers");

    assert_eq!(error.code(), ErrorCode::ExifWriteFailed);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
}

/// The decoder fails on the last frame, after the earlier ones were already written.
#[tokio::test]
async fn a_failure_on_a_late_frame_leaves_the_file_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("truncated.gif");
    write_gif(&path);
    let mut bytes = std::fs::read(&path).unwrap();
    bytes.truncate(bytes.len() - 4);
    std::fs::write(&path, &bytes).unwrap();

    let error = save_image_as(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        90,
        false,
        false,
        false,
        None,
    )
    .await
    .expect_err("a truncated frame must fail the write");

    assert_eq!(error.code(), ErrorCode::DecodeFailed);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    let names: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, ["truncated.gif"]);
}

#[tokio::test]
async fn saving_the_first_frame_of_an_apng_skips_its_poster() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("poster.png");
    write_apng_with_poster(&path);
    let (first, _) = composed(&path).remove(0);
    assert_eq!(first, backdrop());

    for (index, frame) in [Some(0), None].into_iter().enumerate() {
        let copy = dir.path().join(format!("first{index}.png"));

        save_image_as(
            text(&path),
            text(&copy),
            ExistingDestination::Refuse,
            0,
            false,
            false,
            false,
            frame,
        )
        .await
        .unwrap();

        assert_eq!(image::open(&copy).unwrap().into_rgba8(), first, "{frame:?}");
    }
}

/// A TIFF page as the `tiff` crate stores it.
struct TiffPage {
    size: (u32, u32),
    samples: tiff::decoder::DecodingResult,
    icc: Option<Vec<u8>>,
    xmp: Option<Vec<u8>>,
    /// `XResolution`, `YResolution` and `ResolutionUnit`.
    resolution: [Option<tiff::decoder::ifd::Value>; 3],
}

const TAG_XMP: tiff::tags::Tag = tiff::tags::Tag::Unknown(700);

const SECOND_PROFILE: &[u8] = b"the profile of the second page";
const SECOND_XMP: &str =
    r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description/></rdf:RDF></x:xmpmeta>"#;

/// An 8-bit RGB page with a profile, XMP and the resolution of a standard fax, then a 16-bit gray
/// page of `second` size with its own profile and XMP, at a resolution in centimeters.
fn write_tiff(path: &Path, second: (u32, u32)) {
    use tiff::encoder::{Rational, colortype};
    use tiff::tags::ResolutionUnit;

    let mut encoder = tiff::encoder::TiffEncoder::new(File::create(path).unwrap()).unwrap();
    let rgb = DynamicImage::ImageRgba8(backdrop()).into_rgb8();
    let mut page = encoder.new_image::<colortype::RGB8>(WIDTH, HEIGHT).unwrap();
    page.encoder()
        .write_tag(tiff::tags::Tag::IccProfile, PROFILE)
        .unwrap();
    page.encoder().write_tag(TAG_XMP, XMP.as_bytes()).unwrap();
    page.x_resolution(Rational { n: 204, d: 1 });
    page.y_resolution(Rational { n: 98, d: 1 });
    page.resolution_unit(ResolutionUnit::Inch);
    page.write_data(rgb.as_raw()).unwrap();

    let gray: Vec<u16> = (0..second.0 * second.1)
        .map(|index| (index * 997) as u16)
        .collect();
    let mut page = encoder
        .new_image::<colortype::Gray16>(second.0, second.1)
        .unwrap();
    page.encoder()
        .write_tag(tiff::tags::Tag::IccProfile, SECOND_PROFILE)
        .unwrap();
    page.encoder()
        .write_tag(TAG_XMP, SECOND_XMP.as_bytes())
        .unwrap();
    page.x_resolution(Rational { n: 236, d: 2 });
    page.y_resolution(Rational { n: 118, d: 1 });
    page.resolution_unit(ResolutionUnit::Centimeter);
    page.write_data(&gray).unwrap();
}

fn tiff_pages(path: &Path) -> Vec<TiffPage> {
    use tiff::tags::Tag;

    let mut decoder =
        tiff::decoder::Decoder::new(BufReader::new(File::open(path).unwrap())).unwrap();
    let mut pages = Vec::new();
    loop {
        pages.push(TiffPage {
            size: decoder.dimensions().unwrap(),
            icc: decoder.get_tag_u8_vec(Tag::IccProfile).ok(),
            xmp: decoder.get_tag_u8_vec(TAG_XMP).ok(),
            resolution: [Tag::XResolution, Tag::YResolution, Tag::ResolutionUnit]
                .map(|tag| decoder.find_tag(tag).unwrap()),
            samples: decoder.read_image().unwrap(),
        });
        if !decoder.more_images() {
            return pages;
        }
        decoder.next_image().unwrap();
    }
}

/// The page as an image, keeping its sample type.
fn page_image(page: &TiffPage) -> DynamicImage {
    let (width, height) = page.size;
    match &page.samples {
        tiff::decoder::DecodingResult::U8(samples) => {
            image::RgbImage::from_raw(width, height, samples.clone()).map(DynamicImage::ImageRgb8)
        }
        tiff::decoder::DecodingResult::U16(samples) => {
            image::ImageBuffer::from_raw(width, height, samples.clone())
                .map(DynamicImage::ImageLuma16)
        }
        _ => None,
    }
    .expect("an 8-bit RGB or a 16-bit gray page")
}

/// Each page is turned with its sample type, and keeps its own profile, XMP and resolution, whose
/// axes the quarter turn swaps.
#[tokio::test]
async fn turning_a_tiff_turns_every_page() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pages.tiff");
    write_tiff(&path, (WIDTH, HEIGHT));
    let before = tiff_pages(&path);

    save_image_as(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        90,
        false,
        true,
        false,
        None,
    )
    .await
    .unwrap();

    let after = tiff_pages(&path);
    assert_eq!(after.len(), 2);
    for (turned, page) in after.iter().zip(&before) {
        let expected = page_image(page).rotate90().flipv();
        assert_eq!(page_image(turned), expected);
        assert_eq!(turned.icc, page.icc);
        assert_eq!(turned.xmp, page.xmp);
        let [x, y, unit] = page.resolution.clone();
        assert_eq!(turned.resolution, [y, x, unit]);
    }
    assert_eq!(after[0].icc.as_deref(), Some(PROFILE));
    assert_eq!(after[0].xmp.as_deref(), Some(XMP.as_bytes()));
}

#[tokio::test]
async fn saving_a_later_tiff_page_keeps_its_own_tags() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pages.tiff");
    write_tiff(&path, (4, 8));
    let copy = dir.path().join("second.tiff");

    save_image_as(
        text(&path),
        text(&copy),
        ExistingDestination::Refuse,
        0,
        false,
        false,
        false,
        Some(1),
    )
    .await
    .unwrap();

    let source = tiff_pages(&path).remove(1);
    let saved = tiff_pages(&copy);
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].size, source.size);
    assert_eq!(saved[0].icc.as_deref(), Some(SECOND_PROFILE));
    assert_eq!(saved[0].xmp.as_deref(), Some(SECOND_XMP.as_bytes()));
    assert_eq!(saved[0].resolution, source.resolution);
}

/// Each page is fitted into the box by its own proportions and keeps its resolution, so its
/// printed size follows the new pixel count.
#[tokio::test]
async fn resizing_a_tiff_fits_every_page() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pages.tiff");
    write_tiff(&path, (4, 8));
    let before = tiff_pages(&path);

    resize_image(
        text(&path),
        text(&path),
        ExistingDestination::Overwrite,
        ResizeTarget::Fit {
            width: 5,
            height: 5,
        },
        None,
    )
    .await
    .unwrap();

    let after = tiff_pages(&path);
    let sizes: Vec<(u32, u32)> = after.iter().map(|page| page.size).collect();
    assert_eq!(sizes, [(5, 3), (3, 5)]);
    assert!(matches!(
        after[1].samples,
        tiff::decoder::DecodingResult::U16(_)
    ));
    for (resized, page) in after.iter().zip(&before) {
        assert_eq!(resized.resolution, page.resolution);
    }
}

#[tokio::test]
async fn cropping_a_tiff_crops_every_page() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pages.tiff");
    write_tiff(&path, (WIDTH, HEIGHT));
    let before = tiff_pages(&path);

    crop_image(
        text(&path),
        1,
        2,
        4,
        3,
        0,
        false,
        false,
        false,
        Some(text(&path)),
        Some(1),
        None,
    )
    .await
    .unwrap();

    let after = tiff_pages(&path);
    assert_eq!(after.len(), 2);
    for (cropped, page) in after.iter().zip(&before) {
        assert_eq!(page_image(cropped), page_image(page).crop_imm(1, 2, 4, 3));
    }
}

/// One box fits only pages of one size, so the file stays as it was.
#[tokio::test]
async fn cropping_a_tiff_with_pages_of_different_sizes_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pages.tiff");
    write_tiff(&path, (4, 8));
    let bytes = std::fs::read(&path).unwrap();

    let error = crop_image(
        text(&path),
        0,
        0,
        4,
        4,
        0,
        false,
        false,
        false,
        Some(text(&path)),
        Some(0),
        None,
    )
    .await
    .expect_err("pages of different sizes must be refused");

    assert_eq!(error.code(), ErrorCode::PagesDifferInSize);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
}
