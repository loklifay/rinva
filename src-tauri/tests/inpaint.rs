//! Content-aware fill on synthetic scenes where the right answer is measurable: horizon shift,
//! colors outside the source palette, lost sharpness, brightness step at the seam.
//!
//! A foreign object always lies under the mask ([`cut_out`]); otherwise the suite stays green
//! even when the algorithm peeks under the mask. Thresholds have headroom: the tests catch
//! breakage, not tenths of a percent.

// Clippy treats only `#[test]` functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used)]

use image::{Rgba, RgbaImage};
use rinva_lib::inpaint::{
    ColorAdaptation, FillOptions, RotationAdaptation, Sampling, content_aware_fill,
    content_aware_fill_with, expand_mask,
};

struct Hole {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

fn rect_mask(width: u32, height: u32, hole: &Hole) -> Vec<u8> {
    let mut mask = vec![0u8; (width * height) as usize];
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width {
            mask[(y * width + x) as usize] = 255;
        }
    }
    mask
}

/// The color occurs in no scene, so if it shows in the patch the palette check fails.
fn cut_out(image: &RgbaImage, hole: &Hole) -> RgbaImage {
    let mut out = image.clone();
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width {
            out.put_pixel(x, y, Rgba([255, 0, 255, 255]));
        }
    }
    out
}

fn fill(image: &RgbaImage, hole: &Hole) -> RgbaImage {
    let mask = rect_mask(image.width(), image.height(), hole);
    content_aware_fill(&cut_out(image, hole), &mask)
}

/// `None` is returned only on cancellation, and nothing cancels here.
fn fill_with(image: &RgbaImage, mask: &[u8], options: &FillOptions<'_>) -> RgbaImage {
    content_aware_fill_with(image, mask, options).expect("nobody cancelled the fill")
}

fn horizon(width: u32, height: u32, split: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |_, y| {
        if y < split {
            Rgba([120, 170, 220, 255])
        } else {
            Rgba([60, 110, 60, 255])
        }
    })
}

fn diagonal(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        if x + y < width {
            Rgba([210, 200, 170, 255])
        } else {
            Rgba([70, 70, 90, 255])
        }
    })
}

fn stripes(width: u32, height: u32, period: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, _| {
        if (x / (period / 2)).is_multiple_of(2) {
            Rgba([200, 40, 40, 255])
        } else {
            Rgba([40, 60, 200, 255])
        }
    })
}

fn checker(width: u32, height: u32, cell: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        if ((x / cell) + (y / cell)).is_multiple_of(2) {
            Rgba([230, 230, 230, 255])
        } else {
            Rgba([40, 40, 40, 255])
        }
    })
}

/// A coordinate hash instead of an RNG, so the scene is identical on every run.
fn grain(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        let mut v = x.wrapping_mul(0x9E37_79B9) ^ y.wrapping_mul(0x85EB_CA6B);
        v ^= v >> 13;
        v = v.wrapping_mul(0xC2B2_AE35);
        v ^= v >> 16;
        let value = (v % 96) as u8;
        Rgba([120 + value, 110 + value, 90 + value, 255])
    })
}

fn wall_and_floor(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        if y > height / 2 {
            Rgba([90, 80, 70, 255])
        } else if x < width / 2 {
            Rgba([200, 195, 185, 255])
        } else {
            Rgba([150, 148, 140, 255])
        }
    })
}

/// The lighting gradient leaves no exact copy of the needed spot in the image.
fn sloped_band(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        let shade = (x + y) / 6;
        let on_band = (y as i32 - (height as i32 / 4 + x as i32 / 3)).abs() < 6;
        if on_band {
            Rgba([
                (40 + shade) as u8,
                (40 + shade) as u8,
                (200 - shade / 2) as u8,
                255,
            ])
        } else {
            Rgba([
                (160 + shade) as u8,
                (150 + shade) as u8,
                (140 + shade) as u8,
                255,
            ])
        }
    })
}

/// A seam is most visible on a smooth gradient.
fn lighting_gradient(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        let v = (120 + (x + y) / 4) as u8;
        Rgba([v, v, v, 255])
    })
}

fn half_transparent(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, _| {
        if x % 8 < 4 {
            Rgba([200, 60, 60, 255])
        } else {
            Rgba([200, 60, 60, 40])
        }
    })
}

/// Largest deviation of the color boundary from `split` over the hole's columns.
fn horizon_offset(image: &RgbaImage, hole: &Hole, split: u32) -> i64 {
    let top = [120i32, 170, 220];
    let mut worst = 0i64;

    for x in hole.x..hole.x + hole.width {
        let mut edge = None;
        for y in hole.y..hole.y + hole.height {
            let p = image.get_pixel(x, y).0;
            let to_top = (p[0] as i32 - top[0]).abs()
                + (p[1] as i32 - top[1]).abs()
                + (p[2] as i32 - top[2]).abs();
            if to_top > 150 {
                edge = Some(y);
                break;
            }
        }
        let found = edge.unwrap_or(hole.y + hole.height) as i64;
        worst = worst.max((found - split as i64).abs());
    }

    worst
}

