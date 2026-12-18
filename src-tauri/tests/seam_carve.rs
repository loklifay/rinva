//! Content-aware scaling on synthetic scenes. Scenes combine flat stripes with zero energy and
//! noise "objects" with high energy, so the answer is known: seams must go through the flat
//! areas and the object must stay pixel for pixel.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used)]

use image::{Rgba, RgbaImage};
use rinva_lib::seam_carve::{ScaleError, ScaleOptions, content_aware_scale};

const LEFT: Rgba<u8> = Rgba([40, 90, 200, 255]);
const RIGHT: Rgba<u8> = Rgba([230, 200, 60, 255]);

fn noise_pixel(x: u32, y: u32) -> Rgba<u8> {
    let mut v = x.wrapping_mul(0x9E37_79B9) ^ y.wrapping_mul(0x85EB_CA6B);
    v ^= v >> 13;
    v = v.wrapping_mul(0xC2B2_AE35);
    v ^= v >> 16;
    let [red, green, blue, _] = v.to_le_bytes();
    Rgba([red, green, blue, 255])
}

/// A flat stripe on the left, another on the right, and a noisy full-height object of width
/// `object` between them.
fn stripes_and_object(width: u32, height: u32, object: std::ops::Range<u32>) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        if x < object.start {
            LEFT
        } else if x < object.end {
            noise_pixel(x, y)
        } else {
            RIGHT
        }
    })
}

fn scale(image: &RgbaImage, width: u32, height: u32, options: &ScaleOptions) -> RgbaImage {
    content_aware_scale(image, width, height, options).expect("nobody cancelled the scaling")
}

fn row(image: &RgbaImage, y: u32) -> Vec<Rgba<u8>> {
    (0..image.width()).map(|x| *image.get_pixel(x, y)).collect()
}

fn transpose(image: &RgbaImage) -> RgbaImage {
    RgbaImage::from_fn(image.height(), image.width(), |x, y| *image.get_pixel(y, x))
}

/// Whether the whole object row appears contiguously somewhere in the result row.
fn keeps_run(out: &[Rgba<u8>], run: &[Rgba<u8>]) -> bool {
    out.windows(run.len()).any(|window| window == run)
}

#[test]
fn shrinking_takes_seams_from_flat_stripes_and_keeps_the_object() {
    let scene = stripes_and_object(100, 40, 45..65);

    let out = scale(&scene, 70, 40, &ScaleOptions::default());

    assert_eq!(out.dimensions(), (70, 40));
    for y in 0..40 {
        let line = row(&out, y);
        let object = &row(&scene, y)[45..65];
        assert!(
            keeps_run(&line, object),
            "row {y}: the object is cut by a seam"
        );
        let stripes = line
            .iter()
            .filter(|&&pixel| pixel == LEFT || pixel == RIGHT)
            .count();
        assert_eq!(
            stripes, 50,
            "row {y}: the seams went not only into the stripes"
        );
    }
}

/// A left-to-right gradient with one color per column; a seam duplicated twice would put two
/// equal neighbors in a row.
#[test]
fn enlarging_duplicates_each_seam_once() {
    let scene = RgbaImage::from_fn(60, 24, |x, _| Rgba([(x * 4) as u8, 0, 0, 255]));

    let out = scale(&scene, 90, 24, &ScaleOptions::default());

    assert_eq!(out.dimensions(), (90, 24));
    for y in 0..24 {
        let reds: Vec<u8> = row(&out, y).iter().map(|pixel| pixel[0]).collect();
        let last = reds.len() - 1;
        let repeated = reds
            .windows(2)
            .enumerate()
            .filter(|&(index, pair)| pair[0] >= pair[1] && index + 1 != last)
            .count();
        assert_eq!(repeated, 0, "row {y}: {reds:?}");
    }
}

/// Above 512 rows seams are found on averaged rows and mapped onto real ones.
#[test]
fn tall_images_keep_the_object_through_averaged_rows() {
    let scene = stripes_and_object(90, 1100, 40..52);

    let out = scale(&scene, 60, 1100, &ScaleOptions::default());

    for y in 0..1100 {
        let line = row(&out, y);
        assert!(keeps_run(&line, &row(&scene, y)[40..52]), "row {y}");
    }
}

#[test]
fn enlarging_widens_the_stripes_and_keeps_the_object() {
    let scene = stripes_and_object(60, 30, 25..40);

    let out = scale(&scene, 84, 30, &ScaleOptions::default());

    for y in 0..30 {
        let line = row(&out, y);
        assert!(keeps_run(&line, &row(&scene, y)[25..40]), "row {y}");
    }
}

