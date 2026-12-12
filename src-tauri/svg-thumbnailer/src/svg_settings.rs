//! SVG parse settings shared by the app and the Explorer thumbnail DLL, so a thumbnail matches the
//! viewer. The app includes this file through `#[path]` next to `embedded_raster`.

use std::sync::LazyLock;

use resvg::usvg;

/// Size limit checked before parsing. An allocation failure aborts the process, and inside
/// Explorer that is the `dllhost.exe` surrogate.
pub const MAX_SVG_SIZE: u64 = 20 * 1024 * 1024;

/// System fonts, scanned on the first `<text>`. Without them usvg silently drops text.
static FONTS: LazyLock<usvg::FontdbResolver> = LazyLock::new(usvg::FontdbResolver::system);

pub fn resolvers() -> usvg::Resolvers<'static> {
    usvg::Resolvers {
        image_href: super::embedded_raster::href_resolver(),
        font: &*FONTS,
    }
}

/// Parses SVG text or gzip-compressed SVGZ with the shared resolvers.
pub fn parse(data: &[u8]) -> Result<usvg::Tree, usvg::Error> {
    usvg::Tree::from_data(data, &usvg::Options::default(), &resolvers())
}