/// Largest distance from a filled pixel to the nearest palette color.
fn palette_distance(image: &RgbaImage, hole: &Hole, palette: &[[u8; 3]]) -> i32 {
    let mut worst = 0;
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width {
            let p = image.get_pixel(x, y).0;
            let nearest = palette
                .iter()
                .map(|c| {
                    (p[0] as i32 - c[0] as i32).abs()
                        + (p[1] as i32 - c[1] as i32).abs()
                        + (p[2] as i32 - c[2] as i32).abs()
                })
                .min()
                .unwrap_or(i32::MAX);
            worst = worst.max(nearest);
        }
    }
    worst
}

/// Mean brightness gradient magnitude; a blurred patch scores lower than texture.
fn gradient_energy(image: &RgbaImage, x0: u32, y0: u32, width: u32, height: u32) -> f64 {
    let luma = |x: u32, y: u32| -> f64 {
        let p = image.get_pixel(x, y).0;
        0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64
    };

    let mut total = 0.0;
    let mut count = 0.0;
    for y in y0 + 1..y0 + height - 1 {
        for x in x0 + 1..x0 + width - 1 {
            let gx = luma(x + 1, y) - luma(x - 1, y);
            let gy = luma(x, y + 1) - luma(x, y - 1);
            total += (gx * gx + gy * gy).sqrt();
            count += 1.0;
        }
    }

    if count == 0.0 { 0.0 } else { total / count }
}

/// Mean brightness step between neighbors on either side of the hole boundary.
fn seam_step(image: &RgbaImage, hole: &Hole) -> f64 {
    let luma = |x: u32, y: u32| -> f64 {
        let p = image.get_pixel(x, y).0;
        0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64
    };

    let mut total = 0.0;
    let mut count = 0.0;

    for x in hole.x..hole.x + hole.width {
        if hole.y > 0 {
            total += (luma(x, hole.y) - luma(x, hole.y - 1)).abs();
            count += 1.0;
        }
        if hole.y + hole.height < image.height() {
            total += (luma(x, hole.y + hole.height - 1) - luma(x, hole.y + hole.height)).abs();
            count += 1.0;
        }
    }
    for y in hole.y..hole.y + hole.height {
        if hole.x > 0 {
            total += (luma(hole.x, y) - luma(hole.x - 1, y)).abs();
            count += 1.0;
        }
        if hole.x + hole.width < image.width() {
            total += (luma(hole.x + hole.width - 1, y) - luma(hole.x + hole.width, y)).abs();
            count += 1.0;
        }
    }

    if count == 0.0 { 0.0 } else { total / count }
}

/// Share of hole columns where a bluish band pixel was found.
fn band_coverage(image: &RgbaImage, hole: &Hole) -> f64 {
    let mut hit = 0.0;
    for x in hole.x..hole.x + hole.width {
        let found = (hole.y..hole.y + hole.height).any(|y| {
            let p = image.get_pixel(x, y).0;
            p[2] as i32 - p[0] as i32 > 60
        });
        if found {
            hit += 1.0;
        }
    }
    hit / hole.width as f64
}

fn alpha_range(image: &RgbaImage, hole: &Hole) -> (u8, u8) {
    let mut low = 255u8;
    let mut high = 0u8;
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width {
            let a = image.get_pixel(x, y).0[3];
            low = low.min(a);
            high = high.max(a);
        }
    }
    (low, high)
}

/// A fill that peeks under the mask looks flawless on synthetic scenes but on a real photo
/// searches for pieces resembling the removed object.
#[test]
fn the_fill_does_not_look_under_the_mask() {
    let scene = horizon(96, 96, 48);
    let hole = Hole {
        x: 30,
        y: 30,
        width: 36,
        height: 36,
    };
    let mask = rect_mask(96, 96, &hole);

    let over_the_truth = content_aware_fill(&scene, &mask);
    let over_an_object = content_aware_fill(&cut_out(&scene, &hole), &mask);

    assert_eq!(
        over_the_truth.into_raw(),
        over_an_object.into_raw(),
        "the fill changed because of what lay under the mask"
    );
}

/// Random probes come from a hash of the target index, not a shared generator.
#[test]
fn the_fill_does_not_depend_on_the_thread_count() {
    let scene = stripes(96, 96, 16);
    let hole = Hole {
        x: 30,
        y: 28,
        width: 34,
        height: 36,
    };
    let mask = rect_mask(96, 96, &hole);
    let damaged = cut_out(&scene, &hole);

    let single = rayon::ThreadPoolBuilder::new()
        .num_threads(1)
        .build()
        .expect("single-threaded rayon pool")
        .install(|| content_aware_fill(&damaged, &mask));
    let parallel = content_aware_fill(&damaged, &mask);

    assert_eq!(
        single.into_raw(),
        parallel.into_raw(),
        "the fill on one thread differs from the fill on all threads"
    );
}

#[test]
fn sloped_band_continues_through_the_hole() {
    let image = sloped_band(96, 96);
    let hole = Hole {
        x: 30,
        y: 20,
        width: 40,
        height: 40,
    };
    let filled = fill(&image, &hole);

    let coverage = band_coverage(&filled, &hole);
    assert!(
        coverage > 0.8,
        "the slanted stripe broke: it is visible in only {:.0}% of hole columns",
        coverage * 100.0
    );
}

