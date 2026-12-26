//! Designer timelapse: only the changed frame rectangle is written, and the player must show
//! exactly the frames sent. The clip is decoded by the same `image` as in the viewer, whose
//! frame composer handles disposal and blending.

// Test data is built in helper functions, which the `clippy.toml` relaxation does not cover.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use image::codecs::gif::GifDecoder;
use image::codecs::png::PngDecoder;
use image::{AnimationDecoder, RgbaImage};
use rinva_lib::timelapse::{TimelapseEncoder, TimelapseFormat};
use serde::Serialize;
use std::io::Cursor;

const WIDTH: u32 = 64;
const HEIGHT: u32 = 48;

fn canvas(color: [u8; 4]) -> RgbaImage {
    RgbaImage::from_pixel(WIDTH, HEIGHT, image::Rgba(color))
}

fn painted(base: &RgbaImage, x: u32, y: u32, size: u32, color: [u8; 4]) -> RgbaImage {
    let mut image = base.clone();
    for py in y..y + size {
        for px in x..x + size {
            image.put_pixel(px, py, image::Rgba(color));
        }
    }
    image
}

fn encode(format: TimelapseFormat, frames: &[(RgbaImage, u32)]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder =
        TimelapseEncoder::new(&mut bytes, format, WIDTH, HEIGHT, frames.len() as u32).unwrap();
    for (frame, delay) in frames {
        encoder.push(frame.as_raw(), *delay).unwrap();
    }
    encoder.finish().unwrap();
    bytes
}

/// Frames as the player shows them, with the delay in milliseconds.
fn played(format: TimelapseFormat, bytes: &[u8]) -> Vec<(RgbaImage, u32)> {
    let frames = match format {
        TimelapseFormat::Gif => GifDecoder::new(Cursor::new(bytes))
            .unwrap()
            .into_frames()
            .collect_frames()
            .unwrap(),
        TimelapseFormat::Apng => PngDecoder::new(Cursor::new(bytes))
            .unwrap()
            .apng()
            .unwrap()
            .into_frames()
            .collect_frames()
            .unwrap(),
    };
    frames
        .into_iter()
        .map(|frame| {
            let (numerator, denominator) = frame.delay().numer_denom_ms();
            (frame.into_buffer(), numerator / denominator)
        })
        .collect()
}

fn mean_error(expected: &RgbaImage, actual: impl Iterator<Item = [u8; 3]>) -> f64 {
    let total: u32 = expected
        .pixels()
        .zip(actual)
        .map(|(expected, actual)| {
            (0..3)
                .map(|channel| u32::from(expected[channel].abs_diff(actual[channel])))
                .sum::<u32>()
        })
        .sum();
    f64::from(total) / f64::from(expected.width() * expected.height() * 3)
}

#[derive(Serialize)]
struct StoredFrame {
    left: u16,
    top: u16,
    width: u16,
    height: u16,
    delay: u16,
    dispose: String,
}

/// What the GIF actually stores: frame rectangles before composition.
fn stored_gif_frames(bytes: &[u8]) -> Vec<StoredFrame> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::Indexed);
    let mut decoder = options.read_info(Cursor::new(bytes)).unwrap();
    let mut frames = Vec::new();
    while let Some(frame) = decoder.read_next_frame().unwrap() {
        frames.push(StoredFrame {
            left: frame.left,
            top: frame.top,
            width: frame.width,
            height: frame.height,
            delay: frame.delay,
            dispose: format!("{:?}", frame.dispose),
        });
    }
    frames
}

#[test]
fn gif_stores_only_the_changed_rectangle_of_each_step() {
    let base = canvas([200, 40, 40, 255]);
    let first = painted(&base, 10, 8, 4, [20, 20, 220, 255]);
    let second = painted(&first, 40, 30, 6, [20, 200, 20, 255]);
    let bytes = encode(
        TimelapseFormat::Gif,
        &[(base, 100), (first, 100), (second, 2500)],
    );

    insta::assert_json_snapshot!(stored_gif_frames(&bytes));
}

#[test]
fn gif_plays_back_every_step_and_erasure() {
    let base = canvas([200, 40, 40, 255]);
    let stroke = painted(&base, 10, 8, 4, [20, 20, 220, 255]);
    let erased = painted(&stroke, 30, 20, 8, [0, 0, 0, 0]);
    let after = painted(&erased, 0, 0, 3, [250, 250, 250, 255]);
    let frames = [(base, 100), (stroke, 100), (erased, 100), (after, 2000)];

    let shown = played(TimelapseFormat::Gif, &encode(TimelapseFormat::Gif, &frames));

    assert_eq!(shown.len(), frames.len());
    for (index, ((expected, delay), (actual, actual_delay))) in
        frames.iter().zip(&shown).enumerate()
    {
        assert_eq!(actual_delay, delay, "frame delay {index}");
        assert!(
            actual == expected,
            "frame {index} is shown differently from what was sent"
        );
    }
}

/// A step that leaves the picture unchanged (a selection, a hidden layer) costs no frame; its
/// time goes to the previous one.
#[test]
fn gif_merges_a_repeated_frame_into_a_longer_one() {
    let base = canvas([200, 40, 40, 255]);
    let stroke = painted(&base, 10, 8, 4, [20, 20, 220, 255]);
    let frames = [
        (base.clone(), 100),
        (base, 100),
        (stroke.clone(), 100),
        (stroke, 2000),
    ];

    let shown = played(TimelapseFormat::Gif, &encode(TimelapseFormat::Gif, &frames));

    let delays: Vec<u32> = shown.iter().map(|(_, delay)| *delay).collect();
    assert_eq!(delays, [200, 2100]);
}

