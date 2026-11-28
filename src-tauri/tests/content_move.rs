//! Content-aware move on synthetic scenes.
//!
//! An object absent from the background sits in a square selection on grainy gray. The answer
//! is known where the tool must copy: the middle of the moved patch, and the untouched old
//! place in "Extend". Where fill applies, the tests check what must be absent: the object at
//! the old place.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used)]

use image::{Rgba, RgbaImage};
use rinva_lib::content_move::{MoveMode, MoveOptions, Placement, content_aware_move};

const WIDTH: u32 = 160;
const HEIGHT: u32 = 100;

struct Square {
    x: u32,
    y: u32,
    side: u32,
}

const SELECTION: Square = Square {
    x: 20,
    y: 30,
    side: 40,
};

const OFFSET: (i32, i32) = (90, 0);

/// At most 200 per channel: "Color" 10 lifts the middle by 60, and clipping at 255 would skew
/// the shift measurement.
const OBJECT: [u8; 3] = [160, 20, 20];

/// Deterministic grain, −12 to 12.
fn grain(x: u32, y: u32) -> i32 {
    let hash = x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663);
    (hash % 25) as i32 - 12
}

/// Grainy background of level `left` before `split` and `right` after it, with a red disc in
/// the selection.
fn scene(left: [i32; 3], right: [i32; 3], split: u32) -> RgbaImage {
    let center = (
        (SELECTION.x + SELECTION.side / 2) as i32,
        (SELECTION.y + SELECTION.side / 2) as i32,
    );
    RgbaImage::from_fn(WIDTH, HEIGHT, |x, y| {
        let (dx, dy) = (x as i32 - center.0, y as i32 - center.1);
        if dx * dx + dy * dy <= 12 * 12 {
            return Rgba([OBJECT[0], OBJECT[1], OBJECT[2], 255]);
        }
        let level = if x < split { left } else { right };
        let channel = |c: usize| (level[c] + grain(x, y)).clamp(0, 255) as u8;
        Rgba([channel(0), channel(1), channel(2), 255])
    })
}

fn gray_scene() -> RgbaImage {
    scene([120, 120, 120], [120, 120, 120], WIDTH)
}

fn selection_mask() -> Vec<u8> {
    let mut mask = vec![0u8; (WIDTH * HEIGHT) as usize];
    for y in SELECTION.y..SELECTION.y + SELECTION.side {
        for x in SELECTION.x..SELECTION.x + SELECTION.side {
            mask[(y * WIDTH + x) as usize] = 255;
        }
    }
    mask
}

fn moved(image: &RgbaImage, mode: MoveMode, structure: u8, color: u8) -> RgbaImage {
    content_aware_move(
        image,
        &selection_mask(),
        &MoveOptions {
            placement: Placement::translation(OFFSET.0, OFFSET.1),
            mode,
            structure,
            color,
            progress: None,
        },
    )
    .expect("nobody cancelled the move")
}

/// Pixels deeper than `inset` from the selection edge, paired with their pre-move values.
fn middle(before: &RgbaImage, after: &RgbaImage, inset: u32) -> Vec<([u8; 4], [u8; 4])> {
    let mut pairs = Vec::new();
    for y in SELECTION.y + inset..SELECTION.y + SELECTION.side - inset {
        for x in SELECTION.x + inset..SELECTION.x + SELECTION.side - inset {
            let landed =
                after.get_pixel((x as i32 + OFFSET.0) as u32, (y as i32 + OFFSET.1) as u32);
            pairs.push((before.get_pixel(x, y).0, landed.0));
        }
    }
    pairs
}

fn mean_shift(pairs: &[([u8; 4], [u8; 4])]) -> [f64; 3] {
    std::array::from_fn(|c| {
        pairs
            .iter()
            .map(|(source, landed)| f64::from(landed[c]) - f64::from(source[c]))
            .sum::<f64>()
            / pairs.len() as f64
    })
}

const CHECKER: [[u8; 3]; 2] = [[200, 30, 30], [30, 30, 200]];