#[test]
fn large_hole_keeps_the_horizon() {
    // The hole exceeds a third of the frame, so the coarse-level start of the fill matters.
    let image = horizon(96, 96, 48);
    let hole = Hole {
        x: 18,
        y: 18,
        width: 60,
        height: 60,
    };
    let filled = fill(&image, &hole);

    let offset = horizon_offset(&filled, &hole, 48);
    assert!(
        offset <= 4,
        "in the large hole the horizon shifted by {offset} px"
    );

    let distance = palette_distance(&filled, &hole, &[[120, 170, 220], [60, 110, 60]]);
    assert!(
        distance <= 60,
        "invented colors appeared in the large hole: {distance}"
    );
}

#[test]
fn wall_floor_junction_survives() {
    let image = wall_and_floor(96, 96);
    let hole = Hole {
        x: 24,
        y: 24,
        width: 48,
        height: 48,
    };
    let filled = fill(&image, &hole);

    let distance = palette_distance(
        &filled,
        &hole,
        &[[90, 80, 70], [200, 195, 185], [150, 148, 140]],
    );
    assert!(
        distance <= 60,
        "colors mixed at the wall-floor junction: {distance}"
    );
}

#[test]
fn horizon_stays_straight_through_the_hole() {
    let image = horizon(96, 96, 48);
    let hole = Hole {
        x: 30,
        y: 30,
        width: 36,
        height: 36,
    };
    let filled = fill(&image, &hole);

    let offset = horizon_offset(&filled, &hole, 48);
    assert!(
        offset <= 3,
        "the horizon inside the hole shifted by {offset} px, the line does not continue"
    );
}

/// Edge-in filling compares only known pixels around the patch center, so a "grass below, sky
/// in the middle" patch matches like pure grass; hence every pixel is checked.
#[test]
fn ground_below_the_horizon_gets_no_sky() {
    let sky = [120, 170, 220, 255];
    let ground = [60, 110, 60, 255];
    let image = horizon(96, 96, 48);
    let hole = Hole {
        x: 30,
        y: 30,
        width: 36,
        height: 36,
    };
    let filled = fill(&image, &hole);

    let mut misplaced = 0;
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width {
            let wanted = if y < 48 { sky } else { ground };
            if filled.get_pixel(x, y).0 != wanted {
                misplaced += 1;
            }
        }
    }
    assert_eq!(
        misplaced, 0,
        "{misplaced} px landed on the wrong side of the horizon"
    );
}

#[test]
fn diagonal_edge_survives() {
    let image = diagonal(96, 96);
    let hole = Hole {
        x: 34,
        y: 34,
        width: 28,
        height: 28,
    };
    let filled = fill(&image, &hole);

    // The sloped boundary position is not checked, only the palette and non-uniformity.
    let distance = palette_distance(&filled, &hole, &[[210, 200, 170], [70, 70, 90]]);
    assert!(
        distance <= 90,
        "the patch has colors that are not in the source: {distance}"
    );

    let inside = gradient_energy(&filled, hole.x, hole.y, hole.width, hole.height);
    assert!(
        inside > 1.0,
        "the patch on the slanted boundary came out flat: energy {inside:.2}"
    );
}

#[test]
fn stripes_keep_their_colours_and_sharpness() {
    let image = stripes(96, 96, 16);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 32,
        height: 32,
    };
    let filled = fill(&image, &hole);

    let distance = palette_distance(&filled, &hole, &[[200, 40, 40], [40, 60, 200]]);
    assert!(distance <= 90, "the stripe colors drifted: {distance}");

    // The same rectangle: elsewhere the window would contain a different number of transitions.
    let inside = gradient_energy(&filled, hole.x, hole.y, hole.width, hole.height);
    let before = gradient_energy(&image, hole.x, hole.y, hole.width, hole.height);
    assert!(
        inside > before * 0.85,
        "the patch is blurred: {inside:.2} versus {before:.2} at the same place"
    );
}

#[test]
fn checker_phase_does_not_smear() {
    let image = checker(96, 96, 8);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 32,
        height: 32,
    };
    let filled = fill(&image, &hole);

    let distance = palette_distance(&filled, &hole, &[[230, 230, 230], [40, 40, 40]]);
    assert!(
        distance <= 120,
        "the checkerboard blurred into gray: {distance}"
    );

    let inside = gradient_energy(&filled, hole.x, hole.y, hole.width, hole.height);
    let before = gradient_energy(&image, hole.x, hole.y, hole.width, hole.height);
    assert!(
        inside > before * 0.85,
        "the cell blurred: {inside:.2} versus {before:.2} at the same place"
    );
}

#[test]
fn fine_grain_is_not_averaged_away() {
    // Fine grain has no "right" candidate for hard voting.
    let image = grain(96, 96);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 32,
        height: 32,
    };
    let filled = fill(&image, &hole);

    let inside = gradient_energy(&filled, hole.x, hole.y, hole.width, hole.height);
    let before = gradient_energy(&image, hole.x, hole.y, hole.width, hole.height);
    assert!(
        inside > before * 0.7,
        "the grain averaged into a smooth blob: {inside:.2} versus {before:.2}"
    );
}

