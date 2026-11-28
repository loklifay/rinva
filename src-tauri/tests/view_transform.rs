//! Table of the viewer's forward frame transform. Rust applies rotation and flips
//! ([`apply_view_transform`]); TypeScript maps the eyedropper cursor back to a file pixel
//! (`displayedToSource`). `viewportMapping.test.ts` checks against the snapshot that every cell
//! maps back to the same pixel.

use image::{DynamicImage, GenericImageView, Rgba, RgbaImage};
use rinva_lib::utils::apply_view_transform;
use serde_json::json;

const WIDTH: u32 = 3;
const HEIGHT: u32 = 2;

/// The source pixel index `y * WIDTH + x` is stored in the red channel.
fn numbered_source() -> DynamicImage {
    DynamicImage::ImageRgba8(RgbaImage::from_fn(WIDTH, HEIGHT, |x, y| {
        Rgba([(y * WIDTH + x) as u8, 0, 0, 255])
    }))
}

#[test]
fn view_transform_table() {
    let mut cases = Vec::new();
    for rotation in [0, 90, 180, 270] {
        for flip_horizontal in [false, true] {
            for flip_vertical in [false, true] {
                let shown = apply_view_transform(
                    numbered_source(),
                    rotation,
                    flip_horizontal,
                    flip_vertical,
                    false,
                );
                let (width, height) = shown.dimensions();
                let rows: Vec<Vec<u8>> = (0..height)
                    .map(|y| (0..width).map(|x| shown.get_pixel(x, y).0[0]).collect())
                    .collect();
                cases.push(json!({
                    "rotation": rotation,
                    "flipHorizontal": flip_horizontal,
                    "flipVertical": flip_vertical,
                    "rows": rows,
                }));
            }
        }
    }

    insta::assert_json_snapshot!(
        "view_transform_table",
        json!({ "sourceWidth": WIDTH, "sourceHeight": HEIGHT, "cases": cases })
    );
}
