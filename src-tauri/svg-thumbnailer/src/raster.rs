//! SVG rasterization into thumbnail pixels.

use resvg::tiny_skia;
use resvg::usvg;

use crate::svg_settings::{MAX_SVG_SIZE, options};

/// Premultiplied BGRA, the GDI ARGB bitmap format (`WTSAT_ARGB`).
pub struct Thumbnail {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

/// Rasterizes the SVG into a `max_side` square, keeping proportions.
/// `None` on any failure; Explorer then shows the type icon.
pub fn render(svg: &[u8], max_side: u32) -> Option<Thumbnail> {
    if svg.len() as u64 > MAX_SVG_SIZE || max_side == 0 {
        return None;
    }

    let tree = usvg::Tree::from_data(svg, &options()).ok()?;

    let size = tree.size();
    let longest = size.width().max(size.height());
    if longest <= 0.0 {
        return None;
    }
    let scale = max_side as f32 / longest;

    let width = (size.width() * scale).round().max(1.0) as u32;
    let height = (size.height() * scale).round().max(1.0) as u32;

    let mut pixmap = tiny_skia::Pixmap::new(width, height)?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );

    // Swapping channels keeps the premultiplied alpha that GDI expects.
    let mut bgra = pixmap.take();
    for pixel in bgra.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }

    Some(Thumbnail {
        width,
        height,
        bgra,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    const SQUARE_SVG: &[u8] =
        br##"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#f00"/></svg>"##;

    #[test]
    fn a_wide_svg_fits_the_requested_side_keeping_proportions() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#00f"/></svg>"##;
        let thumb = render(svg, 64).expect("must rasterize");
        assert_eq!(thumb.width, 64);
        assert_eq!(thumb.height, 32);
        assert_eq!(thumb.bgra.len(), 64 * 32 * 4);
    }

    #[test]
    fn an_opaque_red_square_lands_as_bgra() {
        let thumb = render(SQUARE_SVG, 8).expect("must rasterize");
        assert_eq!(thumb.width, 8);
        assert_eq!(thumb.height, 8);
        assert_eq!(&thumb.bgra[0..4], &[0, 0, 255, 255]);
    }

    #[test]
    fn a_translucent_square_stays_premultiplied() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#f00" fill-opacity="0.5"/></svg>"##;
        let thumb = render(svg, 8).expect("must rasterize");
        assert_eq!(&thumb.bgra[0..4], &[0, 0, 128, 128]);
    }

    #[test]
    fn an_oversized_file_is_refused() {
        let huge = vec![b' '; (MAX_SVG_SIZE + 1) as usize];
        assert!(render(&huge, 64).is_none());
    }

    #[test]
    fn broken_input_is_refused_without_panic() {
        assert!(render(b"not an svg at all", 64).is_none());
        assert!(render(b"", 64).is_none());
    }
}
