use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use std::fs::File;
use std::io::{BufRead, BufReader, Cursor};
use std::path::{Path, PathBuf};

pub const MAX_IMAGE_DIMENSIONS: u32 = 16384;

/// Half the cores, at least two: the size of every background pool, leaving the rest to
/// `load_image`. `rayon::current_num_threads` would start an unused global pool.
#[must_use]
pub fn half_of_cores() -> usize {
    std::thread::available_parallelism()
        .map(std::num::NonZeroUsize::get)
        .unwrap_or(4)
        .div_euclid(2)
        .max(2)
}

/// Memory budget of one decode: the squared side limit at RGBA8.
pub const MAX_DECODE_ALLOC: u64 = MAX_IMAGE_DIMENSIONS as u64 * MAX_IMAGE_DIMENSIONS as u64 * 4;

/// Decoder limits for the `image` crate. Without them a header's dimensions drive allocation, and
/// an allocation failure aborts the process. Not every codec honors `max_alloc`.
#[must_use]
pub fn decode_limits() -> image::Limits {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSIONS);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSIONS);
    limits.max_alloc = Some(MAX_DECODE_ALLOC);
    limits
}

/// Decoder of `reader` under `limits`, with `read_tags` run before the limits apply:
/// `TiffDecoder::set_limits` caps tag values at the page's pixel bytes and loses a small page's ICC.
pub fn decoder_with_tags<T>(
    mut reader: ImageReader<BufReader<File>>,
    limits: image::Limits,
    read_tags: impl FnOnce(&mut dyn ImageDecoder) -> T,
) -> image::ImageResult<(Box<dyn ImageDecoder>, T)> {
    if reader.format() == Some(ImageFormat::Tiff) {
        let mut decoder = image::codecs::tiff::TiffDecoder::new(reader.into_inner())?;
        let tags = read_tags(&mut decoder);
        decoder.set_limits(limits)?;
        return Ok((Box::new(decoder), tags));
    }
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    let tags = read_tags(&mut decoder);
    Ok((Box::new(decoder), tags))
}

/// Decodes an in-memory image under [`decode_limits`].
pub fn decode_bytes(bytes: &[u8]) -> image::ImageResult<DynamicImage> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    reader.limits(decode_limits());
    reader.decode()
}

/// Rotates by a multiple of 90°; negative angles are accepted (`-90` = `270`), angles off the
/// 90° grid leave the image unchanged. The single place angles are normalized.
#[must_use]
pub fn rotate_quarter_turns(img: DynamicImage, angle: i32) -> DynamicImage {
    match angle.rem_euclid(360) {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    }
}

/// Orientation as an element of the square's symmetry group: a horizontal mirror followed by a
/// clockwise rotation, which gives the eight EXIF tags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub struct Orientation {
    /// Clockwise quarter turns, 0..=3, applied after mirroring.
    quarters: u8,
    mirrored: bool,
}

impl Orientation {
    pub const IDENTITY: Self = Self {
        quarters: 0,
        mirrored: false,
    };

    /// From an EXIF tag (1..=8); other values mean no transform.
    pub const fn from_exif(tag: u8) -> Self {
        let (quarters, mirrored) = match tag {
            2 => (0, true),
            3 => (2, false),
            4 => (2, true),
            5 => (3, true),
            6 => (1, false),
            7 => (1, true),
            8 => (3, false),
            _ => (0, false),
        };
        Self { quarters, mirrored }
    }

    #[must_use]
    pub const fn to_exif(self) -> u8 {
        match (self.quarters, self.mirrored) {
            (0, false) => 1,
            (0, true) => 2,
            (2, false) => 3,
            (2, true) => 4,
            (3, true) => 5,
            (1, false) => 6,
            (1, true) => 7,
            _ => 8,
        }
    }

    /// The viewer transform: rotation, then flips, as in [`apply_view_transform`].
    pub fn from_view(rotation: i32, flip_horizontal: bool, flip_vertical: bool) -> Self {
        let quarters = rotation.rem_euclid(360) / 90;
        // `M ∘ R(a) = R(-a) ∘ M`.
        let (quarters, mirrored) = match (flip_horizontal, flip_vertical) {
            (false, false) => (quarters, false),
            (true, false) => (-quarters, true),
            (false, true) => (2 - quarters, true),
            (true, true) => (quarters + 2, false),
        };
        Self {
            quarters: quarters.rem_euclid(4) as u8,
            mirrored,
        }
    }

    /// Applies `self` after `base`: `R(b) ∘ M^m ∘ R(a) ∘ M^n = R(b ± a) ∘ M^(m xor n)`, `a`
    /// negated when a mirror sits between the rotations.
    pub fn after(self, base: Self) -> Self {
        let base_quarters = i32::from(base.quarters);
        let turned = if self.mirrored {
            -base_quarters
        } else {
            base_quarters
        };
        Self {
            quarters: (i32::from(self.quarters) + turned).rem_euclid(4) as u8,
            mirrored: self.mirrored != base.mirrored,
        }
    }

    #[must_use]
    pub const fn swaps_axes(self) -> bool {
        self.quarters % 2 == 1
    }

    pub fn inverse(self) -> Self {
        if self.mirrored {
            return self;
        }
        Self {
            quarters: (4 - self.quarters) % 4,
            mirrored: false,
        }
    }

    #[must_use]
    pub const fn dimensions(self, (width, height): (u32, u32)) -> (u32, u32) {
        if self.swaps_axes() {
            (height, width)
        } else {
            (width, height)
        }
    }

    /// Where pixel `(x, y)` of a `width`×`height` image lands, which must lie inside the image.
    #[must_use]
    pub fn map_point(self, (x, y): (u32, u32), (width, height): (u32, u32)) -> (u32, u32) {
        let (mut x, mut y, mut width, mut height) = (x, y, width, height);
        if self.mirrored {
            x = width - 1 - x;
        }
        for _ in 0..self.quarters {
            (x, y, width, height) = (height - 1 - y, x, height, width);
        }
        (x, y)
    }
}

impl From<image::metadata::Orientation> for Orientation {
    fn from(orientation: image::metadata::Orientation) -> Self {
        Self::from_exif(orientation.to_exif())
    }
}

/// A frame and its transforms as the viewer shows them, for commands that write the on-screen
/// result. Absent fields mean the first frame, untransformed.
#[derive(Debug, Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShownFrame {
    /// Page or animation frame.
    pub frame: u32,
    pub rotation: i32,
    pub flip_horizontal: bool,
    pub flip_vertical: bool,
    pub invert: bool,
}

impl ShownFrame {
    /// The turns and flips [`Self::apply`] makes.
    pub fn turn(self) -> Orientation {
        Orientation::from_view(self.rotation, self.flip_horizontal, self.flip_vertical)
    }

    #[must_use]
    pub fn apply(self, img: DynamicImage) -> DynamicImage {
        apply_view_transform(
            img,
            self.rotation,
            self.flip_horizontal,
            self.flip_vertical,
            self.invert,
        )
    }
}

