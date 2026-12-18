//! Frames of a sequential decode session and of the conversion preview must equal plain
//! extraction from frame zero.

// Test data is built in helper functions, which the `clippy.toml` relaxation does not cover.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use image::{DynamicImage, RgbaImage};
use rinva_lib::commands::file_ops::{frame_preview_cancellable, get_convert_source};
use rinva_lib::error::{CommandResult, ErrorCode};
use rinva_lib::frames::{self, FrameKind, extract_frame, frame_dimensions, frame_info};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

const SIDE: u32 = 8;

fn sequential_frame(path: &str, version: &str, index: u32) -> CommandResult<DynamicImage> {
    frames::sequential_frame(path, version, index, None)
}

fn canvas(color: [u8; 4]) -> RgbaImage {
    RgbaImage::from_pixel(SIDE, SIDE, image::Rgba(color))
}

fn patch(side: u32, color: [u8; 4]) -> RgbaImage {
    RgbaImage::from_pixel(side, side, image::Rgba(color))
}

struct GifStep {
    image: RgbaImage,
    left: u16,
    top: u16,
    dispose: gif::DisposalMethod,
}

/// Disposal to background and to the previous state, which the frame composer carries between
/// frames; a transparent frame leaves what was under it.
fn gif_with_disposal() -> Vec<u8> {
    let steps = [
        GifStep {
            image: canvas([200, 40, 40, 255]),
            left: 0,
            top: 0,
            dispose: gif::DisposalMethod::Keep,
        },
        GifStep {
            image: patch(4, [20, 20, 220, 255]),
            left: 2,
            top: 2,
            dispose: gif::DisposalMethod::Background,
        },
        GifStep {
            image: patch(4, [20, 200, 20, 255]),
            left: 0,
            top: 0,
            dispose: gif::DisposalMethod::Previous,
        },
        GifStep {
            image: patch(3, [0, 0, 0, 0]),
            left: 5,
            top: 5,
            dispose: gif::DisposalMethod::Keep,
        },
        GifStep {
            image: patch(2, [250, 250, 250, 255]),
            left: 6,
            top: 0,
            dispose: gif::DisposalMethod::Keep,
        },
    ];

    let mut bytes = Vec::new();
    {
        let mut encoder = gif::Encoder::new(&mut bytes, SIDE as u16, SIDE as u16, &[]).unwrap();
        for step in steps {
            let (width, height) = step.image.dimensions();
            let mut pixels = step.image.into_raw();
            let mut frame = gif::Frame::from_rgba(width as u16, height as u16, &mut pixels);
            frame.left = step.left;
            frame.top = step.top;
            frame.dispose = step.dispose;
            frame.delay = 10;
            encoder.write_frame(&frame).unwrap();
        }
    }
    bytes
}

struct ApngStep {
    image: RgbaImage,
    x: u32,
    y: u32,
    blend: png::BlendOp,
    dispose: png::DisposeOp,
}

/// Semi-transparent frames blended over the shown one, with rollback and background clearing.
fn apng_with_blend_and_disposal() -> Vec<u8> {
    let steps = [
        ApngStep {
            image: canvas([30, 60, 90, 128]),
            x: 0,
            y: 0,
            blend: png::BlendOp::Source,
            dispose: png::DisposeOp::None,
        },
        ApngStep {
            image: patch(4, [200, 10, 10, 100]),
            x: 2,
            y: 2,
            blend: png::BlendOp::Over,
            dispose: png::DisposeOp::Previous,
        },
        ApngStep {
            image: patch(5, [10, 200, 10, 180]),
            x: 3,
            y: 3,
            blend: png::BlendOp::Over,
            dispose: png::DisposeOp::Background,
        },
        ApngStep {
            image: patch(3, [0, 0, 0, 0]),
            x: 1,
            y: 1,
            blend: png::BlendOp::Source,
            dispose: png::DisposeOp::None,
        },
        ApngStep {
            image: patch(4, [10, 10, 200, 60]),
            x: 0,
            y: 4,
            blend: png::BlendOp::Over,
            dispose: png::DisposeOp::None,
        },
    ];

    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, SIDE, SIDE);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_animated(steps.len() as u32, 0).unwrap();
        let mut writer = encoder.write_header().unwrap();
        for step in steps {
            let (width, height) = step.image.dimensions();
            writer.set_frame_delay(1, 10).unwrap();
            writer.set_blend_op(step.blend).unwrap();
            writer.set_dispose_op(step.dispose).unwrap();
            writer.reset_frame_position().unwrap();
            writer.set_frame_dimension(width, height).unwrap();
            writer.set_frame_position(step.x, step.y).unwrap();
            writer.write_image_data(step.image.as_raw()).unwrap();
        }
        writer.finish().unwrap();
    }
    bytes
}

