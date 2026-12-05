//! Frames of a sequential decode session and of the conversion preview must equal plain
//! extraction from frame zero.

// Test data is built in helper functions, which the `clippy.toml` relaxation does not cover.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use image::{DynamicImage, RgbaImage};
use rinva_lib::commands::file_ops::{frame_preview_cancellable, get_convert_source};
use rinva_lib::error::ErrorCode;
use rinva_lib::frames::{extract_frame, frame_dimensions, frame_info, sequential_frame};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

const SIDE: u32 = 8;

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