/// Brings the image to what the viewer shows, for commands working on the on-screen result
/// (crop, print). The order matters: rotation, flips, then inversion.
#[must_use]
pub fn apply_view_transform(
    mut img: DynamicImage,
    rotation: i32,
    flip_horizontal: bool,
    flip_vertical: bool,
    invert: bool,
) -> DynamicImage {
    img = rotate_quarter_turns(img, rotation);

    if flip_horizontal {
        img = img.fliph();
    }
    if flip_vertical {
        img = img.flipv();
    }

    if invert {
        let mut rgba = img.into_rgba8();
        for pixel in rgba.pixels_mut() {
            pixel[0] = 255 - pixel[0];
            pixel[1] = 255 - pixel[1];
            pixel[2] = 255 - pixel[2];
        }
        img = DynamicImage::ImageRgba8(rgba);
    }

    img
}

/// Straight-alpha `[r, g, b, a]` composited over an opaque `background`, each channel rounded
/// to nearest. Callers that flatten for different outputs share it so the same pixel matches.
#[must_use]
pub fn composite_over([red, green, blue, alpha]: [u8; 4], background: [u8; 3]) -> [u8; 3] {
    let alpha = u32::from(alpha);
    let channel = |value: u8, under: u8| {
        ((u32::from(value) * alpha + u32::from(under) * (255 - alpha) + 127) / 255) as u8
    };
    [
        channel(red, background[0]),
        channel(green, background[1]),
        channel(blue, background[2]),
    ]
}

/// The image exceeds a command limit. Limits are internal, so only the dimensions go into the
/// error parameters.
pub fn image_too_large(width: u32, height: u32, detail: impl Into<String>) -> CommandError {
    CommandError::new(ErrorCode::ImageTooLarge, detail)
        .with("width", width.to_string())
        .with("height", height.to_string())
}

/// Whether a side exceeds [`MAX_IMAGE_DIMENSIONS`]. Zero size and area or memory limits are
/// checked separately by callers that need them.
#[must_use]
pub fn exceeds_max_dimensions(width: u32, height: u32) -> bool {
    width > MAX_IMAGE_DIMENSIONS || height > MAX_IMAGE_DIMENSIONS
}

/// Rejects an image with a side over [`MAX_IMAGE_DIMENSIONS`].
pub fn ensure_max_dimensions(width: u32, height: u32) -> CommandResult<()> {
    if exceeds_max_dimensions(width, height) {
        return Err(dimensions_too_large(width, height));
    }
    Ok(())
}

/// Error for a side over [`MAX_IMAGE_DIMENSIONS`].
pub fn dimensions_too_large(width: u32, height: u32) -> CommandError {
    image_too_large(
        width,
        height,
        format!("Image dimensions {width}x{height} exceed maximum {MAX_IMAGE_DIMENSIONS}"),
    )
    .with("max", MAX_IMAGE_DIMENSIONS.to_string())
}

/// SVG over [`MAX_SVG_SIZE`]. The `Bytes` suffix on the parameters tells the frontend to format
/// them as file sizes.
pub fn svg_too_large(size: u64) -> CommandError {
    CommandError::new(
        ErrorCode::FileTooLarge,
        format!("SVG file too large: {size} bytes (max {MAX_SVG_SIZE} bytes)"),
    )
    .with("sizeBytes", size.to_string())
    .with("maxBytes", MAX_SVG_SIZE.to_string())
}

/// Reads SVG text after checking the file size. Every whole-file `.svg` read goes through it.
pub fn read_svg_limited(path: &str) -> CommandResult<String> {
    let size = std::fs::metadata(path)
        .context("Failed to read SVG metadata")?
        .len();
    if size > MAX_SVG_SIZE {
        return Err(svg_too_large(size));
    }
    std::fs::read_to_string(path).context("Failed to read SVG")
}

pub fn read_svg_tree(path: &str) -> CommandResult<resvg::usvg::Tree> {
    let svg_data = read_svg_limited(path)?;
    parse_svg(svg_data.as_bytes()).context("Failed to parse SVG")
}

/// Renders `tree` onto a `width`×`height` canvas; the caller chooses the fit geometry.
pub fn render_svg(
    tree: &resvg::usvg::Tree,
    width: u32,
    height: u32,
    transform: resvg::tiny_skia::Transform,
) -> CommandResult<resvg::tiny_skia::Pixmap> {
    let mut pixmap =
        resvg::tiny_skia::Pixmap::new(width, height).ok_or("Failed to create pixmap")?;
    resvg::render(tree, transform, &mut pixmap.as_mut());
    Ok(pixmap)
}

/// Undoes tiny-skia's alpha premultiplication in the pixmap's own buffer.
pub fn svg_pixmap_to_image(pixmap: resvg::tiny_skia::Pixmap) -> CommandResult<DynamicImage> {
    let (width, height) = (pixmap.width(), pixmap.height());
    let image = image::RgbaImage::from_raw(width, height, pixmap.take_demultiplied())
        .ok_or("Failed to create image from SVG data")?;
    Ok(DynamicImage::ImageRgba8(image))
}

/// Dense bit set by index, used for "pixel visited" marks.
pub struct BitSet {
    words: Vec<u64>,
}

impl BitSet {
    #[must_use]
    pub fn new(len: usize) -> Self {
        Self {
            words: vec![0; len.div_ceil(64)],
        }
    }

    #[must_use]
    pub fn get(&self, index: usize) -> bool {
        self.words[index / 64] >> (index % 64) & 1 == 1
    }

    pub fn set(&mut self, index: usize) {
        self.words[index / 64] |= 1 << (index % 64);
    }

    /// First unmarked index, or `None` if all are marked.
    #[must_use]
    pub fn first_unset(&self) -> Option<usize> {
        self.words
            .iter()
            .enumerate()
            .find(|(_, word)| **word != u64::MAX)
            .map(|(index, word)| index * 64 + word.trailing_ones() as usize)
    }
}

/// Whether the image fits the decode budget (32 bits per pixel). For callers that allocate the
/// pixel buffer themselves (WIC, system thumbnails) and must check before `vec!`.
#[must_use]
pub fn fits_decode_budget(width: u32, height: u32) -> bool {
    u64::from(width) * u64::from(height) * 4 <= MAX_DECODE_ALLOC
}

#[path = "../svg-thumbnailer/src/embedded_raster.rs"]
mod embedded_raster;
#[path = "../svg-thumbnailer/src/svg_settings.rs"]
mod svg_settings;

pub use svg_settings::{MAX_SVG_SIZE, parse as parse_svg};

/// Detects reserved Windows device names in the stem. Win32 matches them with any extension
/// (`NUL.txt`) and counts `¹`, `²`, `³` in `COM#` and `LPT#` as digits.
fn is_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name);
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let Some(port) = upper
        .strip_prefix("COM")
        .or_else(|| upper.strip_prefix("LPT"))
    else {
        return false;
    };
    matches!(
        port,
        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
    )
}