#[test]
fn flat_area_has_no_visible_seam() {
    let image = lighting_gradient(96, 96);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 28,
        height: 28,
    };
    let filled = fill(&image, &hole);

    let seam = seam_step(&filled, &hole);
    assert!(
        seam < 6.0,
        "a seam is visible at the patch boundary: jump {seam:.2}"
    );
}

#[test]
fn transparency_is_carried_into_the_hole() {
    let image = half_transparent(96, 96);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 24,
        height: 24,
    };
    let filled = fill(&image, &hole);

    let (low, high) = alpha_range(&filled, &hole);
    assert!(
        low < 128 && high > 200,
        "transparency did not carry over: alpha in the hole from {low} to {high}"
    );
}

/// Metric summary over all scenes; run manually when changing the algorithm:
/// `cargo test --test inpaint -- --ignored --nocapture`.
#[test]
#[ignore = "diagnostics: prints metrics, checks nothing"]
fn report_metrics() {
    let hole = Hole {
        x: 32,
        y: 32,
        width: 32,
        height: 32,
    };

    let big = Hole {
        x: 18,
        y: 18,
        width: 60,
        height: 60,
    };
    let big_filled = fill(&horizon(96, 96, 48), &big);
    println!(
        "large hole: shift {} px, palette {}",
        horizon_offset(&big_filled, &big, 48),
        palette_distance(&big_filled, &big, &[[120, 170, 220], [60, 110, 60]])
    );

    let band_hole = Hole {
        x: 30,
        y: 20,
        width: 40,
        height: 40,
    };
    let band_filled = fill(&sloped_band(96, 96), &band_hole);
    println!(
        "slanted stripe: visible in {:.0}% of hole columns",
        band_coverage(&band_filled, &band_hole) * 100.0
    );

    let junction_hole = Hole {
        x: 24,
        y: 24,
        width: 48,
        height: 48,
    };
    let junction_filled = fill(&wall_and_floor(96, 96), &junction_hole);
    println!(
        "wall-floor junction: palette {}",
        palette_distance(
            &junction_filled,
            &junction_hole,
            &[[90, 80, 70], [200, 195, 185], [150, 148, 140]]
        )
    );

    let horizon_hole = Hole {
        x: 30,
        y: 30,
        width: 36,
        height: 36,
    };
    let horizon_filled = fill(&horizon(96, 96, 48), &horizon_hole);
    println!(
        "horizon: shift {} px, seam {:.2}",
        horizon_offset(&horizon_filled, &horizon_hole, 48),
        seam_step(&horizon_filled, &horizon_hole)
    );

    let stripes_image = stripes(96, 96, 16);
    let stripes_filled = fill(&stripes_image, &hole);
    println!(
        "stripes: palette {}, sharpness {:.2} versus {:.2}, seam {:.2}",
        palette_distance(&stripes_filled, &hole, &[[200, 40, 40], [40, 60, 200]]),
        gradient_energy(&stripes_filled, hole.x, hole.y, hole.width, hole.height),
        gradient_energy(&stripes_image, hole.x, hole.y, hole.width, hole.height),
        seam_step(&stripes_filled, &hole)
    );

    let checker_image = checker(96, 96, 8);
    let checker_filled = fill(&checker_image, &hole);
    println!(
        "checkerboard: palette {}, sharpness {:.2} versus {:.2}",
        palette_distance(&checker_filled, &hole, &[[230, 230, 230], [40, 40, 40]]),
        gradient_energy(&checker_filled, hole.x, hole.y, hole.width, hole.height),
        gradient_energy(&checker_image, hole.x, hole.y, hole.width, hole.height)
    );

    let grain_image = grain(96, 96);
    let grain_filled = fill(&grain_image, &hole);
    println!(
        "grain: sharpness {:.2} versus {:.2}",
        gradient_energy(&grain_filled, hole.x, hole.y, hole.width, hole.height),
        gradient_energy(&grain_image, hole.x, hole.y, hole.width, hole.height)
    );

    let diagonal_image = diagonal(96, 96);
    let diagonal_filled = fill(&diagonal_image, &hole);
    println!(
        "diagonal: palette {}, sharpness {:.2}, seam {:.2}",
        palette_distance(&diagonal_filled, &hole, &[[210, 200, 170], [70, 70, 90]]),
        gradient_energy(&diagonal_filled, hole.x, hole.y, hole.width, hole.height),
        seam_step(&diagonal_filled, &hole)
    );

    let gradient_hole = Hole {
        x: 32,
        y: 32,
        width: 28,
        height: 28,
    };
    println!(
        "lighting gradient: seam {:.2}",
        seam_step(
            &fill(&lighting_gradient(96, 96), &gradient_hole),
            &gradient_hole
        )
    );

    let (low, high) = alpha_range(&fill(&half_transparent(96, 96), &hole), &hole);
    println!("transparency: alpha in the hole from {low} to {high} (40 and 255 in the source)");

    // Samples are confined to the far bright part, so every color adaptation step shows.
    let lit_hole = Hole {
        x: 40,
        y: 32,
        width: 32,
        height: 32,
    };
    let lit = lit_stripes(320, 96);
    let lit_mask = rect_mask(320, 96, &lit_hole);
    let lit_damaged = cut_out(&lit, &lit_hole);
    let lit_region = region_mask(320, 96, 240);
    for (name, adaptation) in [
        ("none", ColorAdaptation::None),
        ("default", ColorAdaptation::Default),
        ("high", ColorAdaptation::High),
        ("very high", ColorAdaptation::VeryHigh),
    ] {
        let filled = fill_with(
            &lit_damaged,
            &lit_mask,
            &FillOptions {
                sampling: Sampling::Region(&lit_region),
                color_adaptation: adaptation,
                ..FillOptions::default()
            },
        );
        println!(
            "color adaptation ({name}): seam {:.2}, sharpness {:.2} versus {:.2}",
            seam_step(&filled, &lit_hole),
            gradient_energy(
                &filled,
                lit_hole.x,
                lit_hole.y,
                lit_hole.width,
                lit_hole.height
            ),
            gradient_energy(
                &lit,
                lit_hole.x,
                lit_hole.y,
                lit_hole.width,
                lit_hole.height
            )
        );
    }

    // Samples are confined to the vertical-stripe left part, so rotation and scale steps show.
    let tilted = turned_stripes(20.0, 1.0);
    let wider = turned_stripes(0.0, 1.25);
    for (name, rotation) in [
        ("none", RotationAdaptation::None),
        ("low", RotationAdaptation::Low),
        ("medium", RotationAdaptation::Medium),
        ("high", RotationAdaptation::High),
        ("full", RotationAdaptation::Full),
    ] {
        for max_work_side in [FillOptions::default().max_work_side, 96] {
            let filled = fill_from_the_left(
                &tilted,
                FillOptions {
                    rotation,
                    max_work_side,
                    ..FillOptions::default()
                },
            );
            println!(
                "stripes at 20°, rotation ({name}), level up to {max_work_side}: error {:.2}, sharpness {:.2} versus {:.2}",
                mean_error(&filled, &tilted, &TURNED_HOLE),
                gradient_energy(&filled, TURNED_HOLE.x, TURNED_HOLE.y, 32, 32),
                gradient_energy(&tilted, TURNED_HOLE.x, TURNED_HOLE.y, 32, 32)
            );
        }
    }
    let across = turned_stripes(90.0, 1.0);
    for (name, rotation) in [
        ("none", RotationAdaptation::None),
        ("full", RotationAdaptation::Full),
    ] {
        let filled = fill_from_the_left(
            &across,
            FillOptions {
                rotation,
                ..FillOptions::default()
            },
        );
        println!(
            "stripes at 90°, rotation ({name}): error {:.2}",
            mean_error(&filled, &across, &TURNED_HOLE)
        );
    }
    for scale in [false, true] {
        let filled = fill_from_the_left(
            &wider,
            FillOptions {
                scale,
                ..FillOptions::default()
            },
        );
        println!(
            "stripes a quarter wider, scale {scale}: error {:.2}",
            mean_error(&filled, &wider, &TURNED_HOLE)
        );
    }
}

