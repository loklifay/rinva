//! Raster inside SVG: the content type comes from the signature, not the declaration. Editors
//! routinely save `data:image/png;base64,` over JPEG bytes and browsers still show such a file,
//! so the picture would otherwise be visible in the window but missing on the tile.

// Panic macros are allowed in tests (`clippy.toml`), but clippy treats only `#[test]`
// functions as test code, so helpers need an explicit allow.
#![allow(clippy::expect_used)]

use base64::{Engine, engine::general_purpose::STANDARD};
use image::ImageFormat;
use std::io::Cursor;

/// A solid 8×8 JPEG. The color is saturated; lossy compression shifts it by a few units, so
/// comparing with a tolerance is simpler than guessing the exact byte.
fn solid_jpeg() -> Vec<u8> {
    let frame = image::RgbImage::from_pixel(8, 8, image::Rgb([220, 30, 40]));
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgb8(frame)
        .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Jpeg)
        .expect("encode jpeg");
    bytes
}

fn svg_with_embedded(mime: &str, payload: &[u8]) -> String {
    format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8">
  <image width="8" height="8" href="data:{mime};base64,{}"/>
</svg>"#,
        STANDARD.encode(payload)
    )
}

/// Center pixel color of an SVG rendered from a file by the same path as viewing, conversion and
/// thumbnails.
fn render_center(svg: &str) -> (u8, u8, u8, u8) {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("embedded.svg");
    std::fs::write(&path, svg).expect("write svg");
    let tree = rinva_lib::utils::read_svg_tree(&path.to_string_lossy()).expect("parse");
    let pixmap = rinva_lib::utils::render_svg(&tree, 8, 8, resvg::tiny_skia::Transform::identity())
        .expect("render");
    let center = pixmap.pixels()[4 * 8 + 4].demultiply();
    (center.red(), center.green(), center.blue(), center.alpha())
}

#[test]
fn a_jpeg_labelled_as_png_still_renders() {
    let jpeg = solid_jpeg();

    let honest = render_center(&svg_with_embedded("image/jpeg", &jpeg));
    let mislabelled = render_center(&svg_with_embedded("image/png", &jpeg));

    assert_eq!(
        honest.3, 255,
        "control case: an honestly labeled JPEG must render"
    );
    assert_eq!(
        mislabelled, honest,
        "the data-URI label must not decide which decoder reads the content"
    );
}

#[test]
fn a_correctly_labelled_png_is_unaffected() {
    let frame = image::RgbaImage::from_pixel(8, 8, image::Rgba([10, 200, 60, 255]));
    let mut png = Vec::new();
    image::DynamicImage::ImageRgba8(frame)
        .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        .expect("encode png");

    assert_eq!(
        render_center(&svg_with_embedded("image/png", &png)),
        (10, 200, 60, 255)
    );
}