/// Animated WebP with transparent and semi-transparent areas; the animation encoder splits
/// frames into blended and disposed rectangles itself.
fn webp_with_transparency() -> Vec<u8> {
    let mut frames = vec![canvas([0, 0, 0, 0])];
    for (index, color) in [
        [200u8, 10, 10, 255],
        [10, 200, 10, 128],
        [0, 0, 0, 0],
        [10, 10, 200, 200],
    ]
    .into_iter()
    .enumerate()
    {
        let mut frame = frames[index].clone();
        let at = index as u32;
        for y in at..at + 4 {
            for x in at..at + 4 {
                frame.put_pixel(x, y, image::Rgba(color));
            }
        }
        frames.push(frame);
    }

    let mut encoder = webpx::AnimationEncoder::new(SIDE, SIDE).unwrap();
    encoder.set_lossless(true);
    for (index, frame) in frames.iter().enumerate() {
        encoder
            .add_frame_rgba(frame.as_raw(), index as i32 * 100)
            .unwrap();
    }
    encoder.finish(frames.len() as i32 * 100).unwrap()
}

fn write(dir: &Path, name: &str, bytes: &[u8]) -> String {
    let path = dir.join(name);
    std::fs::write(&path, bytes).unwrap();
    path.to_string_lossy().into_owned()
}

fn direct_frames(path: &str) -> Vec<DynamicImage> {
    let count = frame_info(path).unwrap().frame_count;
    (0..count)
        .map(|index| extract_frame(path, index).unwrap())
        .collect()
}

/// The route covers every session path: a step forward, a repeat of the same frame, and a jump
/// back that restarts the pass.
#[test]
fn sequential_frames_match_direct_extraction() {
    let dir = tempfile::tempdir().unwrap();
    let sources = [
        write(dir.path(), "disposal.gif", &gif_with_disposal()),
        write(dir.path(), "blend.png", &apng_with_blend_and_disposal()),
        write(dir.path(), "transparent.webp", &webp_with_transparency()),
    ];

    for path in &sources {
        let direct = direct_frames(path);
        assert_eq!(direct.len(), 5, "{path}");
        assert!(
            direct.windows(2).all(|pair| pair[0] != pair[1]),
            "{path}: neighboring frames must differ, otherwise there is nothing to compare"
        );

        let last = direct.len() as u32 - 1;
        let visits = (1..=last).chain([last, 1, 2, last, 0, 3]);
        for index in visits {
            let frame = sequential_frame(path, "v1", index).unwrap();
            assert!(
                frame == direct[index as usize],
                "{path}: frame {index} from the session diverged from the regular extraction"
            );
        }

        assert!(
            sequential_frame(path, "v1", last + 1).is_err(),
            "{path}: there is no frame after the last one"
        );
        assert!(
            sequential_frame(path, "v1", last).unwrap() == direct[last as usize],
            "{path}: after a failure the session must keep answering"
        );
    }
}

