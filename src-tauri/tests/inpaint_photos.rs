//! Manual check of content-aware fill on real photos. Patch plausibility is not measured:
//! the fill runs over `1.jpg` to `3.jpg` from the `RINVA_INPAINT_PHOTOS` folder with various
//! settings, and the results land as images in its `result` subfolder. The photos are not in the
//! repository.
//!
//! ```text
//! RINVA_INPAINT_PHOTOS=<folder> cargo test --profile release-tests --test inpaint_photos -- --ignored --nocapture
//! ```
//!
//! Not `--release`: it sets `panic = "abort"`, and `cargo test` would build the library twice
//! into the same file.

use image::{Rgba, RgbaImage};
use rinva_lib::inpaint::{ColorAdaptation, FillOptions, Sampling, content_aware_fill_with};
use std::path::PathBuf;

struct Target {
    file: &'static str,
    what: &'static str,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

/// Rectangles hug the objects with no margin; the "Expand area" setting supplies the margin.
const TARGETS: &[Target] = &[
    Target {
        file: "1.jpg",
        what: "pixel-art",
        x: 586,
        y: 28,
        width: 189,
        height: 242,
    },
    Target {
        file: "2.jpg",
        what: "pixel-art",
        x: 52,
        y: 848,
        width: 246,
        height: 356,
    },
    Target {
        file: "2.jpg",
        what: "signature",
        x: 8,
        y: 6,
        width: 284,
        height: 44,
    },
    Target {
        file: "3.jpg",
        what: "lettering",
        x: 550,
        y: 644,
        width: 264,
        height: 182,
    },
];

struct Variant {
    name: &'static str,
    expand: u32,
    adaptation: ColorAdaptation,
    mirror: bool,
    sampling: Sampling<'static>,
}

const VARIANTS: &[Variant] = &[
    Variant {
        name: "01-plain",
        expand: 0,
        adaptation: ColorAdaptation::None,
        mirror: false,
        sampling: Sampling::Nearby,
    },
    Variant {
        name: "02-expand",
        expand: 4,
        adaptation: ColorAdaptation::None,
        mirror: false,
        sampling: Sampling::Nearby,
    },
    Variant {
        name: "03-default",
        expand: 4,
        adaptation: ColorAdaptation::Default,
        mirror: false,
        sampling: Sampling::Nearby,
    },
    Variant {
        name: "04-adapt-veryhigh",
        expand: 4,
        adaptation: ColorAdaptation::VeryHigh,
        mirror: false,
        sampling: Sampling::Nearby,
    },
    Variant {
        name: "05-mirror",
        expand: 4,
        adaptation: ColorAdaptation::Default,
        mirror: true,
        sampling: Sampling::Nearby,
    },
    Variant {
        name: "06-auto",
        expand: 4,
        adaptation: ColorAdaptation::Default,
        mirror: false,
        sampling: Sampling::Auto,
    },
];

fn rect_mask(width: u32, height: u32, target: &Target) -> Vec<u8> {
    let mut mask = vec![0u8; (width * height) as usize];
    for y in target.y..(target.y + target.height).min(height) {
        for x in target.x..(target.x + target.width).min(width) {
            mask[(y * width + x) as usize] = 255;
        }
    }
    mask
}

/// Mean brightness step between neighbors across the patch edge, the visible seam.
fn seam_step(image: &RgbaImage, mask: &[u8]) -> f64 {
    let width = image.width() as usize;
    let luma = |x: u32, y: u32| -> f64 {
        let p = image.get_pixel(x, y).0;
        0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64
    };

    let mut total = 0.0;
    let mut count = 0.0;
    for y in 0..image.height() {
        for x in 0..image.width() {
            if mask[y as usize * width + x as usize] == 0 {
                continue;
            }
            for (dx, dy) in [(1i64, 0i64), (0, 1)] {
                let nx = x as i64 + dx;
                let ny = y as i64 + dy;
                if nx >= image.width() as i64 || ny >= image.height() as i64 {
                    continue;
                }
                if mask[ny as usize * width + nx as usize] > 0 {
                    continue;
                }
                total += (luma(x, y) - luma(nx as u32, ny as u32)).abs();
                count += 1.0;
            }
        }
    }
    if count == 0.0 { 0.0 } else { total / count }
}

/// The source with a red mark on the removed area, to see what was removed and whether the fill
/// took too much.
fn marked(image: &RgbaImage, mask: &[u8]) -> RgbaImage {
    let mut out = image.clone();
    let width = image.width() as usize;
    for y in 0..image.height() {
        for x in 0..image.width() {
            if mask[y as usize * width + x as usize] == 0 {
                continue;
            }
            let p = out.get_pixel(x, y).0;
            out.put_pixel(
                x,
                y,
                Rgba([(p[0] as u16 / 2 + 128) as u8, p[1] / 2, p[2] / 2, p[3]]),
            );
        }
    }
    out
}

#[test]
#[ignore = "visual check: the result goes into RINVA_INPAINT_PHOTOS/result"]
fn fill_real_photos() {
    let dir =
        PathBuf::from(std::env::var_os("RINVA_INPAINT_PHOTOS").expect("set RINVA_INPAINT_PHOTOS"));
    if !dir.is_dir() {
        println!(
            "folder {} does not exist, nothing to look at",
            dir.display()
        );
        return;
    }
    let out_dir = dir.join("result");
    std::fs::create_dir_all(&out_dir).expect("create the result folder");

    for target in TARGETS {
        let path = dir.join(target.file);
        let Ok(source) = image::open(&path) else {
            println!("failed to open {}", path.display());
            continue;
        };
        let image = source.to_rgba8();
        let mask = rect_mask(image.width(), image.height(), target);
        let stem = format!("{}-{}", target.file.trim_end_matches(".jpg"), target.what);

        marked(&image, &mask)
            .save(out_dir.join(format!("{stem}-00-before.png")))
            .expect("save the source with the mark");

        println!(
            "\n{} {}x{}, removing {}x{} at ({}, {})",
            target.file,
            image.width(),
            image.height(),
            target.width,
            target.height,
            target.x,
            target.y
        );

        for variant in VARIANTS {
            let mask = rinva_lib::inpaint::expand_mask(
                &mask,
                image.width(),
                image.height(),
                variant.expand,
            );
            let options = FillOptions {
                sampling: variant.sampling,
                color_adaptation: variant.adaptation,
                mirror: variant.mirror,
                ..FillOptions::default()
            };

            let started = std::time::Instant::now();
            let filled = content_aware_fill_with(&image, &mask, &options)
                .expect("nobody cancelled the fill");
            let elapsed = started.elapsed();

            println!(
                "  {:<18} seam {:>6.2}  {:>6} ms",
                variant.name,
                seam_step(&filled, &mask),
                elapsed.as_millis()
            );
            filled
                .save(out_dir.join(format!("{stem}-{}.png", variant.name)))
                .expect("save the result");
        }
    }

    println!("\ndone: {}", out_dir.display());
}