/// A checkerboard protruding `RIM` px beyond the loosely drawn selection. Only samples from the
/// moved patch can continue that rim into the hole, as the frame has no other checkerboard.
fn rimmed_checker_scene() -> RgbaImage {
    const RIM: u32 = 3;
    let (x0, y0) = (SELECTION.x - RIM, SELECTION.y - RIM);
    let side = SELECTION.side + 2 * RIM;
    RgbaImage::from_fn(WIDTH, HEIGHT, |x, y| {
        if (x0..x0 + side).contains(&x) && (y0..y0 + side).contains(&y) {
            let cell = CHECKER[(((x - x0) / 4 + (y - y0) / 4) % 2) as usize];
            return Rgba([cell[0], cell[1], cell[2], 255]);
        }
        let value = (120 + grain(x, y)) as u8;
        Rgba([value, value, value, 255])
    })
}

fn is_checker(pixel: [u8; 4]) -> bool {
    CHECKER
        .iter()
        .any(|cell| (0..3).all(|c| (i32::from(pixel[c]) - i32::from(cell[c])).abs() < 50))
}

#[test]
fn the_old_place_gets_no_ghost_of_the_object() {
    let image = rimmed_checker_scene();
    let after = moved(&image, MoveMode::Move, 4, 0);

    const INSET: u32 = 8;
    let mut ghost = 0;
    for y in SELECTION.y + INSET..SELECTION.y + SELECTION.side - INSET {
        for x in SELECTION.x + INSET..SELECTION.x + SELECTION.side - INSET {
            ghost += usize::from(is_checker(after.get_pixel(x, y).0));
        }
    }
    let interior = (SELECTION.side - 2 * INSET).pow(2) as usize;
    assert!(
        ghost * 10 < interior,
        "the object showed through at the old place: {ghost} of {interior} px"
    );
    assert!(
        middle(&image, &after, 8)
            .iter()
            .all(|(source, landed)| source == landed),
        "the object did not reach the new place"
    );
}

/// As in Photoshop: the middle beyond 8 px from the edge is an exact copy.
#[test]
fn structure_three_to_seven_copy_the_middle_exactly() {
    let image = gray_scene();
    let reference = moved(&image, MoveMode::Move, 3, 0);

    let changed = middle(&image, &reference, 8)
        .iter()
        .filter(|(source, landed)| source != landed)
        .count();
    assert_eq!(
        changed, 0,
        "the middle is not copied bit for bit: {changed} px"
    );
    for structure in 4..=7 {
        assert!(
            moved(&image, MoveMode::Move, structure, 0) == reference,
            "\"Structure\" {structure} diverged from 3"
        );
    }
}

#[test]
fn structure_one_resynthesises_beyond_the_edge_band() {
    let image = gray_scene();
    let loose = moved(&image, MoveMode::Move, 1, 0);

    let changed = middle(&image, &loose, 8)
        .iter()
        .filter(|(source, landed)| source != landed)
        .count();
    assert!(changed > 0, "at \"Structure\" 1 the middle stayed a copy");
}

#[test]
fn color_decides_how_far_the_middle_follows_the_new_brightness() {
    let image = scene([90, 90, 90], [150, 150, 150], WIDTH / 2);

    let kept = middle(&image, &moved(&image, MoveMode::Move, 4, 0), 8);
    assert!(
        kept.iter().all(|(source, landed)| source == landed),
        "at \"Color\" 0 the middle changed"
    );

    let fitted = mean_shift(&middle(&image, &moved(&image, MoveMode::Move, 4, 10), 8));
    for (channel, shift) in fitted.iter().enumerate() {
        assert!(
            (*shift - 60.0).abs() < 6.0,
            "at \"Color\" 10 the middle shifted in channel {channel} by {shift:.1} instead of 60"
        );
    }

    let halfway = mean_shift(&middle(&image, &moved(&image, MoveMode::Move, 4, 5), 8));
    assert!(
        halfway.iter().all(|shift| shift.abs() < 0.5),
        "below \"Color\" 5 the middle does not adapt: {halfway:?}"
    );
}

#[test]
fn a_hue_change_leaves_the_middle_alone() {
    let image = scene([120, 100, 100], [100, 100, 140], WIDTH / 2);

    let shift = mean_shift(&middle(&image, &moved(&image, MoveMode::Move, 4, 10), 8));
    assert!(
        shift.iter().all(|value| value.abs() < 0.5),
        "the hue difference recolored the middle: {shift:?}"
    );
}

