//! The "Remove" tool on synthetic scenes. It covers what the tool adds to content-aware fill:
//! how a stroke becomes a hole and how a long thin hole is filled.
//!
//! A foreign object of a color absent from the scene always lies under the stroke, so if it
//! shows in the patch a number reveals it.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used)]

use image::{Rgba, RgbaImage};
use rinva_lib::inpaint::{
    FillOptions, RemoveOptions, Sampling, content_aware_fill_with, removal_hole, remove_object,
};

/// Fine random grain, like sand or grass; red is exactly ten above green.
fn grain(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, grain_pixel)
}

fn grain_pixel(x: u32, y: u32) -> Rgba<u8> {
    let mut v = x.wrapping_mul(0x9E37_79B9) ^ y.wrapping_mul(0x85EB_CA6B);
    v ^= v >> 13;
    v = v.wrapping_mul(0xC2B2_AE35);
    v ^= v >> 16;
    let value = (v % 96) as u8;
    Rgba([120 + value, 110 + value, 90 + value, 255])
}

fn grain_and_stripes(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        if x < width / 2 {
            grain_pixel(x, y)
        } else if (x / 8).is_multiple_of(2) {
            Rgba([200, 40, 40, 255])
        } else {
            Rgba([40, 60, 200, 255])
        }
    })
}

/// A stroke: one byte per pixel where `inside` holds.
fn stroke(width: u32, height: u32, inside: impl Fn(f32, f32) -> bool) -> Vec<u8> {
    (0..width * height)
        .map(|i| {
            let (x, y) = ((i % width) as f32, (i / width) as f32);
            if inside(x, y) { 255 } else { 0 }
        })
        .collect()
}

fn wire(
    width: u32,
    height: u32,
    (x0, y0): (f32, f32),
    (x1, y1): (f32, f32),
    thickness: f32,
) -> Vec<u8> {
    let (dx, dy) = (x1 - x0, y1 - y0);
    let length_squared = dx * dx + dy * dy;
    stroke(width, height, |x, y| {
        let t = (((x - x0) * dx + (y - y0) * dy) / length_squared).clamp(0.0, 1.0);
        let (px, py) = (x0 + dx * t, y0 + dy * t);
        (x - px).hypot(y - py) <= thickness / 2.0
    })
}

fn paint(image: &RgbaImage, mask: &[u8], colour: Rgba<u8>) -> RgbaImage {
    let mut out = image.clone();
    for (i, &v) in mask.iter().enumerate() {
        if v > 0 {
            out.put_pixel(i as u32 % image.width(), i as u32 / image.width(), colour);
        }
    }
    out
}

fn remove(image: &RgbaImage, stroke: &[u8]) -> RgbaImage {
    remove_object(image, stroke, &RemoveOptions::default()).expect("nobody cancelled the removal")
}

/// Mean brightness gradient magnitude over the mask pixels; a blurred patch has fewer steps than
/// grain.
fn gradient_energy(image: &RgbaImage, mask: &[u8]) -> f64 {
    let width = image.width();
    let luma = |x: u32, y: u32| -> f64 {
        let p = image.get_pixel(x, y).0;
        0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64
    };
    let mut total = 0.0;
    let mut count = 0.0;
    for (i, &v) in mask.iter().enumerate() {
        let (x, y) = (i as u32 % width, i as u32 / width);
        if v == 0 || x == 0 || y == 0 || x + 1 >= width || y + 1 >= image.height() {
            continue;
        }
        let gx = luma(x + 1, y) - luma(x - 1, y);
        let gy = luma(x, y + 1) - luma(x, y - 1);
        total += (gx * gx + gy * gy).sqrt();
        count += 1.0;
    }
    if count == 0.0 { 0.0 } else { total / count }
}

/// Mask pixels on this side of `split` closer to stripes than to grain, which reveals foreign
/// texture carried in from the other half of the frame.
fn stripes_left_of(image: &RgbaImage, mask: &[u8], split: u32) -> usize {
    let width = image.width();
    mask.iter()
        .enumerate()
        .filter(|&(i, &v)| v > 0 && (i as u32 % width) < split)
        .filter(|&(i, _)| {
            let p = image.get_pixel(i as u32 % width, i as u32 / width).0;
            (p[0] as i32 - p[1] as i32).abs() > 60 || p[2] as i32 - p[0] as i32 > 60
        })
        .count()
}

fn changed_outside(before: &RgbaImage, after: &RgbaImage, hole: &[u8]) -> usize {
    before
        .pixels()
        .zip(after.pixels())
        .zip(hole)
        .filter(|((a, b), v)| **v == 0 && a != b)
        .count()
}

#[test]
fn a_loop_encloses_what_is_inside_and_an_open_arc_does_not() {
    let (width, height) = (40, 40);
    let ring = stroke(width, height, |x, y| {
        (10.0..12.0).contains(&(x - 20.0).hypot(y - 20.0))
    });
    let closed = removal_hole(&ring, width, height);
    assert_eq!(
        closed[20 * 40 + 20],
        255,
        "the middle of the ring did not become part of the hole"
    );
    assert_eq!(
        closed[2 * 40 + 2],
        0,
        "there must be no hole outside the ring"
    );

    let arc = stroke(width, height, |x, y| {
        (10.0..12.0).contains(&(x - 20.0).hypot(y - 20.0)) && x < 30.0
    });
    let open = removal_hole(&arc, width, height);
    assert_eq!(open[20 * 40 + 20], 0, "an open arc encloses nothing");
}