/// Validates a bare file name against Win32 rules. The verbatim form `\\?\…` disables trailing
/// space and dot trimming and device-name detection, so "`photo.jpg `" could otherwise be created.
pub fn validate_file_name(name: &str) -> CommandResult<()> {
    let invalid = |detail: &'static str| CommandError::new(ErrorCode::FileNameInvalid, detail);

    if name.is_empty() {
        return Err(invalid("File name cannot be empty"));
    }
    if name.contains('\0') {
        return Err(invalid("File name contains null byte"));
    }
    if name.contains('/') || name.contains('\\') {
        return Err(invalid("File name must not contain path separators"));
    }
    if name
        .chars()
        .any(|c| "<>:\"|?*".contains(c) || c.is_control())
    {
        return Err(invalid("File name contains forbidden characters"));
    }
    if name.ends_with(' ') || name.ends_with('.') {
        return Err(invalid("File name must not end with a space or a period"));
    }
    if is_reserved_device_name(name) {
        return Err(invalid("File name is a reserved device name"));
    }
    Ok(())
}

/// Strips the verbatim prefix of `std::fs::canonicalize` (`\\?\C:\Photos` → `C:\Photos`,
/// `\\?\UNC\srv\share` → `\\srv\share`); paths are compared as strings, so one form must win.
#[must_use]
pub fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    use std::path::{Component, Prefix};

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return path;
    };
    let head = match prefix.kind() {
        Prefix::VerbatimDisk(letter) => format!("{}:\\", letter as char),
        Prefix::VerbatimUNC(server, share) => format!(
            r"\\{}\{}\",
            server.to_string_lossy(),
            share.to_string_lossy()
        ),
        _ => return path,
    };

    let mut result = PathBuf::from(head);
    for component in components {
        // The root is already in `head`; pushing it would reset the drive letter.
        if !matches!(component, Component::RootDir) {
            result.push(component.as_os_str());
        }
    }
    result
}

/// Canonicalizes a path and returns it in the ordinary, non-verbatim form.
pub fn canonicalize_normalized(path: &Path) -> CommandResult<PathBuf> {
    Ok(strip_verbatim_prefix(std::fs::canonicalize(path)?))
}

/// Canonicalizes a write path from the frontend: the parent must exist and the name is validated.
/// Writes are not confined to a root, as Tauri's capability scope covers only plugin commands.
/// Refuses read-only cache copies, also when `path` reaches them through a link.
pub fn resolve_output_path(path: &str) -> CommandResult<PathBuf> {
    let path = PathBuf::from(path);
    let parent = path
        .parent()
        .ok_or_else(|| CommandError::new(ErrorCode::PathNotAllowed, "Invalid path: no parent"))?;
    let filename = path.file_name().ok_or_else(|| {
        CommandError::new(ErrorCode::FileNameInvalid, "Invalid path: no filename")
    })?;
    validate_file_name(&filename.to_string_lossy())?;

    let resolved = canonicalize_normalized(parent)?.join(filename);
    crate::read_only::deny_write(&resolved.to_string_lossy())?;
    Ok(resolved)
}

/// [`ImageReader`] with the format taken from the file signature, else the extension; the second
/// value is the signature-detected format. It is read from the open file's buffer, saving a
/// `CreateFile`.
pub fn sniffed_reader(
    path: &str,
) -> std::io::Result<(ImageReader<BufReader<File>>, Option<ImageFormat>)> {
    let mut source = BufReader::new(File::open(path)?);
    let sniffed = source.fill_buf().ok().and_then(format_from_header);
    let mut reader = ImageReader::new(source);
    if let Some(format) = sniffed.or_else(|| ImageFormat::from_path(path).ok()) {
        reader.set_format(format);
    }
    Ok((reader, sniffed))
}

/// Extension of the container the file holds, by its signature when that contradicts the name. SVG
/// and RAW, a TIFF by signature, keep the name's, as does a signature without an `image` decoder.
#[must_use]
pub fn container_ext(path: &str) -> String {
    let named = ext_of(path);
    if named == "svg" || is_raw_format(&named) {
        return named;
    }
    let Ok((_, Some(format))) = sniffed_reader(path) else {
        return named;
    };
    let held = match format {
        ImageFormat::Jpeg => "jpg",
        ImageFormat::Png => "png",
        ImageFormat::Gif => "gif",
        ImageFormat::WebP => "webp",
        ImageFormat::Bmp => "bmp",
        ImageFormat::Tiff => "tif",
        ImageFormat::Ico => "ico",
        _ => return named,
    };
    if get_format_from_extension(&named) == Some(format) {
        named
    } else {
        held.to_string()
    }
}

fn format_from_header(header: &[u8]) -> Option<ImageFormat> {
    if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(ImageFormat::Jpeg);
    }
    if header.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(ImageFormat::Png);
    }
    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    if header.len() >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"WEBP" {
        return Some(ImageFormat::WebP);
    }
    if header.starts_with(b"BM") {
        return Some(ImageFormat::Bmp);
    }
    if header.starts_with(&[0x49, 0x49, 0x2A, 0x00])
        || header.starts_with(&[0x4D, 0x4D, 0x00, 0x2A])
    {
        return Some(ImageFormat::Tiff);
    }
    if header.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return Some(ImageFormat::Ico);
    }

    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        let brand = &header[8..12];
        if brand == b"avif" || brand == b"avis" || brand == b"mif1" {
            return Some(ImageFormat::Avif);
        }
    }

    // JXL has no `ImageFormat`; `jxl-oxide` decodes it, selected by extension.
    None
}

pub const RAW_EXTENSIONS: &[&str] = &[
    "cr2", "cr3", "nef", "arw", "dng", "orf", "raf", "pef", "srw", "rw2",
];

pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "bmp", "webp", "tiff", "tif", "svg", "ico", "avif", "heic",
    "heif", "jxl", "cr2", "cr3", "nef", "arw", "dng", "orf", "raf", "pef", "srw", "rw2",
];

/// Longest image or archive extension; sizes the stack buffer where the fast listing compares
/// UTF-16 extensions.
pub const MAX_EXTENSION_LEN: usize = max_extension_len();

const fn max_extension_len() -> usize {
    let mut max = 0;
    let mut i = 0;
    while i < SUPPORTED_EXTENSIONS.len() {
        let len = SUPPORTED_EXTENSIONS[i].len();
        if len > max {
            max = len;
        }
        i += 1;
    }
    let mut i = 0;
    while i < crate::archive::ARCHIVE_EXTENSIONS.len() {
        let len = crate::archive::ARCHIVE_EXTENSIONS[i].len();
        if len > max {
            max = len;
        }
        i += 1;
    }
    max
}

/// Extensions the app can write (the save dialog filter); each has an encoder in
/// [`get_format_from_extension`].
pub const SUPPORTED_EXTENSIONS_STANDARD: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "bmp", "webp", "tiff", "tif", "ico",
];

/// Parses `#RRGGBB` or `#RRGGBBAA`; `#` is optional. Non-ASCII input is rejected before slicing,
/// where a multibyte character would panic.
pub fn parse_hex_color(input: &str) -> Result<[u8; 4], String> {
    let hex = input.trim_start_matches('#');
    if !hex.is_ascii() || (hex.len() != 6 && hex.len() != 8) {
        return Err(format!("Invalid hex color: #{}", hex));
    }

    let r = u8::from_str_radix(&hex[0..2], 16).map_err(|_| "Invalid red component")?;
    let g = u8::from_str_radix(&hex[2..4], 16).map_err(|_| "Invalid green component")?;
    let b = u8::from_str_radix(&hex[4..6], 16).map_err(|_| "Invalid blue component")?;
    let a = if hex.len() == 8 {
        u8::from_str_radix(&hex[6..8], 16).map_err(|_| "Invalid alpha component")?
    } else {
        255
    };

    Ok([r, g, b, a])
}