/// Flat background with a "far" patch of another color at the right edge; that color is absent
/// near the hole and can come only from the allowed region.
fn far_material(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, _| {
        if x < width * 3 / 4 {
            Rgba([150, 150, 150, 255])
        } else {
            Rgba([40, 170, 80, 255])
        }
    })
}

fn region_mask(width: u32, height: u32, from_x: u32) -> Vec<u8> {
    let mut region = vec![0u8; (width * height) as usize];
    for y in 0..height {
        for x in from_x..width {
            region[(y * width + x) as usize] = 255;
        }
    }
    region
}

/// Hole detail must come from the source resolution: a stretched low-level solution loses about
/// three quarters of the grain gradient energy.
#[test]
fn detail_survives_a_reduced_working_level() {
    let image = grain(96, 96);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 32,
        height: 32,
    };
    let options = FillOptions {
        sampling: Sampling::Nearby,
        max_work_side: 48,
        ..FillOptions::default()
    };
    let filled = fill_with(&cut_out(&image, &hole), &rect_mask(96, 96, &hole), &options);

    let inside = gradient_energy(&filled, hole.x, hole.y, hole.width, hole.height);
    let before = gradient_energy(&image, hole.x, hole.y, hole.width, hole.height);
    assert!(
        inside > before * 0.6,
        "the patch from the reduced level lost the grain: {inside:.2} versus {before:.2}"
    );
}

#[test]
fn sampling_region_decides_where_the_content_comes_from() {
    let image = far_material(320, 96);
    let hole = Hole {
        x: 40,
        y: 32,
        width: 32,
        height: 32,
    };
    let mask = rect_mask(320, 96, &hole);
    let damaged = cut_out(&image, &hole);

    // Color adaptation would pull the patch toward the surrounding color.
    let region = region_mask(320, 96, 240);
    let options = FillOptions {
        sampling: Sampling::Region(&region),
        color_adaptation: ColorAdaptation::None,
        ..FillOptions::default()
    };
    let from_region = fill_with(&damaged, &mask, &options);
    let distance = palette_distance(&from_region, &hole, &[[40, 170, 80]]);
    assert!(
        distance <= 30,
        "the fill took content from outside the allowed area: {distance}"
    );

    let nearby = content_aware_fill(&damaged, &mask);
    let distance = palette_distance(&nearby, &hole, &[[150, 150, 150]]);
    assert!(
        distance <= 10,
        "the regular fill went beyond the window around the selection: {distance}"
    );
}