#[test]
fn the_hole_reaches_two_pixels_past_the_stroke() {
    let (width, height) = (20, 20);
    let dot = stroke(width, height, |x, y| x == 10.0 && y == 10.0);
    let hole = removal_hole(&dot, width, height);
    assert_eq!(
        hole[10 * 20 + 12],
        255,
        "the hole did not expand by two pixels"
    );
    assert_eq!(
        hole[12 * 20 + 10],
        255,
        "the hole did not expand by two pixels"
    );
    assert_eq!(
        hole[10 * 20 + 13],
        0,
        "the hole expanded by more than two pixels"
    );
}

/// An object with a soft halo is circled by a ring that does not touch it; object and halo must
/// both go, leaving no trace of red.
#[test]
fn a_circled_object_disappears_with_its_halo() {
    let (width, height) = (160, 160);
    let centre = (80.0f32, 80.0f32);
    let scene = RgbaImage::from_fn(width, height, |x, y| {
        let distance = (x as f32 - centre.0).hypot(y as f32 - centre.1);
        let ground = grain_pixel(x, y);
        let object = (12.0 - distance).clamp(0.0, 2.0) / 2.0;
        let mixed = |channel: usize, red: f32| {
            (ground.0[channel] as f32 * (1.0 - object) + red * object).round() as u8
        };
        Rgba([mixed(0, 230.0), mixed(1, 20.0), mixed(2, 20.0), 255])
    });
    let ring = stroke(width, height, |x, y| {
        (13.0..16.0).contains(&(x - centre.0).hypot(y - centre.1))
    });

    let removed = remove(&scene, &ring);

    let reddish = removed
        .pixels()
        .filter(|p| p.0[0] as i32 - p.0[1] as i32 > 40)
        .count();
    assert_eq!(reddish, 0, "red pixels of the object remain");
    let hole = removal_hole(&ring, width, height);
    assert_eq!(changed_outside(&scene, &removed, &hole), 0);
}

/// The selection bounds the finished hole, including expansion and the circled area: no pixel
/// beyond its edge changes, even if the stroke reaches there.
#[test]
fn the_selection_limits_what_changes() {
    let (width, height) = (120, 120);
    let scene = grain(width, height);
    let ring = stroke(width, height, |x, y| {
        (14.0..18.0).contains(&(x - 60.0).hypot(y - 60.0))
    });
    let scene = paint(&scene, &ring, Rgba([230, 20, 20, 255]));
    let selection = stroke(width, height, |x, _| x < 60.0);

    let removed = remove_object(
        &scene,
        &ring,
        &RemoveOptions {
            limit: Some(&selection),
            ..RemoveOptions::default()
        },
    )
    .expect("nobody cancelled the removal");

    assert_eq!(changed_outside(&scene, &removed, &selection), 0);
    let left_red = (0..height)
        .flat_map(|y| (0..60).map(move |x| (x, y)))
        .filter(|&(x, y)| {
            let p = removed.get_pixel(x, y).0;
            p[0] as i32 - p[1] as i32 > 40
        })
        .count();
    assert_eq!(
        left_red, 0,
        "red pixels of the stroke remain in the selection"
    );
}

/// At 3400×600 the wire frame exceeds two working sides of the engine and the hole is solved in
/// tiles; at 1200×800 in one call.
#[test]
fn a_long_thin_wire_over_grain_disappears() {
    for (width, height) in [(1200, 800), (3400, 600)] {
        let background = grain(width, height);
        let (w, h) = (width as f32, height as f32);
        let line = wire(width, height, (40.0, 40.0), (w - 40.0, h - 40.0), 3.0);
        let scene = paint(&background, &line, Rgba([20, 20, 20, 255]));

        let removed = remove(&scene, &line);

        let hole = removal_hole(&line, width, height);
        let dark = removed.pixels().filter(|p| p.0[0] < 110).count();
        assert_eq!(dark, 0, "{width}×{height}: dark pixels of the wire remain");
        assert_eq!(changed_outside(&scene, &removed, &hole), 0);
        let inside = gradient_energy(&removed, &hole);
        let before = gradient_energy(&background, &hole);
        assert!(
            inside > before * 0.7,
            "{width}×{height}: the grain in the hole blurred: {inside:.2} versus {before:.2}"
        );
    }
}

/// Metric summary, compared with filling the same hole in one engine call. Run manually:
/// `cargo test --profile release-tests --test remove -- --ignored --nocapture`.
#[test]
#[ignore = "diagnostics: prints metrics, checks nothing"]
fn report_metrics() {
    for (name, width, height) in [
        ("1200×800", 1200, 800),
        ("3000×2000", 3000, 2000),
        ("6000×4000", 6000, 4000),
    ] {
        let background = grain_and_stripes(width, height);
        let (w, h) = (width as f32, height as f32);
        let line = wire(
            width,
            height,
            (0.03 * w, 0.05 * h),
            (0.97 * w, 0.95 * h),
            4.0,
        );
        let scene = paint(&background, &line, Rgba([20, 20, 20, 255]));
        let hole = removal_hole(&line, width, height);
        let reference = gradient_energy(&background, &hole);

        let started = std::time::Instant::now();
        let tiled = remove(&scene, &line);
        let tiled_time = started.elapsed();

        let started = std::time::Instant::now();
        let whole = content_aware_fill_with(
            &scene,
            &hole,
            &FillOptions {
                sampling: Sampling::Auto,
                ..FillOptions::default()
            },
        )
        .expect("nobody cancelled the fill");
        let whole_time = started.elapsed();

        for (variant, filled, elapsed) in [
            ("by removal", &tiled, tiled_time),
            ("in one call", &whole, whole_time),
        ] {
            println!(
                "wire {name} {variant}: {} ms, sharpness {:.2} versus {:.2}, stripes in the grain {}",
                elapsed.as_millis(),
                gradient_energy(filled, &hole),
                reference,
                stripes_left_of(filled, &hole, width / 2 - 16),
            );
        }
    }
}