/// NUL-terminated UTF-16 for `PCWSTR`; the buffer must outlive the call.
#[cfg(windows)]
#[must_use]
pub fn wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// String from a Win32 UTF-16 buffer up to the first NUL; unpaired surrogates are replaced.
#[cfg(windows)]
#[must_use]
pub fn string_from_wide(buffer: &[u16]) -> String {
    let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..len])
}

/// Path comparison key; on Windows case is ignored and separators are interchangeable.
pub fn path_compare_key(p: &Path) -> String {
    #[cfg(target_os = "windows")]
    {
        p.to_string_lossy().replace('/', "\\").to_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        p.to_string_lossy().into_owned()
    }
}

/// Whether the path lies inside `root` at any depth.
#[must_use]
pub fn is_within(path: &Path, root: &Path) -> bool {
    let key = path_compare_key(path);
    let root = path_compare_key(root);
    // The separator check keeps `…\archives-old\x` out of `…\archives`.
    key.strip_prefix(&root)
        .is_some_and(|rest| rest.starts_with(std::path::MAIN_SEPARATOR))
}

/// File time since the Unix epoch; `None` if the file system has none or it precedes the epoch.
#[must_use]
pub fn since_unix_epoch(
    time: std::io::Result<std::time::SystemTime>,
) -> Option<std::time::Duration> {
    time.ok()?.duration_since(std::time::UNIX_EPOCH).ok()
}

/// File time in whole Unix seconds, rounded down and negative before the epoch, for dates the
/// user sees and edits. `None` if the file system has none.
#[must_use]
pub fn signed_unix_secs(time: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    match time.ok()?.duration_since(std::time::UNIX_EPOCH) {
        Ok(after) => i64::try_from(after.as_secs()).ok(),
        Err(before) => {
            let before = before.duration();
            let whole = i64::try_from(before.as_secs()).ok()?;
            Some(-whole - i64::from(before.subsec_nanos() > 0))
        }
    }
}

/// Modification time in Unix seconds; zero if unavailable, so the file stays in listings.
#[must_use]
pub fn modified_unix_secs(metadata: &std::fs::Metadata) -> u64 {
    since_unix_epoch(metadata.modified()).map_or(0, |since| since.as_secs())
}

/// Creation time on the [`modified_unix_secs`] scale, zero if the file system does not keep it.
#[must_use]
pub fn created_unix_secs(metadata: &std::fs::Metadata) -> u64 {
    since_unix_epoch(metadata.created()).map_or(0, |since| since.as_secs())
}

pub fn ext_of<P: AsRef<Path>>(path: P) -> String {
    path.as_ref()
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
}

/// What a gallery tile with this extension is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtensionClass {
    Image,
    Raw,
    /// Opens as a folder, not an image ([`is_supported_extension`]).
    Archive,
}

/// Classifies an extension in any letter case without allocating, `None` if the gallery does not
/// list it.
#[must_use]
pub fn classify_extension(ext: &str) -> Option<ExtensionClass> {
    let known = |list: &[&str]| list.iter().any(|item| item.eq_ignore_ascii_case(ext));
    if known(RAW_EXTENSIONS) {
        Some(ExtensionClass::Raw)
    } else if known(SUPPORTED_EXTENSIONS) {
        Some(ExtensionClass::Image)
    } else if known(crate::archive::ARCHIVE_EXTENSIONS) {
        Some(ExtensionClass::Archive)
    } else {
        None
    }
}

pub fn is_raw_format(ext: &str) -> bool {
    classify_extension(ext) == Some(ExtensionClass::Raw)
}

pub fn is_supported_extension(ext: &str) -> bool {
    matches!(
        classify_extension(ext),
        Some(ExtensionClass::Image | ExtensionClass::Raw)
    )
}

/// Extension the gallery shows as a tile: an image or an archive.
#[must_use]
pub fn is_listable_extension(ext: &str) -> bool {
    classify_extension(ext).is_some()
}

pub fn get_format_from_extension(ext: &str) -> Option<ImageFormat> {
    match ext.to_lowercase().as_str() {
        "jpg" | "jpeg" => Some(ImageFormat::Jpeg),
        "png" => Some(ImageFormat::Png),
        "gif" => Some(ImageFormat::Gif),
        "bmp" => Some(ImageFormat::Bmp),
        "ico" => Some(ImageFormat::Ico),
        "tiff" | "tif" => Some(ImageFormat::Tiff),
        "webp" => Some(ImageFormat::WebP),
        // No AVIF: the encoder is not built, and the WebView shows `.avif` itself.
        _ => None,
    }
}

/// Encoder for the destination extension, or [`ErrorCode::UnsupportedFormat`]. It has no default
/// format: the destination often equals the source, and a RAW, HEIC or SVG would get PNG bytes.
pub fn output_format(ext: &str) -> CommandResult<ImageFormat> {
    get_format_from_extension(ext).ok_or_else(|| {
        CommandError::new(
            ErrorCode::UnsupportedFormat,
            format!("Unsupported output format: '.{ext}'"),
        )
        .with("format", ext)
    })
}

/// Embedded RAW preview ([`crate::raw_preview`]), the cheap path without sensor development,
/// oriented for display.
pub fn raw_embedded_image(path: &str) -> Option<DynamicImage> {
    let preview = crate::raw_preview::largest_preview(path)?;
    let mut image = decode_bytes(&preview.bytes).ok()?;
    image.apply_orientation(preview.orientation);
    Some(image)
}

/// Full sensor development by the system WIC codec ("Raw Image Extension" from the Store), the
/// costly path. No alpha; oriented as [`crate::raw_preview::orientation`] says.
#[cfg(windows)]
pub fn raw_developed_image(path: &str) -> CommandResult<DynamicImage> {
    use crate::windows_wic::DecodeError;

    match crate::windows_wic::decode_scaled_detailed(path, MAX_IMAGE_DIMENSIONS) {
        Ok(image) => {
            let mut image = DynamicImage::ImageRgb8(image.into_rgb8());
            image.apply_orientation(crate::raw_preview::orientation(path));
            Ok(image)
        }
        Err(DecodeError::NoCodec) => Err(CommandError::new(
            ErrorCode::RawCodecMissing,
            format!("No system RAW codec for {path}"),
        )),
        Err(DecodeError::TooLarge { width, height }) => Err(dimensions_too_large(width, height)),
        Err(DecodeError::Failed(message)) => {
            Err(CommandError::new(ErrorCode::DecodeFailed, message))
        }
    }
}

#[cfg(not(windows))]
pub fn raw_developed_image(path: &str) -> CommandResult<DynamicImage> {
    Err(CommandError::new(
        ErrorCode::UnsupportedFormat,
        format!("RAW development needs a system codec: {path}"),
    ))
}