/// The left half is flat and the right is noise. Unprotected, seams go through the flat half;
/// with the left half protected it loses no column and seams cross the noise.
#[test]
fn protection_keeps_seams_out_of_the_protected_area() {
    let scene = RgbaImage::from_fn(80, 32, |x, y| if x < 40 { LEFT } else { noise_pixel(x, y) });
    let protect: Vec<u8> = (0..80 * 32)
        .map(|index| if index % 80 < 40 { 255 } else { 0 })
        .collect();
    let flat = |image: &RgbaImage, y: u32| row(image, y).iter().filter(|&&p| p == LEFT).count();

    let free = scale(&scene, 60, 32, &ScaleOptions::default());
    let guarded = scale(
        &scene,
        60,
        32,
        &ScaleOptions {
            protect: Some(&protect),
            ..ScaleOptions::default()
        },
    );

    for y in 0..32 {
        assert_eq!(
            flat(&free, y),
            20,
            "row {y}: without protection the seams went into the noise"
        );
        assert_eq!(
            flat(&guarded, y),
            40,
            "row {y}: a seam passed through the protected area"
        );
    }
}

#[test]
fn skin_tones_are_protected_on_request() {
    let skin = Rgba([224, 172, 140, 255]);
    let scene = RgbaImage::from_fn(80, 32, |x, y| {
        let [red, green, blue, _] = noise_pixel(x, y).0;
        if x < 40 {
            skin
        } else {
            Rgba([red / 4, green / 2, blue / 2 + 128, 255])
        }
    });

    let guarded = scale(
        &scene,
        60,
        32,
        &ScaleOptions {
            protect_skin: true,
            ..ScaleOptions::default()
        },
    );

    for y in 0..32 {
        let kept = row(&guarded, y)
            .iter()
            .filter(|&&pixel| pixel == skin)
            .count();
        assert_eq!(kept, 40, "row {y}");
    }
}

/// Height uses the width code on a transposed image, so the result must equal the transposed
/// width scaling.
#[test]
fn height_is_carved_through_the_transposed_image() {
    let scene = transpose(&stripes_and_object(90, 36, 40..56));

    let tall = scale(&scene, 36, 66, &ScaleOptions::default());
    let wide = scale(&transpose(&scene), 66, 36, &ScaleOptions::default());

    assert_eq!(tall, transpose(&wide));
    let columns = transpose(&tall);
    for y in 0..36 {
        let object = &row(&transpose(&scene), y)[40..56];
        assert!(keeps_run(&row(&columns, y), object), "column {y}");
    }
}

/// The axis carved first changes the pixels, so equal results mean one order in both orientations.
#[test]
fn the_shrinking_side_is_carved_first_in_both_orientations() {
    let scene = RgbaImage::from_fn(60, 48, noise_pixel);

    let wide = scale(&scene, 90, 30, &ScaleOptions::default());
    let tall = scale(&transpose(&scene), 30, 90, &ScaleOptions::default());

    assert_eq!(wide, transpose(&tall));
}

#[test]
fn scaling_does_not_depend_on_the_thread_count() {
    let scene = RgbaImage::from_fn(97, 61, |x, y| {
        if (x / 9 + y / 7) % 3 == 0 {
            Rgba([226, 170, 138, 255])
        } else {
            noise_pixel(x, y)
        }
    });
    let protect: Vec<u8> = (0..97 * 61).map(|index| (index % 13 * 19) as u8).collect();
    let options = ScaleOptions {
        protect: Some(&protect),
        protect_skin: true,
        amount: 0.8,
        ..ScaleOptions::default()
    };

    let single = rayon::ThreadPoolBuilder::new()
        .num_threads(1)
        .build()
        .expect("single-threaded rayon pool")
        .install(|| scale(&scene, 80, 70, &options));
    let parallel = scale(&scene, 80, 70, &options);

    assert_eq!(single.dimensions(), (80, 70));
    assert_eq!(single.into_raw(), parallel.into_raw());
}

#[test]
fn a_stopped_scale_reports_cancellation() {
    let scene = stripes_and_object(60, 20, 20..30);
    let stop = |share: f32| share < 0.5;
    let options = ScaleOptions {
        progress: Some(&stop),
        ..ScaleOptions::default()
    };

    let result = content_aware_scale(&scene, 30, 20, &options);

    assert!(matches!(result, Err(ScaleError::Cancelled)));
}

/// Run: `cargo test --profile release-tests --test seam_carve -- --ignored --nocapture`.
#[test]
#[ignore = "diagnostics: prints timings, checks nothing"]
fn report_speed() {
    let (width, height) = (4000, 3000);
    let scene = RgbaImage::from_fn(width, height, |x, y| {
        let grain = noise_pixel(x, y)[0] / 8;
        let sky = (y * 120 / height) as u8;
        if (x as i64 - 2000).pow(2) + (y as i64 - 1800).pow(2) < 600_i64.pow(2) {
            Rgba([150 + grain, 60 + grain, 50, 255])
        } else {
            Rgba([60 + sky + grain, 110 + sky, 180 + grain, 255])
        }
    });
    for (name, target_width, target_height) in [
        ("width −20 %", width * 4 / 5, height),
        ("width +20 %", width * 6 / 5, height),
        ("height −20 %", width, height * 4 / 5),
    ] {
        let started = std::time::Instant::now();
        let out = scale(
            &scene,
            target_width,
            target_height,
            &ScaleOptions::default(),
        );
        println!("{name}: {:?} → {:?}", started.elapsed(), out.dimensions());
    }
}
