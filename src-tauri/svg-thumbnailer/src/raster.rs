//! SVG rasterization into thumbnail pixels.
//!
//! Font settings and the size limit mirror `utils::svg_options` and `utils::MAX_SVG_SIZE` of the
//! app so the thumbnail matches the viewer.

use std::sync::{Arc, LazyLock};

use resvg::tiny_skia;
use resvg::usvg;

/// Size limit checked before parsing; an allocation failure aborts the Explorer surrogate.
pub const MAX_SVG_SIZE: u64 = 20 * 1024 * 1024;

/// System fonts, loaded once per process; usvg silently drops `<text>` with an empty fontdb.
static FONTDB: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
    let mut db = usvg::fontdb::Database::new();
    db.load_system_fonts();
    Arc::new(db)
});

fn options() -> usvg::Options<'static> {
    usvg::Options {
        fontdb: FONTDB.clone(),
        image_href_resolver: crate::embedded_raster::href_resolver(),
        ..usvg::Options::default()
    }
}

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

    let mut bgra = Vec::with_capacity((width as usize) * (height as usize) * 4);
    for pixel in pixmap.pixels() {
        bgra.extend_from_slice(&[pixel.blue(), pixel.green(), pixel.red(), pixel.alpha()]);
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