#[test]
fn whole_layer_sampling_still_picks_what_fits() {
    let image = far_material(320, 96);
    let hole = Hole {
        x: 40,
        y: 32,
        width: 32,
        height: 32,
    };
    let options = FillOptions {
        sampling: Sampling::WholeLayer,
        ..FillOptions::default()
    };
    let filled = fill_with(
        &cut_out(&image, &hole),
        &rect_mask(320, 96, &hole),
        &options,
    );

    let distance = palette_distance(&filled, &hole, &[[150, 150, 150]]);
    assert!(
        distance <= 10,
        "the fill from the whole layer brought foreign material into the hole: {distance}"
    );
}

/// Stripes under a strong left-to-right lighting gradient: the same pattern, twice as bright at
/// the right edge as at the left.
fn lit_stripes(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, _| {
        let stripe = if (x / 8).is_multiple_of(2) { 1.0 } else { 0.72 };
        let light = 60.0 + 150.0 * (x as f32 / width as f32);
        let v = (light * stripe) as u8;
        Rgba([v, v, v, 255])
    })
}

/// A sawtooth whose right half mirrors the left, so a hole on the right can be filled from the
/// left half only when mirrored.
fn mirrored_saw(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, _| {
        let half = width / 2;
        let along = if x < half { x } else { width - 1 - x };
        let v = (40 + (along % 16) * 12) as u8;
        Rgba([v, v, v, 255])
    })
}

/// Mean horizontal brightness slope in the hole, ignoring jumps at sawtooth period joins; the
/// direction matters, not the height.
fn mean_slope(image: &RgbaImage, hole: &Hole) -> f64 {
    let mut total = 0.0;
    let mut count = 0.0;
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width - 1 {
            let left = image.get_pixel(x, y).0[0] as f64;
            let right = image.get_pixel(x + 1, y).0[0] as f64;
            if (right - left).abs() > 40.0 {
                continue;
            }
            total += right - left;
            count += 1.0;
        }
    }
    if count == 0.0 { 0.0 } else { total / count }
}

/// Samples are confined to the right quarter, where the same texture is twice as bright;
/// without adaptation the patch appears as a bright spot.
#[test]
fn colour_adaptation_hides_a_lighting_seam() {
    let image = lit_stripes(320, 96);
    let hole = Hole {
        x: 40,
        y: 32,
        width: 32,
        height: 32,
    };
    let mask = rect_mask(320, 96, &hole);
    let damaged = cut_out(&image, &hole);
    let region = region_mask(320, 96, 240);

    let raw = fill_with(
        &damaged,
        &mask,
        &FillOptions {
            sampling: Sampling::Region(&region),
            color_adaptation: ColorAdaptation::None,
            ..FillOptions::default()
        },
    );
    let adapted = fill_with(
        &damaged,
        &mask,
        &FillOptions {
            sampling: Sampling::Region(&region),
            color_adaptation: ColorAdaptation::VeryHigh,
            ..FillOptions::default()
        },
    );

    let before = seam_step(&raw, &hole);
    let after = seam_step(&adapted, &hole);
    assert!(
        after < before * 0.5,
        "color adaptation did not remove the seam: was {before:.2}, now {after:.2}"
    );

    let sharpness = gradient_energy(&adapted, hole.x, hole.y, hole.width, hole.height);
    let before = gradient_energy(&image, hole.x, hole.y, hole.width, hole.height);
    assert!(
        sharpness > before * 0.5,
        "color adaptation blurred the stripes: {sharpness:.2} versus {before:.2}"
    );
}

#[test]
fn colour_adaptation_leaves_a_matching_patch_alone() {
    let image = RgbaImage::from_pixel(96, 96, Rgba([90, 140, 60, 255]));
    let hole = Hole {
        x: 32,
        y: 32,
        width: 24,
        height: 24,
    };
    let filled = fill_with(
        &cut_out(&image, &hole),
        &rect_mask(96, 96, &hole),
        &FillOptions {
            color_adaptation: ColorAdaptation::VeryHigh,
            ..FillOptions::default()
        },
    );

    let distance = palette_distance(&filled, &hole, &[[90, 140, 60]]);
    assert!(distance <= 2, "the flat image changed color: {distance}");
}