/// The numerator of an APNG delay is 16-bit, so at a millisecond denominator it ends at 65.535 s.
#[test]
fn apng_keeps_delays_longer_than_a_minute() {
    let delays = [40, 65_535, 65_536, 90_000, 90_001, 3_600_000];
    let frames: Vec<(RgbaImage, u32)> = delays
        .iter()
        .enumerate()
        .map(|(index, delay)| (canvas([index as u8 * 40, 0, 0, 255]), *delay))
        .collect();

    let shown = played(
        TimelapseFormat::Apng,
        &encode(TimelapseFormat::Apng, &frames),
    );

    let kept: Vec<u32> = shown.iter().map(|(_, delay)| *delay).collect();
    assert_eq!(kept, delays);
}

/// 40 fps is 2.5 cs a frame: rounding each frame alone would stretch the clip by a fifth.
#[test]
fn gif_lasts_as_long_as_the_delays_sent() {
    let first = canvas([200, 40, 40, 255]);
    let second = canvas([20, 20, 220, 255]);
    let frames: Vec<(RgbaImage, u32)> = (0..8)
        .map(|index| {
            let frame = if index % 2 == 0 { &first } else { &second };
            (frame.clone(), 25)
        })
        .collect();

    let shown = played(TimelapseFormat::Gif, &encode(TimelapseFormat::Gif, &frames));

    let delays: Vec<u32> = shown.iter().map(|(_, delay)| *delay).collect();
    assert_eq!(delays, [30, 20, 30, 20, 30, 20, 30, 20]);
}

#[test]
fn gif_lengthens_a_delay_too_short_for_browsers_and_no_other() {
    let first = canvas([200, 40, 40, 255]);
    let second = canvas([20, 20, 220, 255]);
    let frames = [
        (first.clone(), 10),
        (second.clone(), 100),
        (first.clone(), 0),
        (second, 19),
        (first, 100),
    ];

    let shown = played(TimelapseFormat::Gif, &encode(TimelapseFormat::Gif, &frames));

    let delays: Vec<u32> = shown.iter().map(|(_, delay)| *delay).collect();
    assert_eq!(delays, [20, 100, 20, 20, 100]);
}

#[test]
fn gif_quantizes_a_frame_with_more_colors_than_its_palette() {
    let mut gradient = RgbaImage::new(WIDTH, HEIGHT);
    for (x, y, pixel) in gradient.enumerate_pixels_mut() {
        *pixel = image::Rgba([(x * 4) as u8, (y * 5) as u8, ((x + y) * 2) as u8, 255]);
    }

    let shown = played(
        TimelapseFormat::Gif,
        &encode(TimelapseFormat::Gif, &[(gradient.clone(), 100)]),
    );

    let mut reference_pixels = gradient.as_raw().clone();
    let reference =
        gif::Frame::from_rgba_speed(WIDTH as u16, HEIGHT as u16, &mut reference_pixels, 10);
    let palette = reference.palette.as_deref().unwrap();
    let reference_colors: Vec<[u8; 3]> = reference
        .buffer
        .iter()
        .map(|&index| {
            let at = usize::from(index) * 3;
            [palette[at], palette[at + 1], palette[at + 2]]
        })
        .collect();

    let ours = mean_error(
        &gradient,
        shown[0]
            .0
            .pixels()
            .map(|pixel| [pixel[0], pixel[1], pixel[2]]),
    );
    let standard = mean_error(&gradient, reference_colors.into_iter());
    assert!(
        ours <= standard * 1.1,
        "the palette is worse than the stock `gif` one: {ours} versus {standard}"
    );
    assert!(
        shown[0].0.pixels().all(|pixel| pixel.0[3] == 255),
        "an opaque frame must not get holes from the transparent index"
    );
}

#[test]
fn apng_plays_back_semi_transparent_steps_exactly() {
    let base = canvas([0, 0, 0, 0]);
    let stroke = painted(&base, 4, 4, 10, [30, 60, 90, 128]);
    let erased = painted(&stroke, 6, 6, 3, [0, 0, 0, 0]);
    let frames = [
        (base, 100),
        (stroke.clone(), 100),
        (stroke, 100),
        (erased, 2500),
    ];

    let shown = played(
        TimelapseFormat::Apng,
        &encode(TimelapseFormat::Apng, &frames),
    );

    assert_eq!(
        shown.len(),
        frames.len(),
        "APNG declared the frame count in advance"
    );
    for (index, ((expected, delay), (actual, actual_delay))) in
        frames.iter().zip(&shown).enumerate()
    {
        assert_eq!(actual_delay, delay, "frame delay {index}");
        assert!(
            actual == expected,
            "frame {index} is shown differently from what was sent"
        );
    }
}

#[test]
fn apng_refuses_to_finish_with_fewer_frames_than_announced() {
    let mut bytes = Vec::new();
    let mut encoder =
        TimelapseEncoder::new(&mut bytes, TimelapseFormat::Apng, WIDTH, HEIGHT, 3).unwrap();
    encoder.push(canvas([1, 2, 3, 255]).as_raw(), 100).unwrap();

    assert!(encoder.finish().is_err());
}

#[test]
fn frame_of_another_size_is_refused() {
    let mut bytes = Vec::new();
    let mut encoder =
        TimelapseEncoder::new(&mut bytes, TimelapseFormat::Gif, WIDTH, HEIGHT, 1).unwrap();

    assert!(encoder.push(&[0; 16], 100).is_err());
}