#[test]
fn extend_keeps_the_old_place() {
    let image = gray_scene();
    let after = moved(&image, MoveMode::Extend, 4, 0);

    for y in SELECTION.y..SELECTION.y + SELECTION.side {
        for x in SELECTION.x..SELECTION.x + SELECTION.side {
            assert_eq!(
                after.get_pixel(x, y),
                image.get_pixel(x, y),
                "the old place changed at ({x}, {y})"
            );
        }
    }
    let changed = middle(&image, &after, 8)
        .iter()
        .filter(|(source, landed)| source != landed)
        .count();
    assert_eq!(
        changed, 0,
        "the copy at the new place did not match the original"
    );
}

#[test]
fn a_cancelled_move_returns_nothing() {
    let stop = |_: f32| false;
    let result = content_aware_move(
        &gray_scene(),
        &selection_mask(),
        &MoveOptions {
            placement: Placement::translation(OFFSET.0, OFFSET.1),
            mode: MoveMode::Move,
            structure: 4,
            color: 0,
            progress: Some(&stop),
        },
    );

    assert!(result.is_none(), "the cancelled move returned an image");
}

fn placed(image: &RgbaImage, matrix: [f64; 6]) -> RgbaImage {
    content_aware_move(
        image,
        &selection_mask(),
        &MoveOptions {
            placement: Placement::new(matrix).expect("invertible matrix"),
            mode: MoveMode::Move,
            structure: 4,
            color: 0,
            progress: None,
        },
    )
    .expect("nobody cancelled the move")
}

/// A mirror only permutes pixels, so the middle must equal the mirrored copy bit for bit.
#[test]
fn a_mirrored_move_copies_the_middle_mirrored() {
    let image = gray_scene();
    const SHIFT: f64 = 160.0;
    let after = placed(&image, [-1.0, 0.0, 0.0, 1.0, SHIFT, 0.0]);

    const INSET: u32 = 8;
    let (left, right) = (
        SHIFT as u32 - (SELECTION.x + SELECTION.side),
        SHIFT as u32 - SELECTION.x,
    );
    for y in SELECTION.y + INSET..SELECTION.y + SELECTION.side - INSET {
        for x in left + INSET..right - INSET {
            assert_eq!(
                after.get_pixel(x, y),
                image.get_pixel(SHIFT as u32 - 1 - x, y),
                "the middle at ({x}, {y}) is not mirrored"
            );
        }
    }
}

/// The radius-12 disc grows 1.5 times: radius 15 from the new center is object, 21 is still
/// background.
#[test]
fn a_scaled_move_grows_the_object() {
    let image = gray_scene();
    const SCALE: f64 = 1.5;
    let center = (
        f64::from(SELECTION.x + SELECTION.side / 2),
        f64::from(SELECTION.y + SELECTION.side / 2),
    );
    let target = (110.0, center.1);
    let after = placed(
        &image,
        [
            SCALE,
            0.0,
            0.0,
            SCALE,
            target.0 - SCALE * center.0,
            target.1 - SCALE * center.1,
        ],
    );

    let at = |dx: f64, dy: f64| {
        after
            .get_pixel((target.0 + dx) as u32, (target.1 + dy) as u32)
            .0
    };
    for (dx, dy) in [(15.0, 0.0), (-15.0, 0.0), (0.0, 15.0), (0.0, -15.0)] {
        assert_eq!(
            at(dx, dy)[..3],
            OBJECT,
            "no object at radius 15 along ({dx}, {dy})"
        );
    }
    for (dx, dy) in [(21.0, 0.0), (-21.0, 0.0), (0.0, 21.0), (0.0, -21.0)] {
        assert_ne!(
            at(dx, dy)[..3],
            OBJECT,
            "an object at radius 21 along ({dx}, {dy})"
        );
    }
}

#[test]
fn a_degenerate_matrix_is_refused() {
    assert!(Placement::new([1.0, 2.0, 0.5, 1.0, 0.0, 0.0]).is_none());
    assert!(Placement::new([f64::NAN, 0.0, 0.0, 1.0, 0.0, 0.0]).is_none());
    assert!(Placement::new([-1.0, 0.0, 0.0, 1.0, 40.0, 0.0]).is_some());
}