/// libwebp is the reference decoder: blending an opaque pixel over the canvas must keep its color.
#[test]
fn webp_frames_match_libwebp() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "transparent.webp", &webp_with_transparency());
    let reference = webpx::AnimationDecoder::new(&std::fs::read(&path).unwrap())
        .unwrap()
        .decode_all()
        .unwrap();

    let direct = direct_frames(&path);
    assert_eq!(direct.len(), reference.len());
    for (index, (frame, expected)) in direct.iter().zip(&reference).enumerate() {
        assert!(
            frame.to_rgba8().as_raw() == &expected.data,
            "frame {index} differs from libwebp"
        );
        let sequential = sequential_frame(&path, "v1", index as u32).unwrap();
        assert!(
            sequential.to_rgba8().as_raw() == &expected.data,
            "frame {index} from the session differs from libwebp"
        );
    }
}

#[test]
fn a_rewritten_source_starts_a_new_session() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "rewritten.gif", &gif_with_disposal());
    let before = sequential_frame(&path, "v1", 2).unwrap();

    write(dir.path(), "rewritten.gif", &recolored_gif());
    let after = sequential_frame(&path, "v2", 3).unwrap();

    assert!(after == extract_frame(&path, 3).unwrap());
    assert!(before != sequential_frame(&path, "v2", 2).unwrap());
}

/// A GIF with the same frame count but other colors: an overwrite that only the version reveals.
fn recolored_gif() -> Vec<u8> {
    let mut bytes = Vec::new();
    {
        let mut encoder = gif::Encoder::new(&mut bytes, SIDE as u16, SIDE as u16, &[]).unwrap();
        for shade in [10u8, 60, 110, 160, 210] {
            let mut pixels = canvas([shade, 255 - shade, shade / 2, 255]).into_raw();
            let mut frame = gif::Frame::from_rgba(SIDE as u16, SIDE as u16, &mut pixels);
            frame.delay = 10;
            encoder.write_frame(&frame).unwrap();
        }
    }
    bytes
}

/// The conversion dialog offers a background exactly for the frames it would show through.
#[tokio::test]
async fn a_frame_preview_reports_whether_the_frame_is_transparent() {
    let dir = tempfile::tempdir().unwrap();
    let sources = [
        write(dir.path(), "disposal.gif", &gif_with_disposal()),
        write(dir.path(), "blend.png", &apng_with_blend_and_disposal()),
        write(dir.path(), "transparent.webp", &webp_with_transparency()),
    ];

    let mut seen = Vec::new();
    for path in &sources {
        for (index, frame) in direct_frames(path).iter().enumerate() {
            let preview = frame_preview_cancellable(path.clone(), index as u32, 4, not_cancelled())
                .await
                .unwrap();
            let transparent = frame.to_rgba8().pixels().any(|pixel| pixel[3] < 255);
            assert_eq!(preview.transparent, transparent, "{path}: frame {index}");
            seen.push(transparent);
        }
    }
    assert!(
        seen.contains(&true) && seen.contains(&false),
        "needs both opaque and transparent frames, otherwise there is nothing to tell apart"
    );
}

#[tokio::test]
async fn a_replaced_frame_preview_stops_before_decoding() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "disposal.gif", &gif_with_disposal());

    let error = frame_preview_cancellable(path, 3, 4, Arc::new(AtomicBool::new(true)))
        .await
        .expect_err("a cancelled preview must not be decoded");

    assert_eq!(error.code(), ErrorCode::Cancelled);
}

/// The alpha the dialog assumes before any frame is decoded, read from the header.
#[tokio::test]
async fn the_conversion_source_reports_alpha_from_the_header() {
    let dir = tempfile::tempdir().unwrap();
    let mut reported = BTreeMap::new();
    for name in [
        "clear.ico",
        "clear.tiff",
        "clear.png",
        "plain.png",
        "plain.jpg",
    ] {
        let path = dir.path().join(name);
        let opaque = name.starts_with("plain");
        let image = DynamicImage::ImageRgba8(canvas([10, 20, 30, if opaque { 255 } else { 0 }]));
        if opaque {
            DynamicImage::ImageRgb8(image.to_rgb8())
                .save(&path)
                .unwrap();
        } else {
            image.save(&path).unwrap();
        }

        let source = get_convert_source(path.to_string_lossy().into_owned())
            .await
            .unwrap();
        reported.insert(name, source.has_alpha);
    }
    reported.insert(
        "transparent.gif",
        get_convert_source(write(dir.path(), "transparent.gif", &gif_with_disposal()))
            .await
            .unwrap()
            .has_alpha,
    );
    reported.insert(
        "opaque.gif",
        get_convert_source(write(dir.path(), "opaque.gif", &recolored_gif()))
            .await
            .unwrap()
            .has_alpha,
    );

    assert_eq!(
        reported,
        BTreeMap::from([
            ("clear.ico", true),
            ("clear.png", true),
            ("clear.tiff", true),
            ("opaque.gif", false),
            ("plain.jpg", false),
            ("plain.png", false),
            ("transparent.gif", true),
        ])
    );
}