#[test]
fn mirrored_samples_turn_the_pattern_the_right_way() {
    let image = mirrored_saw(192, 96);
    let hole = Hole {
        x: 120,
        y: 32,
        width: 24,
        height: 24,
    };
    let mask = rect_mask(192, 96, &hole);
    let damaged = cut_out(&image, &hole);

    // The sawtooth rises on the left and must fall in the hole.
    let mut region = vec![0u8; 192 * 96];
    for y in 0..96 {
        for x in 0..96 {
            region[y * 192 + x] = 255;
        }
    }

    let straight = fill_with(
        &damaged,
        &mask,
        &FillOptions {
            sampling: Sampling::Region(&region),
            color_adaptation: ColorAdaptation::None,
            ..FillOptions::default()
        },
    );
    let mirrored = fill_with(
        &damaged,
        &mask,
        &FillOptions {
            sampling: Sampling::Region(&region),
            color_adaptation: ColorAdaptation::None,
            mirror: true,
            ..FillOptions::default()
        },
    );

    let wanted = mean_slope(&image, &hole);
    assert!(
        wanted < -3.0,
        "the scene is built wrongly: slant {wanted:.2}"
    );
    assert!(
        mean_slope(&mirrored, &hole) < wanted * 0.5,
        "even with mirroring the saw still points the wrong way: {:.2} where {wanted:.2} is needed",
        mean_slope(&mirrored, &hole)
    );
    assert!(
        mean_slope(&straight, &hole) > mean_slope(&mirrored, &hole),
        "without mirroring the result must be worse: {:.2} versus {:.2}",
        mean_slope(&straight, &hole),
        mean_slope(&mirrored, &hole)
    );
}

/// Scene boundary of [`turned_stripes`]; samples are allowed only to its left.
const TURNED_SPLIT: u32 = 96;

const TURNED_HOLE: Hole = Hole {
    x: 144,
    y: 48,
    width: 32,
    height: 32,
};

/// A 224×128 stripe frame: vertical with period 12 left of [`TURNED_SPLIT`], rotated by `angle`
/// with period `12 · factor` on the right, so the left can fill a hole there only when rotated
/// or stretched.
fn turned_stripes(angle: f32, factor: f32) -> RgbaImage {
    let (sin, cos) = angle.to_radians().sin_cos();
    RgbaImage::from_fn(224, 128, |x, y| {
        let (along, period) = if x < TURNED_SPLIT {
            (x as f32, 12.0)
        } else {
            (x as f32 * cos + y as f32 * sin, 12.0 * factor)
        };
        if (along / (period / 2.0)).floor().rem_euclid(2.0) == 0.0 {
            Rgba([210, 190, 60, 255])
        } else {
            Rgba([50, 70, 150, 255])
        }
    })
}

fn mean_error(filled: &RgbaImage, truth: &RgbaImage, hole: &Hole) -> f64 {
    let luma = |p: [u8; 4]| 0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64;
    let mut total = 0.0;
    for y in hole.y..hole.y + hole.height {
        for x in hole.x..hole.x + hole.width {
            total += (luma(filled.get_pixel(x, y).0) - luma(truth.get_pixel(x, y).0)).abs();
        }
    }
    total / (hole.width * hole.height) as f64
}

/// Fills [`TURNED_HOLE`] with samples confined left of [`TURNED_SPLIT`]. Color adaptation is
/// off so the test sees where and how the pattern was taken.
fn fill_from_the_left(scene: &RgbaImage, options: FillOptions<'_>) -> RgbaImage {
    let (width, height) = scene.dimensions();
    let mut region = vec![0u8; (width * height) as usize];
    for y in 0..height {
        for x in 0..TURNED_SPLIT {
            region[(y * width + x) as usize] = 255;
        }
    }
    fill_with(
        &cut_out(scene, &TURNED_HOLE),
        &rect_mask(width, height, &TURNED_HOLE),
        &FillOptions {
            sampling: Sampling::Region(&region),
            color_adaptation: ColorAdaptation::None,
            ..options
        },
    )
}

#[test]
fn rotated_samples_continue_a_tilted_pattern() {
    let scene = turned_stripes(20.0, 1.0);

    let straight = fill_from_the_left(&scene, FillOptions::default());
    let turned = fill_from_the_left(
        &scene,
        FillOptions {
            rotation: RotationAdaptation::Medium,
            ..FillOptions::default()
        },
    );

    let before = mean_error(&straight, &scene, &TURNED_HOLE);
    let after = mean_error(&turned, &scene, &TURNED_HOLE);
    assert!(
        after < before * 0.5,
        "the rotated samples did not continue the slanted stripes: {after:.2} versus {before:.2} without rotation"
    );
}

/// Full-resolution reassembly reads the rotated source through its copy's mapping; a mapping
/// error would shift the stripes out of phase.
#[test]
fn rotated_samples_survive_a_reduced_working_level() {
    let scene = turned_stripes(20.0, 1.0);
    let reduced = |rotation| {
        fill_from_the_left(
            &scene,
            FillOptions {
                rotation,
                max_work_side: 96,
                ..FillOptions::default()
            },
        )
    };

    let before = mean_error(&reduced(RotationAdaptation::None), &scene, &TURNED_HOLE);
    let after = mean_error(&reduced(RotationAdaptation::Medium), &scene, &TURNED_HOLE);
    assert!(
        after < before * 0.5,
        "at the reduced level the rotated samples were lost: {after:.2} versus {before:.2} without rotation"
    );
}