/// Decodes under [`decode_limits`] by the signature, then by the extension and the signatures only
/// `image` knows. The file is streamed, and the error is that of the first attempt.
pub fn try_decode_with_formats(path: &str) -> CommandResult<DynamicImage> {
    let (mut reader, _) = sniffed_reader(path).context("Failed to read file")?;
    let mut tried = vec![reader.format()];
    reader.limits(decode_limits());
    let error = match reader.decode() {
        Ok(image) => return Ok(image),
        Err(error) => error,
    };

    let guessed = ImageReader::open(path)
        .and_then(ImageReader::with_guessed_format)
        .ok()
        .and_then(|reader| reader.format());
    let named = ImageFormat::from_path(path).ok();
    for format in [named, guessed].into_iter().flatten() {
        if tried.contains(&Some(format)) {
            continue;
        }
        tried.push(Some(format));
        let mut reader = ImageReader::open(path).context("Failed to read file")?;
        reader.set_format(format);
        reader.limits(decode_limits());
        if let Ok(image) = reader.decode() {
            return Ok(image);
        }
    }
    Err(error).context("Failed to decode image")
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageFormat;

    /// Each test needs its own `name`, because tests run in parallel.
    fn write_magic_temp(name: &str, bytes: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join("rinva_test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(name);
        std::fs::write(&path, bytes).expect("write the temporary file");
        path
    }

    fn sniffed_format(path: &str) -> Option<ImageFormat> {
        sniffed_reader(path).ok().and_then(|(_, format)| format)
    }

    #[test]
    fn the_container_follows_the_signature_except_for_raw_and_svg() {
        const GIF: &[u8] = b"GIF89a0000000000";
        const TIFF: &[u8] = b"II*\0\x08\0\0\0\0\0\0\0";
        for (name, bytes, expected) in [
            ("container_gif.png", GIF, "gif"),
            ("container_gif.bmp", GIF, "gif"),
            ("container_tiff.png", TIFF, "tif"),
            ("container_tiff.tiff", TIFF, "tiff"),
            ("container_raw.nef", TIFF, "nef"),
            ("container_vector.svg", GIF, "svg"),
            ("container_unknown.png", b"no signature", "png"),
        ] {
            let path = write_magic_temp(name, bytes);
            assert_eq!(container_ext(&path.to_string_lossy()), expected, "{name}");
            let _ = std::fs::remove_file(&path);
        }
    }

    #[test]
    fn a_failed_fallback_decode_tells_the_reason_of_the_real_format() {
        let path = write_magic_temp("cut_animation.jpg", b"GIF89a");

        let error = try_decode_with_formats(&path.to_string_lossy())
            .expect_err("a header without a frame must not decode");

        let _ = std::fs::remove_file(&path);
        assert!(error.to_string().contains("Gif"), "{error}");
    }

    /// A PNG consisting of a header that claims the dimensions, with no pixels.
    fn png_header_claiming(width: u32, height: u32) -> Vec<u8> {
        fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(12 + payload.len());
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(payload);
            let mut crc_input = kind.to_vec();
            crc_input.extend_from_slice(payload);
            out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
            out
        }

        // Without a valid CRC the decoder rejects the header before checking limits.
        fn crc32(data: &[u8]) -> u32 {
            let mut crc = 0xffff_ffffu32;
            for byte in data {
                crc ^= u32::from(*byte);
                for _ in 0..8 {
                    crc = if crc & 1 != 0 {
                        (crc >> 1) ^ 0xedb8_8320
                    } else {
                        crc >> 1
                    };
                }
            }
            !crc
        }

        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        // Bit depth 8, color type 6 (RGBA), no interlacing.
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);

        let mut png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend_from_slice(&chunk(b"IHDR", &ihdr));
        png.extend_from_slice(&chunk(b"IEND", &[]));
        png
    }

    #[test]
    fn composite_over_rounds_to_the_nearest_value() {
        assert_eq!(composite_over([9, 0, 1, 0], [255, 128, 0]), [255, 128, 0]);
        assert_eq!(composite_over([9, 0, 1, 255], [255, 128, 0]), [9, 0, 1]);
        // 1 × 128 / 255 is 0.502: truncation would give 0.
        assert_eq!(composite_over([1, 1, 1, 128], [0, 0, 0]), [1, 1, 1]);
    }

    #[test]
    fn oversized_header_is_refused_before_allocating() {
        let png = png_header_claiming(MAX_IMAGE_DIMENSIONS + 1, MAX_IMAGE_DIMENSIONS + 1);

        let error = decode_bytes(&png).expect_err("a frame over the limit must be refused");
        assert!(
            matches!(error, image::ImageError::Limits(_)),
            "the refusal must come from the limits, not from the format: {error:?}"
        );
    }

    /// Control for the test above: here the failure comes from the missing pixels.
    #[test]
    fn header_within_limits_passes_the_limit_check() {
        let png = png_header_claiming(64, 64);

        let error = decode_bytes(&png).expect_err("the file has no pixels");
        assert!(
            !matches!(error, image::ImageError::Limits(_)),
            "the limit must not trigger on a 64x64 frame: {error:?}"
        );
    }

    #[test]
    fn parse_hex_color_variants() {
        assert_eq!(parse_hex_color("#ff8000").unwrap(), [255, 128, 0, 255]);
        assert_eq!(parse_hex_color("ff8000").unwrap(), [255, 128, 0, 255]);
        assert_eq!(parse_hex_color("#ff800040").unwrap(), [255, 128, 0, 64]);
        assert!(parse_hex_color("#fff").is_err());
        assert!(parse_hex_color("#gggggg").is_err());
    }

    #[test]
    fn parse_hex_color_rejects_non_ascii_without_panic() {
        // 6 bytes but 2 characters: a byte slice would split a character and panic.
        assert!(parse_hex_color("#♥♥").is_err());
    }

    #[test]
    fn ext_of_lowercases_and_tolerates_missing() {
        assert_eq!(ext_of("C:\\dir\\photo.JPG"), "jpg");
        assert_eq!(ext_of("photo.tar.gz"), "gz");
        assert_eq!(ext_of("no_extension"), "");
    }

    #[test]
    fn is_raw_format_known_extensions() {
        for ext in RAW_EXTENSIONS {
            assert!(is_raw_format(ext), "{} should be recognized as RAW", ext);
        }
    }

    #[test]
    fn extensions_are_classified_in_any_case() {
        assert_eq!(classify_extension("JPG"), Some(ExtensionClass::Image));
        assert_eq!(classify_extension("Cr3"), Some(ExtensionClass::Raw));
        assert_eq!(classify_extension("CBZ"), Some(ExtensionClass::Archive));
        assert_eq!(classify_extension("txt"), None);
        assert_eq!(classify_extension(""), None);
    }

    #[test]
    fn is_raw_format_case_insensitive() {
        assert!(is_raw_format("CR2"));
        assert!(is_raw_format("Nef"));
        assert!(is_raw_format("DNG"));
    }

    #[test]
    fn is_raw_format_non_raw() {
        assert!(!is_raw_format("jpg"));
        assert!(!is_raw_format("png"));
        assert!(!is_raw_format("bmp"));
        assert!(!is_raw_format(""));
    }

    #[test]
    fn extension_to_format_known() {
        assert_eq!(get_format_from_extension("jpg"), Some(ImageFormat::Jpeg));
        assert_eq!(get_format_from_extension("jpeg"), Some(ImageFormat::Jpeg));
        assert_eq!(get_format_from_extension("png"), Some(ImageFormat::Png));
        assert_eq!(get_format_from_extension("gif"), Some(ImageFormat::Gif));
        assert_eq!(get_format_from_extension("bmp"), Some(ImageFormat::Bmp));
        assert_eq!(get_format_from_extension("ico"), Some(ImageFormat::Ico));
        assert_eq!(get_format_from_extension("tiff"), Some(ImageFormat::Tiff));
        assert_eq!(get_format_from_extension("tif"), Some(ImageFormat::Tiff));
        assert_eq!(get_format_from_extension("webp"), Some(ImageFormat::WebP));
    }

    #[test]
    fn extension_to_format_case_insensitive() {
        assert_eq!(get_format_from_extension("JPG"), Some(ImageFormat::Jpeg));
        assert_eq!(get_format_from_extension("Png"), Some(ImageFormat::Png));
        assert_eq!(get_format_from_extension("WEBP"), Some(ImageFormat::WebP));
    }

    #[test]
    fn extension_to_format_unknown() {
        assert_eq!(get_format_from_extension("xyz"), None);
        assert_eq!(get_format_from_extension("cr2"), None);
        assert_eq!(get_format_from_extension(""), None);
    }

    /// Runs both RAW paths over a samples directory and prints mean colors to expose development
    /// shifts; `RINVA_RAW_DUMP` saves downscaled copies. Run with `--ignored --nocapture`.
    #[test]
    #[ignore = "diagnostic: needs a directory of RAW samples in RINVA_RAW_SAMPLES"]
    fn raw_samples_decode_and_develop() {
        use std::time::Instant;

        #[derive(Default)]
        struct Counts {
            preview_usable: usize,
            preview_small: usize,
            preview_missing: usize,
            develop_ok: usize,
            develop_failed: usize,
        }

        fn mean_rgb(img: &DynamicImage) -> [u64; 3] {
            let rgb = img.to_rgb8();
            let mut sums = [0u64; 3];
            for pixel in rgb.pixels() {
                for (sum, channel) in sums.iter_mut().zip(pixel.0) {
                    *sum += u64::from(channel);
                }
            }
            let count = u64::from(rgb.width()) * u64::from(rgb.height());
            sums.map(|sum| sum / count.max(1))
        }

        fn dump(dir: Option<&str>, name: &str, img: &DynamicImage) {
            let Some(dir) = dir else { return };
            let _ = std::fs::create_dir_all(dir);
            let path = std::path::Path::new(dir).join(format!("{name}.jpg"));
            let _ = img.thumbnail(1200, 1200).to_rgb8().save(path);
        }

        let dir = std::env::var("RINVA_RAW_SAMPLES").expect("set RINVA_RAW_SAMPLES");
        let dump_dir = std::env::var("RINVA_RAW_DUMP").ok();
        let mut counts = Counts::default();
        let mut seen: Vec<String> = Vec::new();
        let mut paths: Vec<PathBuf> = std::fs::read_dir(&dir)
            .expect("read samples dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| is_raw_format(&ext_of(path)))
            .collect();
        paths.sort();

        println!(
            "{:<40} {:>13} {:>6} {:>13} {:>6} {:>17}",
            "file", "preview", "ms", "develop", "ms", "RGB"
        );

        for path in &paths {
            let name: String = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("?")
                .chars()
                .take(40)
                .collect();
            let ext = ext_of(path);
            let path = path.to_string_lossy().to_string();
            seen.push(ext);

            let started = Instant::now();
            let preview = raw_embedded_image(&path);
            let preview_ms = started.elapsed().as_millis();
            let preview_side = preview
                .as_ref()
                .map(|img| img.width().max(img.height()))
                .unwrap_or(0);
            let preview_size = preview
                .as_ref()
                .map(|img| format!("{}x{}", img.width(), img.height()))
                .unwrap_or_else(|| "none".to_string());

            let started = Instant::now();
            let developed = raw_developed_image(&path);
            let develop_ms = started.elapsed().as_millis();
            let (develop_size, develop_rgb) = match &developed {
                Ok(img) => (
                    format!("{}x{}", img.width(), img.height()),
                    format!("{:?}", mean_rgb(img)),
                ),
                Err(error) => (
                    "error".to_string(),
                    error.to_string().chars().take(17).collect(),
                ),
            };

            if preview_side >= crate::raw_preview::USABLE_PREVIEW_SIDE {
                counts.preview_usable += 1;
            } else if preview_side > 0 {
                counts.preview_small += 1;
            } else {
                counts.preview_missing += 1;
            }
            if developed.is_ok() {
                counts.develop_ok += 1;
            } else {
                counts.develop_failed += 1;
            }

            println!(
                "{name:<40} {preview_size:>13} {preview_ms:>6} {develop_size:>13} {develop_ms:>6} {develop_rgb:>17}"
            );

            if let Some(img) = &preview {
                dump(dump_dir.as_deref(), &format!("{name}.preview"), img);
            }
            if let Ok(img) = &developed {
                dump(dump_dir.as_deref(), &format!("{name}.developed"), img);
            }
        }

        seen.sort_unstable();
        seen.dedup();
        println!(
            "
extensions covered: {seen:?}
             files in total: {}
             previews: usable (>= {} px) {}, small {}, none {}
             develop: success {}, failure {}",
            paths.len(),
            crate::raw_preview::USABLE_PREVIEW_SIDE,
            counts.preview_usable,
            counts.preview_small,
            counts.preview_missing,
            counts.develop_ok,
            counts.develop_failed
        );

        assert!(!paths.is_empty(), "no RAW files found in {dir}");
        assert_eq!(
            counts.preview_usable + counts.preview_small + counts.preview_missing,
            paths.len(),
            "every file must land in exactly one preview bucket"
        );
    }

    #[test]
    fn magic_bytes_nonexistent_file() {
        assert_eq!(sniffed_format("/nonexistent/file.jpg"), None);
    }

    #[test]
    fn magic_bytes_from_temp_png() {
        let path = write_magic_temp(
            "test.png",
            &[
                0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0,
            ],
        );

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::Png)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_from_temp_jpeg() {
        let path = write_magic_temp(
            "test.jpg",
            &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        );

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::Jpeg)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_from_temp_gif() {
        let path = write_magic_temp("test.gif", b"GIF89a0000000000");

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::Gif)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_from_temp_bmp() {
        let path = write_magic_temp(
            "test.bmp",
            b"BM\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00",
        );

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::Bmp)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_from_temp_webp() {
        let path = write_magic_temp("test.webp", b"RIFF\x00\x00\x00\x00WEBP\x00\x00\x00\x00");

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::WebP)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_from_temp_ico() {
        let path = write_magic_temp(
            "test.ico",
            &[0x00, 0x00, 0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        );

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::Ico)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_from_temp_tiff_le() {
        let path = write_magic_temp(
            "test.tiff",
            &[0x49, 0x49, 0x2A, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        );

        assert_eq!(
            sniffed_format(path.to_str().expect("path to str")),
            Some(ImageFormat::Tiff)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn magic_bytes_unknown_format() {
        let path = write_magic_temp(
            "test.unknown",
            &[
                0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D,
                0x0E, 0x0F,
            ],
        );

        assert_eq!(sniffed_format(path.to_str().expect("path to str")), None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn file_names_ending_with_space_or_period_are_rejected() {
        assert!(validate_file_name("photo.jpg ").is_err());
        assert!(validate_file_name("photo.jpg.").is_err());
        assert!(
            validate_file_name(".photo.jpg").is_ok(),
            "a leading dot in the name is legal"
        );
    }

    #[test]
    fn reserved_device_names_are_rejected_with_any_extension() {
        for name in ["NUL", "nul.txt", "CON", "com1", "LPT9.png", "COM\u{b9}"] {
            assert!(
                validate_file_name(name).is_err(),
                "{name} is a reserved device name"
            );
        }
        for name in ["COMET.jpg", "com10.png", "console.txt", "NULL.jpg"] {
            assert!(validate_file_name(name).is_ok(), "{name} is not a device");
        }
    }

    #[test]
    fn double_dot_is_rejected_only_as_a_whole_name() {
        assert!(validate_file_name("..").is_err());
        assert!(validate_file_name(".").is_err());
        assert!(
            validate_file_name("photo..jpg").is_ok(),
            "two dots in the middle of the name are legal"
        );
    }

    #[test]
    fn separators_and_forbidden_characters_are_rejected() {
        for name in [
            "",
            "a/b.jpg",
            r"a\b.jpg",
            "a<b.jpg",
            "a:b.jpg",
            "a|b.jpg",
            "a?b.jpg",
            "a*b.jpg",
            "a\"b.jpg",
            "a\u{0}b.jpg",
            "a\nb.jpg",
        ] {
            assert!(
                validate_file_name(name).is_err(),
                "{name:?} must be rejected"
            );
        }
    }

    #[test]
    fn verbatim_prefix_is_stripped_from_canonical_paths() {
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:\Photos\a.jpg")),
            PathBuf::from(r"C:\Photos\a.jpg")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:\")),
            PathBuf::from(r"C:\")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\srv\share\a.jpg")),
            PathBuf::from(r"\\srv\share\a.jpg")
        );
    }

    #[test]
    fn ordinary_paths_pass_through_unchanged() {
        for path in [r"C:\Photos\a.jpg", r"\\srv\share\a.jpg", "relative/a.jpg"] {
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(path)),
                PathBuf::from(path)
            );
        }
    }

    #[test]
    fn half_of_cores_never_drops_below_two() {
        assert!(half_of_cores() >= 2);
    }

    #[test]
    fn the_decode_budget_is_exactly_the_frame_the_app_allows() {
        assert!(fits_decode_budget(1, 1));
        assert!(fits_decode_budget(
            MAX_IMAGE_DIMENSIONS,
            MAX_IMAGE_DIMENSIONS
        ));
        assert!(!fits_decode_budget(
            MAX_IMAGE_DIMENSIONS + 1,
            MAX_IMAGE_DIMENSIONS
        ));
        assert!(!fits_decode_budget(
            MAX_IMAGE_DIMENSIONS,
            MAX_IMAGE_DIMENSIONS + 1
        ));
    }

    #[test]
    fn inversion_complements_every_colour_channel() {
        let mut frame = image::RgbaImage::new(2, 1);
        frame.put_pixel(0, 0, image::Rgba([0, 128, 255, 64]));
        frame.put_pixel(1, 0, image::Rgba([10, 20, 30, 255]));

        let inverted =
            apply_view_transform(DynamicImage::ImageRgba8(frame), 0, false, false, true).to_rgba8();

        assert_eq!(inverted.get_pixel(0, 0).0, [255, 127, 0, 64]);
        assert_eq!(inverted.get_pixel(1, 0).0, [245, 235, 225, 255]);
    }

    #[test]
    fn an_oversized_svg_is_refused_before_it_is_read() {
        let dir = std::env::temp_dir().join("rinva_svg_limit_test");
        let _ = std::fs::create_dir_all(&dir);

        // A literal, so the check does not compare `MAX_SVG_SIZE` with itself.
        let limit = 20 * 1024 * 1024;

        for (name, size, refused) in [
            ("at_limit.svg", limit, false),
            ("over_limit.svg", limit + 1, true),
        ] {
            let path = dir.join(name);
            let file = File::create(&path).expect("create the file");
            file.set_len(size).expect("set the size");
            drop(file);

            let read = read_svg_limited(path.to_str().expect("path"));

            assert_eq!(read.is_err(), refused, "{name}");
            if let Err(error) = read {
                assert_eq!(error.code(), ErrorCode::FileTooLarge, "{name}");
            }
            let _ = std::fs::remove_file(&path);
        }
    }

    /// Indices on both sides of word boundaries.
    #[test]
    fn a_bit_set_remembers_what_was_marked() {
        let marked = [0usize, 63, 64, 130, 199];
        let mut set = BitSet::new(200);
        for index in marked {
            set.set(index);
        }

        for index in 0..200 {
            assert_eq!(set.get(index), marked.contains(&index), "bit {index}");
        }
    }

    #[test]
    fn the_first_unset_bit_is_found_past_a_full_word() {
        let mut set = BitSet::new(200);
        assert_eq!(set.first_unset(), Some(0));

        for index in 0..70 {
            set.set(index);
        }
        assert_eq!(set.first_unset(), Some(70));

        let mut full = BitSet::new(64);
        for index in 0..64 {
            full.set(index);
        }
        assert_eq!(full.first_unset(), None);
    }

    #[test]
    fn svg_parsing_uses_the_system_fonts_and_the_sniffing_resolver() {
        use std::io::Cursor;
        use std::sync::Arc;

        let tree = parse_svg(
            br#"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><text x="0" y="16" font-family="Segoe UI, Arial, sans-serif" font-size="16">A</text></svg>"#,
        )
        .expect("parse the SVG");
        assert!(
            tree.root().has_children(),
            "without system fonts usvg drops the text"
        );

        let mut jpeg = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(8, 8, image::Rgb([200, 40, 30])))
            .write_to(&mut Cursor::new(&mut jpeg), ImageFormat::Jpeg)
            .expect("encode the JPEG");

        // The MIME type lies; the format must be recognized from the bytes.
        let resolved = (svg_settings::resolvers().image_href.resolve_data)(
            "image/png",
            Arc::new(jpeg),
            &resvg::usvg::Options::default(),
            &resvg::usvg::Resolvers::default(),
        );

        assert!(
            matches!(resolved, Some(resvg::usvg::ImageKind::JPEG(_))),
            "the raster must be read as a JPEG"
        );
    }

    #[test]
    fn magic_bytes_recognise_the_avif_brands() {
        for (brand, expected) in [
            (&b"avif"[..], Some(ImageFormat::Avif)),
            (&b"avis"[..], Some(ImageFormat::Avif)),
            (&b"mif1"[..], Some(ImageFormat::Avif)),
            // Same container, but `image` has no decoder.
            (&b"heic"[..], None),
        ] {
            let mut bytes = vec![0x00, 0x00, 0x00, 0x20];
            bytes.extend_from_slice(b"ftyp");
            bytes.extend_from_slice(brand);
            bytes.extend_from_slice(&[0u8; 4]);
            let name = String::from_utf8_lossy(brand).into_owned();
            let path = write_magic_temp(&format!("brand_{name}.bin"), &bytes);

            assert_eq!(
                sniffed_format(path.to_str().expect("path")),
                expected,
                "mark {name}"
            );
            let _ = std::fs::remove_file(&path);
        }
    }

    /// A container header is twelve bytes; these files are shorter.
    #[test]
    fn magic_bytes_of_a_file_too_short_for_a_container_header() {
        for (name, bytes) in [
            ("riff", &b"RIFF"[..]),
            ("box header", &b"\x00\x00\x00\x20"[..]),
        ] {
            let path = write_magic_temp(&format!("short_{name}.bin"), bytes);

            assert_eq!(sniffed_format(path.to_str().expect("path")), None, "{name}");
            let _ = std::fs::remove_file(&path);
        }
    }

    #[test]
    fn magic_bytes_of_a_riff_container_without_webp() {
        let path = write_magic_temp("riff_wave.bin", b"RIFF\x24\0\0\0WAVEfmt ");

        assert_eq!(sniffed_format(path.to_str().expect("path")), None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn max_extension_len_covers_both_lists() {
        let longest = SUPPORTED_EXTENSIONS
            .iter()
            .chain(crate::archive::ARCHIVE_EXTENSIONS)
            .map(|extension| extension.len())
            .max();

        assert_eq!(Some(MAX_EXTENSION_LEN), longest);
    }

    #[test]
    fn modified_time_is_reported_in_unix_seconds() {
        let path = write_magic_temp("modified.bin", b"just now");
        let metadata = std::fs::metadata(&path).expect("file properties");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("the clock is after the epoch")
            .as_secs();

        let modified = modified_unix_secs(&metadata);

        assert!(
            modified.abs_diff(now) < 300,
            "a freshly created file: {modified} vs {now}"
        );
        let _ = std::fs::remove_file(&path);
    }

    /// Yields `None`, not zero; only listings and the cache key substitute zero.
    #[test]
    fn missing_or_pre_epoch_time_has_no_unix_value() {
        let before_epoch = std::time::UNIX_EPOCH - std::time::Duration::from_secs(1);
        let unsupported = std::io::Error::from(std::io::ErrorKind::Unsupported);

        assert_eq!(since_unix_epoch(Ok(before_epoch)), None);
        assert_eq!(since_unix_epoch(Err(unsupported)), None);
    }

    #[test]
    fn signed_unix_seconds_round_down_on_both_sides_of_the_epoch() {
        let at =
            |seconds: u64, millis: u64| std::time::Duration::from_millis(seconds * 1000 + millis);
        let unsupported = std::io::Error::from(std::io::ErrorKind::Unsupported);

        assert_eq!(
            signed_unix_secs(Ok(std::time::UNIX_EPOCH + at(5, 500))),
            Some(5)
        );
        assert_eq!(signed_unix_secs(Ok(std::time::UNIX_EPOCH)), Some(0));
        assert_eq!(
            signed_unix_secs(Ok(std::time::UNIX_EPOCH - at(1, 0))),
            Some(-1)
        );
        assert_eq!(
            signed_unix_secs(Ok(std::time::UNIX_EPOCH - at(1, 500))),
            Some(-2)
        );
        assert_eq!(signed_unix_secs(Err(unsupported)), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn path_compare_key_ignores_case_and_separators() {
        assert_eq!(
            path_compare_key(Path::new(r"C:\Photos\A.JPG")),
            path_compare_key(Path::new("c:/photos/a.jpg"))
        );
        assert_ne!(
            path_compare_key(Path::new(r"C:\Photos\a.jpg")),
            path_compare_key(Path::new(r"C:\Photos\b.jpg"))
        );
    }

    #[test]
    fn a_raw_preview_is_decoded_from_its_container() {
        use std::io::Cursor;

        let mut frame = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            320,
            240,
            image::Rgb([200, 40, 30]),
        ))
        .write_to(&mut Cursor::new(&mut frame), ImageFormat::Jpeg)
        .expect("encode the JPEG");

        // A TIFF directory with a `JpegInterchangeFormat` tag pair, as NEF, ARW, PEF and SRW do.
        let data = 8 + 2 + 2 * 12 + 4;
        let mut bytes = b"II*\0".to_vec();
        bytes.extend_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        for (tag, value) in [(0x0201u16, data), (0x0202, frame.len() as u32)] {
            bytes.extend_from_slice(&tag.to_le_bytes());
            bytes.extend_from_slice(&4u16.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&frame);
        let path = write_magic_temp("preview.nef", &bytes);

        let decoded = raw_embedded_image(path.to_str().expect("path")).expect("preview is found");

        assert_eq!((decoded.width(), decoded.height()), (320, 240));
        let _ = std::fs::remove_file(&path);
    }
}

#[cfg(test)]
mod orientation_tests {
    use super::{Orientation, apply_view_transform};
    use image::{DynamicImage, GenericImageView, RgbaImage};

    fn apply(orientation: Orientation, image: &DynamicImage) -> DynamicImage {
        let mut out = image.clone();
        out.apply_orientation(
            image::metadata::Orientation::from_exif(orientation.to_exif())
                .expect("the orientation tag must be in 1..=8"),
        );
        out
    }

    /// Asymmetric, so different orientations produce different pixels.
    fn probe() -> DynamicImage {
        let mut image = RgbaImage::new(3, 2);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            *pixel = image::Rgba([(x * 40) as u8, (y * 80) as u8, (x + y * 3) as u8, 255]);
        }
        DynamicImage::ImageRgba8(image)
    }

    fn same(left: &DynamicImage, right: &DynamicImage) -> bool {
        left.dimensions() == right.dimensions() && left.to_rgba8() == right.to_rgba8()
    }

    /// Composing orientations (a lossless JPEG rotation writes one tag) equals transforming pixels.
    #[test]
    fn composition_matches_pixel_transform() {
        let raw = probe();

        for tag in 1u8..=8 {
            let base = Orientation::from_exif(tag);
            let displayed = apply(base, &raw);

            for rotation in [0, 90, 180, 270] {
                for flip_horizontal in [false, true] {
                    for flip_vertical in [false, true] {
                        let expected = apply_view_transform(
                            displayed.clone(),
                            rotation,
                            flip_horizontal,
                            flip_vertical,
                            false,
                        );

                        let combined =
                            Orientation::from_view(rotation, flip_horizontal, flip_vertical)
                                .after(base);
                        let actual = apply(combined, &raw);

                        assert!(
                            same(&expected, &actual),
                            "tag {tag}, rotation {rotation}, flips {flip_horizontal}/{flip_vertical}: \
                             composition gave tag {}",
                            combined.to_exif()
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn exif_tag_round_trips() {
        for tag in 1u8..=8 {
            assert_eq!(Orientation::from_exif(tag).to_exif(), tag);
        }
        for tag in [0u8, 9, 255] {
            assert_eq!(Orientation::from_exif(tag), Orientation::IDENTITY);
        }
    }

    #[test]
    fn quarter_turns_swap_axes() {
        for tag in 1u8..=8 {
            let orientation = Orientation::from_exif(tag);
            let turned = apply(orientation, &probe());
            let swapped = turned.width() == 2 && turned.height() == 3;
            assert_eq!(orientation.swaps_axes(), swapped, "tag {tag}");
        }
    }
}