fn not_cancelled() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

/// Two 4×2 gray pages stored dark on the left and light on the right: the first turned by 180°,
/// the second by 90° clockwise.
#[cfg(windows)]
fn tiff_with_turned_pages(path: &Path) {
    let pixels = [10u8, 10, 200, 200].repeat(2);
    let mut encoder =
        tiff::encoder::TiffEncoder::new(std::fs::File::create(path).unwrap()).unwrap();
    for orientation in [3u16, 6] {
        let mut page = encoder
            .new_image::<tiff::encoder::colortype::Gray8>(4, 2)
            .unwrap();
        page.encoder()
            .write_tag(tiff::tags::Tag::Orientation, orientation)
            .unwrap();
        page.write_data(&pixels).unwrap();
    }
}

#[cfg(windows)]
#[test]
fn every_tiff_page_is_turned_by_its_own_orientation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pages.tiff");
    tiff_with_turned_pages(&path);
    let path = path.to_string_lossy().into_owned();

    let first = extract_frame(&path, 0).unwrap().to_luma8();
    assert_eq!(first.dimensions(), (4, 2));
    assert_eq!(first.as_raw(), &[200, 200, 10, 10, 200, 200, 10, 10]);
    assert_eq!(frame_dimensions(&path, 0), Some((4, 2)));

    let second = extract_frame(&path, 1).unwrap().to_luma8();
    assert_eq!(second.dimensions(), (2, 4));
    assert_eq!(second.as_raw(), &[10, 10, 10, 10, 200, 200, 200, 200]);
    assert_eq!(frame_dimensions(&path, 1), Some((2, 4)));
}

/// A lossless 6×4 JPEG XL animation of three frames, red, green and blue, encoded by libjxl.
const JXL_ANIMATION: &[u8] = &[
    0xFF, 0x0A, 0x18, 0x40, 0x41, 0x13, 0x00, 0x88, 0x09, 0x08, 0x00, 0x01, 0x00, 0x54, 0x00, 0x4B,
    0x18, 0x8B, 0x15, 0xC2, 0x49, 0x42, 0xE5, 0x01, 0xC4, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x30,
    0x1F, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x00, 0x54, 0x00, 0x4B, 0x18, 0x8B, 0x15, 0xC2, 0x49,
    0x42, 0xE5, 0x01, 0x9C, 0x08, 0x00, 0x00, 0x30, 0x1F, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x05, 0x00, 0x54, 0x00, 0x4B, 0x18, 0x8B, 0x15, 0xC2, 0x49, 0x43, 0x59, 0x9E, 0x08, 0x00,
    0x00, 0x30, 0x04, 0x00, 0x00, 0x38, 0x24, 0x00, 0x00, 0x00,
];

const ANIMATION_COLORS: [[u8; 3]; 3] = [[200, 10, 10], [10, 200, 10], [10, 20, 200]];

#[test]
fn jxl_animation_frames_are_paged_by_index() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "animation.jxl", JXL_ANIMATION);

    let info = frame_info(&path).unwrap();
    assert_eq!((info.frame_count, info.kind), (3, FrameKind::Frames));
    for (index, color) in ANIMATION_COLORS.into_iter().enumerate() {
        let index = index as u32;
        let frame = extract_frame(&path, index).unwrap().to_rgb8();
        assert_eq!(frame.dimensions(), (6, 4), "frame {index}");
        assert_eq!(frame.get_pixel(5, 3).0, color, "frame {index}");
        assert_eq!(frame_dimensions(&path, index), Some((6, 4)));
        assert!(
            sequential_frame(&path, "v1", index).unwrap() == extract_frame(&path, index).unwrap()
        );
    }
    assert!(
        extract_frame(&path, 3).is_err(),
        "there is no frame after the last one"
    );
}

