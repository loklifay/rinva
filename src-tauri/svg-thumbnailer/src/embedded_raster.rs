//! Raster images inside SVG `data:` URIs, typed by signature rather than the declared MIME.
//!
//! The app includes this file through `#[path]`, so it uses only `resvg`, shared by both crates.

use resvg::usvg;

/// Real type of a raster in a `data:` URI. Editors write `data:image/png` over JPEG data, and
/// browsers sniff the content (HTML Standard, "MIME Sniffing").
///
/// `None` keeps the declared type.
fn sniff_data_uri_mime(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if data.starts_with(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if data.len() >= 12 && data.starts_with(b"RIFF") && data[8..12] == *b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// The default usvg `xlink:href` resolver with only the MIME string replaced.
pub(crate) fn href_resolver() -> usvg::ImageHrefResolver<'static> {
    let default_resolver = usvg::ImageHrefResolver::default_data_resolver();
    usvg::ImageHrefResolver {
        resolve_data: Box::new(move |mime, data, options, resolvers| {
            let mime = sniff_data_uri_mime(&data).unwrap_or(mime);
            default_resolver(mime, data, options, resolvers)
        }),
        ..usvg::ImageHrefResolver::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_data_uri_is_typed_by_its_signature() {
        for (name, data, expected) in [
            ("png", &b"\x89PNG\r\n\x1a\n\0\0\0\r"[..], Some("image/png")),
            (
                "jpeg",
                &b"\xff\xd8\xff\xe0\0\x10JFIF"[..],
                Some("image/jpeg"),
            ),
            ("gif87", &b"GIF87a\x10\0\x10\0"[..], Some("image/gif")),
            ("gif89", &b"GIF89a\x10\0\x10\0"[..], Some("image/gif")),
            ("webp", &b"RIFF\x24\0\0\0WEBPVP8 "[..], Some("image/webp")),
            // Same RIFF container, but audio.
            ("wave", &b"RIFF\x24\0\0\0WAVEfmt "[..], None),
            // Truncated: must not read past the end.
            ("short riff", &b"RIFF"[..], None),
            ("unknown", &b"nothing recognisable here"[..], None),
            ("empty", &b""[..], None),
        ] {
            assert_eq!(sniff_data_uri_mime(data), expected, "{name}");
        }
    }
}