#[test]
fn scaled_samples_continue_a_wider_pattern() {
    let scene = turned_stripes(0.0, 1.25);

    let same = fill_from_the_left(&scene, FillOptions::default());
    let scaled = fill_from_the_left(
        &scene,
        FillOptions {
            scale: true,
            ..FillOptions::default()
        },
    );

    let before = mean_error(&same, &scene, &TURNED_HOLE);
    let after = mean_error(&scaled, &scene, &TURNED_HOLE);
    assert!(
        after < before * 0.5,
        "the scaled samples did not continue the wide stripes: {after:.2} versus {before:.2} without scaling"
    );
}

#[test]
fn expanding_the_mask_keeps_the_edge_soft() {
    // Soft round edge: the value falls from the middle to the edge.
    let (width, height) = (64u32, 64u32);
    let mask: Vec<u8> = (0..width * height)
        .map(|i| {
            let x = (i % width) as f32 - 32.0;
            let y = (i / width) as f32 - 32.0;
            let distance = (x * x + y * y).sqrt();
            (255.0 - (distance - 8.0).max(0.0) * 32.0).clamp(0.0, 255.0) as u8
        })
        .collect();

    let grown = expand_mask(&mask, width, height, 6);

    assert!(
        grown
            .iter()
            .zip(&mask)
            .all(|(after, before)| after >= before),
        "expansion must only add"
    );
    let was = mask.iter().filter(|&&v| v > 0).count();
    let now = grown.iter().filter(|&&v| v > 0).count();
    assert!(now > was, "the mask did not grow: was {was}, now {now}");

    let soft = grown.iter().filter(|&&v| v > 0 && v < 255).count();
    assert!(
        soft > 200,
        "the edge was cut off: {soft} intermediate values"
    );

    assert_eq!(expand_mask(&mask, width, height, 0), mask);
}

#[test]
fn a_cancelled_fill_returns_nothing() {
    let image = stripes(96, 96, 16);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 24,
        height: 24,
    };
    let stop = |_: f32| false;
    let filled = content_aware_fill_with(
        &cut_out(&image, &hole),
        &rect_mask(96, 96, &hole),
        &FillOptions {
            progress: Some(&stop),
            ..FillOptions::default()
        },
    );

    assert!(filled.is_none(), "the cancelled fill returned an image");
}

#[test]
fn progress_runs_from_start_to_finish() {
    let image = stripes(96, 96, 16);
    let hole = Hole {
        x: 32,
        y: 32,
        width: 24,
        height: 24,
    };
    let seen = std::sync::Mutex::new(Vec::new());
    let watch = |share: f32| {
        seen.lock().expect("progress log").push(share);
        true
    };
    let filled = content_aware_fill_with(
        &cut_out(&image, &hole),
        &rect_mask(96, 96, &hole),
        &FillOptions {
            progress: Some(&watch),
            ..FillOptions::default()
        },
    );

    assert!(filled.is_some(), "the fill did not happen");
    let seen = seen.lock().expect("progress log");
    assert!(
        seen.len() > 1,
        "the progress scale did not move: {} ticks",
        seen.len()
    );
    assert!(
        seen.windows(2).all(|pair| pair[1] >= pair[0]),
        "the progress scale went backwards: {seen:?}"
    );
    assert!(
        seen.iter().all(|&share| (0.0..=1.0).contains(&share)),
        "the progress scale went out of bounds: {seen:?}"
    );
    assert_eq!(
        seen.last().copied(),
        Some(1.0),
        "the progress scale did not reach the end"
    );
}

#[test]
fn samples_can_come_from_another_image() {
    let layer = RgbaImage::from_pixel(96, 96, Rgba([150, 150, 150, 255]));
    let composite = RgbaImage::from_pixel(96, 96, Rgba([40, 170, 80, 255]));
    let hole = Hole {
        x: 32,
        y: 32,
        width: 24,
        height: 24,
    };

    let filled = fill_with(
        &layer,
        &rect_mask(96, 96, &hole),
        &FillOptions {
            source: Some(&composite),
            color_adaptation: ColorAdaptation::None,
            ..FillOptions::default()
        },
    );

    let distance = palette_distance(&filled, &hole, &[[40, 170, 80]]);
    assert!(
        distance <= 4,
        "the fill did not take content from the flattened document: {distance}"
    );
    assert_eq!(
        filled.get_pixel(4, 4).0,
        [150, 150, 150, 255],
        "outside the mask the layer must stay itself"
    );
}

#[test]
fn a_soft_edge_on_an_empty_layer_keeps_the_fill_color() {
    let layer = RgbaImage::new(96, 96);
    let composite = RgbaImage::from_pixel(96, 96, Rgba([255, 0, 0, 255]));
    let hole = Hole {
        x: 32,
        y: 32,
        width: 24,
        height: 24,
    };
    let mut mask = rect_mask(96, 96, &hole);
    for y in 32..56 {
        mask[y * 96 + 32] = 128;
    }

    let filled = fill_with(
        &layer,
        &mask,
        &FillOptions {
            source: Some(&composite),
            color_adaptation: ColorAdaptation::None,
            ..FillOptions::default()
        },
    );

    assert_eq!(filled.get_pixel(32, 44).0, [255, 0, 0, 128]);
    assert_eq!(filled.get_pixel(44, 44).0, [255, 0, 0, 255]);
}