/// A HEIF collection of three 8×8 HEVC images, red, green and blue, encoded by libheif.
#[cfg(windows)]
const HEIF_COLLECTION: &[u8] = &[
    0x00, 0x00, 0x00, 0x1C, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
    0x6D, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63, 0x6D, 0x69, 0x61, 0x66, 0x00, 0x00, 0x01, 0xDA,
    0x6D, 0x65, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x21, 0x68, 0x64, 0x6C, 0x72,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x70, 0x69, 0x63, 0x74, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46, 0x69, 0x6C, 0x6F,
    0x63, 0x00, 0x00, 0x00, 0x00, 0x44, 0x40, 0x00, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01,
    0xFE, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x34, 0x00, 0x02, 0x00, 0x00, 0x00,
    0x00, 0x02, 0x32, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x33, 0x00, 0x03, 0x00,
    0x00, 0x00, 0x00, 0x02, 0x65, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x33, 0x00,
    0x00, 0x00, 0x4D, 0x69, 0x69, 0x6E, 0x66, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00,
    0x15, 0x69, 0x6E, 0x66, 0x65, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x68, 0x76, 0x63,
    0x31, 0x00, 0x00, 0x00, 0x00, 0x15, 0x69, 0x6E, 0x66, 0x65, 0x02, 0x00, 0x00, 0x00, 0x00, 0x02,
    0x00, 0x00, 0x68, 0x76, 0x63, 0x31, 0x00, 0x00, 0x00, 0x00, 0x15, 0x69, 0x6E, 0x66, 0x65, 0x02,
    0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x68, 0x76, 0x63, 0x31, 0x00, 0x00, 0x00, 0x00, 0x0E,
    0x70, 0x69, 0x74, 0x6D, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x01, 0x0C, 0x69, 0x70,
    0x72, 0x70, 0x00, 0x00, 0x00, 0xDC, 0x69, 0x70, 0x63, 0x6F, 0x00, 0x00, 0x00, 0x75, 0x68, 0x76,
    0x63, 0x43, 0x01, 0x03, 0x70, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1E, 0xF0,
    0x00, 0xFC, 0xFD, 0xF8, 0xF8, 0x00, 0x00, 0x0F, 0x03, 0x60, 0x00, 0x01, 0x00, 0x18, 0x40, 0x01,
    0x0C, 0x01, 0xFF, 0xFF, 0x03, 0x70, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00,
    0x03, 0x00, 0x1E, 0xBA, 0x02, 0x40, 0x61, 0x00, 0x01, 0x00, 0x29, 0x42, 0x01, 0x01, 0x03, 0x70,
    0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x1E, 0xA0, 0x20, 0x81,
    0x05, 0x96, 0xEA, 0xAE, 0x9A, 0xE6, 0xE0, 0x21, 0xA0, 0xC0, 0x80, 0x00, 0x00, 0x0C, 0x80, 0x00,
    0x00, 0x03, 0x00, 0x84, 0x62, 0x00, 0x01, 0x00, 0x06, 0x44, 0x01, 0xC1, 0x73, 0xC1, 0x89, 0x00,
    0x00, 0x00, 0x13, 0x63, 0x6F, 0x6C, 0x72, 0x6E, 0x63, 0x6C, 0x78, 0x00, 0x01, 0x00, 0x0D, 0x00,
    0x06, 0x80, 0x00, 0x00, 0x00, 0x14, 0x69, 0x73, 0x70, 0x65, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x40, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00, 0x28, 0x63, 0x6C, 0x61, 0x70, 0x00, 0x00,
    0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0xFF, 0xFF,
    0xFF, 0xC8, 0x00, 0x00, 0x00, 0x02, 0xFF, 0xFF, 0xFF, 0xC8, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00,
    0x00, 0x10, 0x70, 0x69, 0x78, 0x69, 0x00, 0x00, 0x00, 0x00, 0x03, 0x08, 0x08, 0x08, 0x00, 0x00,
    0x00, 0x28, 0x69, 0x70, 0x6D, 0x61, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01,
    0x05, 0x81, 0x02, 0x03, 0x05, 0x84, 0x00, 0x02, 0x05, 0x81, 0x02, 0x03, 0x05, 0x84, 0x00, 0x03,
    0x05, 0x81, 0x02, 0x03, 0x05, 0x84, 0x00, 0x00, 0x00, 0xA2, 0x6D, 0x64, 0x61, 0x74, 0x00, 0x00,
    0x00, 0x30, 0x28, 0x01, 0xAF, 0x13, 0x21, 0x66, 0x63, 0x40, 0xF8, 0x10, 0xF7, 0x67, 0xFF, 0xED,
    0xE9, 0xE5, 0xFF, 0x66, 0xA9, 0x3F, 0xF0, 0x5F, 0xB1, 0xE9, 0xCE, 0xC8, 0x47, 0x40, 0xC0, 0xD2,
    0x20, 0x80, 0x9B, 0x40, 0x48, 0x93, 0x5D, 0x50, 0x0B, 0x16, 0x10, 0x80, 0x87, 0x76, 0xA5, 0x56,
    0xDC, 0xF8, 0x00, 0x00, 0x00, 0x2F, 0x28, 0x01, 0xAF, 0x13, 0x21, 0x64, 0x63, 0x40, 0xF8, 0x10,
    0xF7, 0x67, 0xFF, 0x4D, 0x75, 0xFF, 0xB3, 0x12, 0x8F, 0xFB, 0x0B, 0xB1, 0xE9, 0xCE, 0xC8, 0x47,
    0x40, 0xC0, 0xD2, 0x20, 0x80, 0x9B, 0x40, 0x48, 0x93, 0x5D, 0x50, 0x0B, 0x16, 0x10, 0x80, 0x87,
    0x76, 0xA5, 0x56, 0xDC, 0xF8, 0x00, 0x00, 0x00, 0x2F, 0x28, 0x01, 0xAF, 0x13, 0x21, 0x64, 0x63,
    0x40, 0xF5, 0x27, 0x22, 0xFF, 0xFF, 0xB3, 0x50, 0x88, 0x3E, 0x86, 0x60, 0x1F, 0xD6, 0xF6, 0x58,
    0x59, 0xDC, 0xAE, 0x80, 0xC1, 0x5B, 0xF2, 0xFA, 0xC0, 0xF6, 0x64, 0x9B, 0xC0, 0xF3, 0xAA, 0x91,
    0x9E, 0x80, 0x87, 0x69, 0xA7, 0x30, 0x15, 0x78,
];

/// The images come from the system codec. Tolerance: the encoder is lossy, the colors are far
/// apart.
#[cfg(windows)]
#[test]
#[ignore = "needs the HEIF Image Extensions from the Microsoft Store, which CI runners lack"]
fn heif_collection_images_are_paged_by_index() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "collection.heic", HEIF_COLLECTION);

    let info = frame_info(&path).unwrap();
    assert_eq!((info.frame_count, info.kind), (3, FrameKind::Frames));
    for (index, color) in ANIMATION_COLORS.into_iter().enumerate() {
        let index = index as u32;
        let frame = extract_frame(&path, index).unwrap().to_rgb8();
        assert_eq!(frame.dimensions(), (8, 8), "image {index}");
        assert_eq!(frame_dimensions(&path, index), Some((8, 8)));
        let got = frame.get_pixel(4, 4).0;
        for channel in 0..3 {
            assert!(
                got[channel].abs_diff(color[channel]) <= 40,
                "image {index}, channel {channel}: {got:?}"
            );
        }
    }
}
