//! SVG parse settings shared by the app and the Explorer thumbnail DLL, so a thumbnail matches the
//! viewer. The app includes this file through `#[path]` next to `embedded_raster`.

use std::sync::{Arc, LazyLock};

use resvg::usvg;

/// Size limit checked before parsing. An allocation failure aborts the process, and inside
/// Explorer that is the `dllhost.exe` surrogate.
pub const MAX_SVG_SIZE: u64 = 20 * 1024 * 1024;

/// System fonts, loaded once per process. With an empty database usvg silently drops `<text>`.
static FONTDB: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
    let mut database = usvg::fontdb::Database::new();
    database.load_system_fonts();
    Arc::new(database)
});

pub fn options() -> usvg::Options<'static> {
    usvg::Options {
        fontdb: FONTDB.clone(),
        image_href_resolver: super::embedded_raster::href_resolver(),
        ..usvg::Options::default()
    }
}
