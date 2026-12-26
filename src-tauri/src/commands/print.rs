use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::{FileEdit, FileRevision, OwnEdits};
use std::path::Path;

mod pdf;
mod sheet;

pub use sheet::{SHEET_DPI, render_sheets, sheets_pdf};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterInfo {
    pub name: String,
    pub is_default: bool,
    pub is_online: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptionKind {
    #[default]
    None,
    FileName,
    DateTaken,
}

/// The sheet arrives in millimeters next to the settings. `paperSize` in the JSON is ignored.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintSettings {
    pub printer_name: String,
    pub grayscale: bool,
    #[serde(flatten)]
    pub layout: PrintLayout,
}

/// Settings that determine sheet layout. The printer and grayscale are excluded: the preview
/// receives only this set and is not recomputed when they change.
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintLayout {
    pub copies: u32,
    pub orientation: String,
    pub scale_mode: String,
    pub custom_scale: f64,
    pub center_on_page: bool,
    pub margins: PrintMargins,
    /// Grid for portrait; landscape swaps rows and columns so the grid's long side follows the
    /// sheet's long side.
    #[serde(default = "one")]
    pub rows: u32,
    #[serde(default = "one")]
    pub columns: u32,
    /// Gap between cells, in millimeters.
    #[serde(default)]
    pub gap: f64,
    /// Rotate a quarter turn when the image orientation differs from the cell's.
    #[serde(default)]
    pub auto_rotate: bool,
    #[serde(default)]
    pub caption: CaptionKind,
}

fn one() -> u32 {
    1
}

/// A job image. Rotation, flips and invert are the viewer's transform, so the paper matches
/// the preview. Images picked in the gallery carry no transform.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintItem {
    pub path: String,
    #[serde(default)]
    pub rotation: i32,
    #[serde(default)]
    pub flip_horizontal: bool,
    #[serde(default)]
    pub flip_vertical: bool,
    #[serde(default)]
    pub invert: bool,
    /// Page or animation frame the viewer shows.
    #[serde(default)]
    pub frame: u32,
    /// Version the viewer shows, `None` for an image picked in the gallery.
    #[serde(default)]
    pub revision: Option<FileRevision>,
}

impl PrintItem {
    /// Fails with `FileOutdated` if the file is not the one the viewer shows, own edits aside. An
    /// archive page unpacked again is a new file with the same contents, so it is not checked.
    fn ensure_shown(&self) -> CommandResult<()> {
        let Some(revision) = self.revision else {
            return Ok(());
        };
        if crate::archive::is_archive_entry(&self.path) {
            return Ok(());
        }
        let _edit = FileEdit::begin(&self.path);
        revision.ensure_current(Path::new(&self.path), OwnEdits::Accept)
    }
}

/// Limits for frontend values, which arrive as arbitrary JSON: `copies` sets the loop count,
/// `custom_scale` of `NaN` gives zero size and `1e12` saturates `i32` inside GDI.
const MAX_COPIES: u32 = 99;
const MIN_CUSTOM_SCALE: f64 = 10.0;
const MAX_CUSTOM_SCALE: f64 = 400.0;
const DEFAULT_CUSTOM_SCALE: f64 = 100.0;
const MAX_GRID: u32 = 10;
const MAX_GAP_MM: f64 = 50.0;

/// Caption font size and band height in millimeters; 3.2 mm is about 9 pt, legible on a 4×5
/// contact sheet.
const CAPTION_FONT_MM: f64 = 3.2;
const CAPTION_BAND_MM: f64 = 6.0;

impl PrintLayout {
    fn copies(&self) -> u32 {
        self.copies.clamp(1, MAX_COPIES)
    }

    /// Scale as a fraction. `clamp` does not catch `NaN` and infinities, so they become 1:1.
    fn custom_scale_factor(&self) -> f64 {
        let percent = if self.custom_scale.is_finite() {
            self.custom_scale.clamp(MIN_CUSTOM_SCALE, MAX_CUSTOM_SCALE)
        } else {
            DEFAULT_CUSTOM_SCALE
        };
        percent / 100.0
    }

    /// Rows and columns on the sheet, orientation applied.
    pub(crate) fn grid(&self) -> (u32, u32) {
        let rows = self.rows.clamp(1, MAX_GRID);
        let columns = self.columns.clamp(1, MAX_GRID);
        if self.orientation == "landscape" {
            (columns, rows)
        } else {
            (rows, columns)
        }
    }

    fn gap_mm(&self) -> f64 {
        if self.gap.is_finite() {
            self.gap.clamp(0.0, MAX_GAP_MM)
        } else {
            0.0
        }
    }
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintMargins {
    pub top: f64,
    pub bottom: f64,
    pub left: f64,
    pub right: f64,
}

/// Decodes through [`crate::pixel_source::read_frame`] so EXIF orientation applies to frame
/// zero, so a phone photo does not print sideways.
fn decode_for_print(item: &PrintItem) -> CommandResult<image::DynamicImage> {
    Ok(crate::utils::apply_view_transform(
        crate::pixel_source::read_frame(&item.path, item.frame)?.image,
        item.rotation,
        item.flip_horizontal,
        item.flip_vertical,
        item.invert,
    ))
}

/// An image prepared for a cell. Cells are equal in size, so consecutive copies reuse it.
struct PreparedItem {
    index: usize,
    dimensions: (u32, u32),
    bitmap: PrintBitmap,
    caption: Option<String>,
}

fn prepare_item(
    index: usize,
    item: &PrintItem,
    frame: Rect,
    settings: &PrintSettings,
    single: bool,
    density: Density,
) -> CommandResult<PreparedItem> {
    use image::GenericImageView;

    // An archive page is unpacked just before its reads, the caption's EXIF included.
    let _page = crate::archive::hold_blocking(&item.path)?;
    let image = decode_for_print(item)?;
    let dimensions = image.dimensions();
    let caption = caption_text(&item.path, settings.layout.caption);
    item.ensure_shown()?;
    let placement = place_in_cell(frame, dimensions, &settings.layout, single, density)?;
    Ok(PreparedItem {
        index,
        dimensions,
        bitmap: prepare_bitmap(image, &placement, settings.grayscale)?,
        caption,
    })
}

/// Per-cell preparation shared by the GDI and raster-sheet renderers. It keeps the last
/// prepared image because copies of one image run consecutively.
struct CellPreparer<'a> {
    items: &'a [PrintItem],
    settings: &'a PrintSettings,
    single: bool,
    density: Density,
    prepared: Option<PreparedItem>,
}

impl<'a> CellPreparer<'a> {
    /// Refuses a job with an outdated image, so call it before the first sheet.
    fn new(
        items: &'a [PrintItem],
        settings: &'a PrintSettings,
        grid: &PageGrid,
        density: Density,
    ) -> CommandResult<Self> {
        items.iter().try_for_each(PrintItem::ensure_shown)?;
        Ok(Self {
            items,
            settings,
            single: grid.cells.len() == 1,
            density,
            prepared: None,
        })
    }

    /// Image `index` and its placement in `frame`; `None` if the job has no such index.
    fn cell(
        &mut self,
        frame: Rect,
        index: usize,
    ) -> CommandResult<Option<(&PreparedItem, SheetLayout)>> {
        let Some(item) = self.items.get(index) else {
            return Ok(None);
        };
        if self
            .prepared
            .as_ref()
            .is_none_or(|ready| ready.index != index)
        {
            self.prepared = Some(prepare_item(
                index,
                item,
                frame,
                self.settings,
                self.single,
                self.density,
            )?);
        }
        let Some(ready) = self.prepared.as_ref() else {
            return Ok(None);
        };
        let layout = place_in_cell(
            frame,
            ready.dimensions,
            &self.settings.layout,
            self.single,
            self.density,
        )?
        .layout;
        Ok(Some((ready, layout)))
    }
}

/// One cell's raster for `StretchDIBits`: top-down BGRA, opaque.
pub struct PrintBitmap {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

/// Rotates, flattens transparency onto white, crops and resamples to [`resample_size`]; GDI
/// would spool the full 50 MP image and shrink it by dropping rows, which causes moire.
pub fn prepare_bitmap(
    image: image::DynamicImage,
    placement: &Placement,
    grayscale: bool,
) -> CommandResult<PrintBitmap> {
    use fast_image_resize as fir;

    let image = if placement.rotated {
        image.rotate90()
    } else {
        image
    };
    let mut rgba = image.into_rgba8();
    for pixel in rgba.pixels_mut() {
        let [red, green, blue] = crate::utils::composite_over(pixel.0, [255, 255, 255]);
        pixel.0 = [red, green, blue, 255];
    }
    // Gray only after flattening: a gray conversion drops alpha and transparent pixels show their color.
    if grayscale {
        gray_in_bands(&mut rgba);
    }

    let layout = placement.layout;
    let (width, height) = resample_size(&layout);
    let source = fir::images::TypedImageRef::<fir::pixels::U8x4>::from_buffer(
        rgba.width(),
        rgba.height(),
        rgba.as_raw(),
    )?;
    let mut bgra = vec![0; width as usize * height as usize * 4];
    let mut target =
        fir::images::TypedImage::<fir::pixels::U8x4>::from_buffer(width, height, &mut bgra)?;
    fir::Resizer::new().resize_typed(
        &source,
        &mut target,
        &fir::ResizeOptions::new()
            .crop(layout.src_x, layout.src_y, layout.src_w, layout.src_h)
            .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Lanczos3)),
    )?;

    for pixel in bgra.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    Ok(PrintBitmap {
        width,
        height,
        bgra,
    })
}

/// Grays an opaque raster in place through `image`'s `Luma8` conversion, a band of rows at a time.
fn gray_in_bands(rgba: &mut image::RgbaImage) {
    const BAND_ROWS: usize = 256;
    let width = rgba.width();
    let color_space = rgba.color_space();
    let row_bytes = width as usize * 4;
    if row_bytes == 0 {
        return;
    }
    for band in rgba.chunks_mut(row_bytes * BAND_ROWS) {
        let rows = (band.len() / row_bytes) as u32;
        let Some(mut color) = image::RgbaImage::from_raw(width, rows, band.to_vec()) else {
            continue;
        };
        let _ = color.set_color_space(color_space);
        let gray = image::DynamicImage::ImageRgba8(color).into_luma8();
        for (pixel, &value) in band.as_chunks_mut::<4>().0.iter_mut().zip(gray.as_raw()) {
            *pixel = [value, value, value, 255];
        }
    }
}

/// File name or EXIF capture date. A missing date gives no caption; the file's modification
/// date would misdate copies.
pub fn caption_text(path: &str, kind: CaptionKind) -> Option<String> {
    match kind {
        CaptionKind::None => None,
        CaptionKind::FileName => std::path::Path::new(path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned()),
        CaptionKind::DateTaken => crate::commands::exif::read_date_taken_text(path)
            .and_then(|date| format_exif_date(&date)),
    }
}

/// `2024:05:17 14:03:22` → `2024-05-17 14:03`, independent of the UI language. `None` for a
/// string that is not a date.
pub fn format_exif_date(raw: &str) -> Option<String> {
    let taken = crate::date_taken::parse_exif(raw)?;
    Some(format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        taken.year(),
        u8::from(taken.month()),
        taken.day(),
        taken.hour(),
        taken.minute()
    ))
}

#[cfg(target_os = "windows")]
mod win {
    use super::*;
    use windows::Win32::Foundation::{COLORREF, RECT};
    use windows::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CLIP_DEFAULT_PRECIS, CreateDCW, CreateFontW,
        CreateICW, DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_END_ELLIPSIS,
        DT_NOPREFIX, DT_SINGLELINE, DT_TOP, DeleteDC, DeleteObject, DrawTextW, FF_SWISS, FW_NORMAL,
        GetDeviceCaps, HDC, HGDIOBJ, HORZRES, LOGPIXELSX, LOGPIXELSY, OUT_DEFAULT_PRECIS,
        PHYSICALHEIGHT, PHYSICALOFFSETX, PHYSICALOFFSETY, PHYSICALWIDTH, PROOF_QUALITY, SRCCOPY,
        SelectObject, SetBkMode, SetTextColor, StretchDIBits, TRANSPARENT, VERTRES,
    };
    use windows::Win32::Graphics::Gdi::{
        DEVMODEW, DM_IN_BUFFER, DM_ORIENTATION, DM_OUT_BUFFER, DM_PAPERLENGTH, DM_PAPERSIZE,
        DM_PAPERWIDTH, DMORIENT_LANDSCAPE, DMORIENT_PORTRAIT, DMPAPER_A3, DMPAPER_A4, DMPAPER_A5,
        DMPAPER_LEGAL, DMPAPER_LETTER, DMPAPER_USER,
    };
    use windows::Win32::Graphics::Printing::{
        ClosePrinter, DocumentPropertiesW, EnumPrintersW, GetDefaultPrinterW, OpenPrinterW,
        PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL, PRINTER_HANDLE, PRINTER_INFO_2W,
    };
    use windows::Win32::Storage::Xps::{AbortDoc, DOCINFOW, EndDoc, EndPage, StartDocW, StartPage};
    use windows::core::{PCWSTR, w};

    use crate::utils::{string_from_wide as from_wide, wide_null as to_wide};

    /// Buffer for a variable-length Win32 structure whose size the API reports. Backed by a
    /// `Vec<T>`, not `Vec<u8>`: `PRINTER_INFO_2W` and `DEVMODEW` need 8-byte alignment.
    struct RawBuffer<T> {
        items: Vec<T>,
        bytes: usize,
    }

    impl<T: Copy + Default> RawBuffer<T> {
        fn with_bytes(bytes: usize) -> Self {
            let items = vec![T::default(); bytes.div_ceil(size_of::<T>()).max(1)];
            Self { items, bytes }
        }

        fn as_ptr(&self) -> *const T {
            self.items.as_ptr()
        }

        fn as_mut_ptr(&mut self) -> *mut T {
            self.items.as_mut_ptr()
        }

        fn as_bytes_mut(&mut self) -> &mut [u8] {
            // SAFETY: `items.len() * size_of::<T>()` bytes are allocated and `bytes` is never
            // larger, since `div_ceil` rounds up. `u8` has alignment 1, so the slice is valid,
            // and `&mut self` rules out other access to the memory.
            unsafe {
                std::slice::from_raw_parts_mut(self.items.as_mut_ptr().cast::<u8>(), self.bytes)
            }
        }
    }

    struct PrinterGuard(PRINTER_HANDLE);

    impl Drop for PrinterGuard {
        fn drop(&mut self) {
            // SAFETY: the handle comes from `OpenPrinterW` and is moved in by value; nothing else
            // closes it, so it is closed exactly once.
            unsafe {
                let _ = ClosePrinter(self.0);
            }
        }
    }

    /// Standard sheets the dialog offers, portrait, in millimeters.
    const STANDARD_PAPERS: [(u32, f64, f64); 5] = [
        (DMPAPER_A3, 297.0, 420.0),
        (DMPAPER_A4, 210.0, 297.0),
        (DMPAPER_A5, 148.0, 210.0),
        (DMPAPER_LETTER, 215.9, 279.4),
        (DMPAPER_LEGAL, 215.9, 355.6),
    ];

    /// The dialog rounds Letter and Legal to whole millimeters.
    const PAPER_MATCH_MM: f64 = 1.0;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum PaperRequest {
        /// A `DMPAPER_*` code.
        Standard(i16),
        /// Portrait width and length in tenths of a millimeter, the DEVMODE unit.
        Custom { width: i16, length: i16 },
    }

    /// Driver request for a sheet of `paper_mm` in either orientation, `None` for a size no
    /// DEVMODE can hold, which leaves the printer's paper as is.
    fn paper_request((width_mm, height_mm): (f64, f64)) -> Option<PaperRequest> {
        let tenths = |mm: f64| {
            let value = (mm * 10.0).round();
            (value >= 1.0 && value <= f64::from(i16::MAX)).then_some(value as i16)
        };
        // `min` and `max` skip `NaN`, so each side is checked before they pair the sides.
        tenths(width_mm).zip(tenths(height_mm))?;
        let (short, long) = (width_mm.min(height_mm), width_mm.max(height_mm));
        let (width, length) = (tenths(short)?, tenths(long)?);
        let standard = STANDARD_PAPERS.iter().find(|&&(_, paper_w, paper_h)| {
            (short - paper_w).abs() <= PAPER_MATCH_MM && (long - paper_h).abs() <= PAPER_MATCH_MM
        });
        Some(match standard {
            Some(&(code, ..)) => PaperRequest::Standard(code as i16),
            None => PaperRequest::Custom { width, length },
        })
    }

    /// The printer's DEVMODE with the dialog's orientation and paper. Without it `CreateDCW`
    /// prints on the default sheet and drops the user's choice.
    fn devmode_for_sheet(
        printer_name: &str,
        orientation: &str,
        paper_mm: (f64, f64),
    ) -> Option<RawBuffer<DEVMODEW>> {
        let printer = to_wide(printer_name);
        let name_ptr = PCWSTR(printer.as_ptr());

        // SAFETY: `printer` is NUL-terminated and outlives the function, so `name_ptr` is valid
        // for every call. `PrinterGuard` closes the printer handle on every exit path. The
        // DEVMODE buffer has exactly the size `DocumentPropertiesW` reported and the alignment of
        // `DEVMODEW` (see [`RawBuffer`]), so driver writes and `*devmode` field access stay
        // inside it. A printer DEVMODE holds the printer variant of the `Anonymous1` union, the
        // one whose paper fields are written.
        unsafe {
            let mut handle = PRINTER_HANDLE::default();
            OpenPrinterW(name_ptr, &mut handle, None).ok()?;
            let _guard = PrinterGuard(handle);

            let size = DocumentPropertiesW(None, handle, name_ptr, None, None, 0);
            if size <= 0 {
                return None;
            }

            let mut buffer = RawBuffer::<DEVMODEW>::with_bytes(size as usize);
            let devmode = buffer.as_mut_ptr();

            if DocumentPropertiesW(None, handle, name_ptr, Some(devmode), None, DM_OUT_BUFFER.0) < 0
            {
                return None;
            }

            (*devmode).Anonymous1.Anonymous1.dmOrientation = if orientation == "landscape" {
                DMORIENT_LANDSCAPE as i16
            } else {
                DMORIENT_PORTRAIT as i16
            };
            (*devmode).dmFields |= DM_ORIENTATION;

            let printer_fields = &mut (*devmode).Anonymous1.Anonymous1;
            match paper_request(paper_mm) {
                Some(PaperRequest::Standard(code)) => {
                    printer_fields.dmPaperSize = code;
                    (*devmode).dmFields |= DM_PAPERSIZE;
                    // Width and length override the code, so a custom size the driver kept is cleared.
                    (*devmode).dmFields &= !(DM_PAPERWIDTH | DM_PAPERLENGTH);
                }
                Some(PaperRequest::Custom { width, length }) => {
                    printer_fields.dmPaperSize = DMPAPER_USER as i16;
                    printer_fields.dmPaperWidth = width;
                    printer_fields.dmPaperLength = length;
                    (*devmode).dmFields |= DM_PAPERSIZE | DM_PAPERWIDTH | DM_PAPERLENGTH;
                }
                None => {}
            }

            // A second pass through the driver reconciles the paper with orientation-dependent
            // fields. The page metrics come from the resulting context, as the driver accepted it.
            if DocumentPropertiesW(
                None,
                handle,
                name_ptr,
                Some(devmode),
                Some(devmode),
                (DM_IN_BUFFER | DM_OUT_BUFFER).0,
            ) < 0
            {
                return None;
            }

            Some(buffer)
        }
    }

    struct HdcGuard(HDC);

    impl Drop for HdcGuard {
        fn drop(&mut self) {
            // SAFETY: the context comes from `CreateDCW` and is moved in by value; it has no other
            // owner, so this is the only deletion.
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }

    fn get_default_printer_name() -> Option<String> {
        let mut size: u32 = 0;
        // SAFETY: a call without a buffer is the documented way to query the size: the API writes
        // it to `size` and returns an error without copying anything.
        unsafe {
            let _ = GetDefaultPrinterW(None, &mut size);
        }
        if size == 0 {
            return None;
        }
        let mut buf = vec![0u16; size as usize];
        // SAFETY: the buffer holds exactly the `size` characters the API asked for, and `size`
        // is passed with it, so the API cannot write more.
        let ok =
            unsafe { GetDefaultPrinterW(Some(windows::core::PWSTR(buf.as_mut_ptr())), &mut size) };
        if ok.as_bool() {
            Some(from_wide(&buf))
        } else {
            None
        }
    }

    pub fn enumerate_printers() -> CommandResult<Vec<PrinterInfo>> {
        let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
        let mut needed: u32 = 0;
        let mut returned: u32 = 0;

        // SAFETY: a call without a buffer is the documented way to query the size: the API writes
        // it to `needed` and returns an error without copying anything.
        unsafe {
            let _ = EnumPrintersW(flags, PCWSTR::null(), 2, None, &mut needed, &mut returned);
        }

        if needed == 0 {
            return Ok(vec![]);
        }

        let mut buf = RawBuffer::<PRINTER_INFO_2W>::with_bytes(needed as usize);
        // SAFETY: the slice covers exactly `needed` bytes, the size the API asked for, and is
        // passed with its length.
        unsafe {
            EnumPrintersW(
                flags,
                PCWSTR::null(),
                2,
                Some(buf.as_bytes_mut()),
                &mut needed,
                &mut returned,
            )
            .context("EnumPrintersW failed")?;
        }

        let default_name = get_default_printer_name();
        // SAFETY: `EnumPrintersW` at level 2 fills the buffer start with `returned`
        // `PRINTER_INFO_2W` structs and appends their strings after them. The buffer is aligned
        // for `PRINTER_INFO_2W` (see [`RawBuffer`]), outlives the slice, and `returned` comes
        // from the same call.
        let infos = unsafe { std::slice::from_raw_parts(buf.as_ptr(), returned as usize) };

        let mut printers = Vec::with_capacity(returned as usize);
        for info in infos {
            // SAFETY: `pPrinterName` points into the same live buffer and is NUL-terminated, as
            // the API wrote it.
            let name = unsafe { info.pPrinterName.to_string().unwrap_or_default() };
            if name.is_empty() {
                continue;
            }
            let is_default = default_name.as_deref() == Some(&name);
            let is_online = info.Status == 0;
            printers.push(PrinterInfo {
                name,
                is_default,
                is_online,
            });
        }

        Ok(printers)
    }

    /// Caption font selected into the device context; on drop the previous font is restored and
    /// the created one deleted.
    struct FontGuard {
        dc: HDC,
        font: HGDIOBJ,
        previous: HGDIOBJ,
    }

    impl FontGuard {
        fn select(dc: HDC, height_px: i32) -> Self {
            // SAFETY: the device context lives as long as the caller's `HdcGuard`; the face name
            // is a `w!` literal with static lifetime.
            unsafe {
                let font = HGDIOBJ(
                    CreateFontW(
                        -height_px,
                        0,
                        0,
                        0,
                        FW_NORMAL.0 as i32,
                        0,
                        0,
                        0,
                        DEFAULT_CHARSET,
                        OUT_DEFAULT_PRECIS,
                        CLIP_DEFAULT_PRECIS,
                        PROOF_QUALITY,
                        (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
                        w!("Segoe UI"),
                    )
                    .0,
                );
                let previous = SelectObject(dc, font);
                SetBkMode(dc, TRANSPARENT);
                SetTextColor(dc, COLORREF(0));
                Self { dc, font, previous }
            }
        }
    }

    impl Drop for FontGuard {
        fn drop(&mut self) {
            // SAFETY: the previous object is restored into the same live context, after which the
            // created font is selected nowhere and is deleted once.
            unsafe {
                SelectObject(self.dc, self.previous);
                let _ = DeleteObject(self.font);
            }
        }
    }

    fn draw_caption(dc: HDC, rect: Rect, text: &str) {
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        if wide.is_empty() {
            return;
        }
        let mut bounds = RECT {
            left: rect.x as i32,
            top: rect.y as i32,
            right: (rect.x + rect.width) as i32,
            bottom: (rect.y + rect.height) as i32,
        };
        // SAFETY: the context is live, the text is a local buffer passed with its length, and
        // the rectangle is a local struct. `DT_MODIFYSTRING` is not set, so the API only reads
        // the buffer.
        unsafe {
            DrawTextW(
                dc,
                &mut wide,
                &mut bounds,
                DT_CENTER | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
            );
        }
    }

    /// Without `AbortDoc` the spooler keeps a job abandoned mid-document.
    fn abort_doc(dc: HDC) {
        // SAFETY: called only between `StartDocW` and `EndDoc` on a live context.
        unsafe {
            AbortDoc(dc);
        }
    }

    fn print_failed(dc: HDC, what: &str) -> CommandError {
        abort_doc(dc);
        CommandError::new(ErrorCode::PrintFailed, format!("{what} failed"))
    }

    /// Paper of a GDI context and the area the printer reaches on it, in device pixels. GDI
    /// coordinates start at the corner of that area, not of the paper.
    #[derive(Debug, Clone, Copy)]
    struct DeviceSheet {
        paper_width: f64,
        paper_height: f64,
        offset_x: f64,
        offset_y: f64,
        printable_width: f64,
        printable_height: f64,
        dpi_x: f64,
        dpi_y: f64,
    }

    /// The preview's grid, with margins measured from the paper edge, moved into GDI
    /// coordinates. A margin narrower than the printer's unprintable edge grows to it.
    fn device_grid(sheet: DeviceSheet, layout: &PrintLayout) -> CommandResult<(PageGrid, Density)> {
        let mm_x = |px: f64| px.max(0.0) / sheet.dpi_x * 25.4;
        let mm_y = |px: f64| px.max(0.0) / sheet.dpi_y * 25.4;
        let right = sheet.paper_width - sheet.offset_x - sheet.printable_width;
        let bottom = sheet.paper_height - sheet.offset_y - sheet.printable_height;
        let requested = &layout.margins;
        let on_paper = PrintLayout {
            margins: PrintMargins {
                left: requested.left.max(mm_x(sheet.offset_x)),
                right: requested.right.max(mm_x(right)),
                top: requested.top.max(mm_y(sheet.offset_y)),
                bottom: requested.bottom.max(mm_y(bottom)),
            },
            ..layout.clone()
        };
        let paper = PageMetrics {
            width_px: sheet.paper_width,
            height_px: sheet.paper_height,
            dpi_x: sheet.dpi_x,
            dpi_y: sheet.dpi_y,
        };
        let mut grid = page_grid(paper, &on_paper)?;
        for cell in &mut grid.cells {
            cell.x -= sheet.offset_x;
            cell.y -= sheet.offset_y;
        }
        Ok((grid, Density::of_device(paper)))
    }

    enum ContextKind {
        Printing,
        /// Answers `GetDeviceCaps` only.
        Information,
    }

    fn printer_context(
        kind: ContextKind,
        printer_name: &str,
        orientation: &str,
        paper_mm: (f64, f64),
    ) -> CommandResult<HdcGuard> {
        let winspool = to_wide("WINSPOOL");
        let printer = to_wide(printer_name);
        let devmode = devmode_for_sheet(printer_name, orientation, paper_mm);
        let driver = PCWSTR(winspool.as_ptr());
        let device = PCWSTR(printer.as_ptr());
        let settings = devmode.as_ref().map(|buffer| buffer.as_ptr());

        // SAFETY: `winspool` and `printer` are NUL-terminated, `devmode` is the aligned buffer
        // from [`devmode_for_sheet`], and all three outlive the call, which keeps no pointer.
        let dc = unsafe {
            match kind {
                ContextKind::Printing => CreateDCW(driver, device, PCWSTR::null(), settings),
                ContextKind::Information => CreateICW(driver, device, PCWSTR::null(), settings),
            }
        };
        if dc.is_invalid() {
            return Err(CommandError::new(
                ErrorCode::PrintFailed,
                format!("No device context for printer '{printer_name}'"),
            ));
        }
        Ok(HdcGuard(dc))
    }

    pub fn printer_dpi(
        printer_name: &str,
        orientation: &str,
        paper_mm: (f64, f64),
    ) -> CommandResult<PrinterDpi> {
        let context = printer_context(
            ContextKind::Information,
            printer_name,
            orientation,
            paper_mm,
        )?;
        // SAFETY: the context is live while `context` is.
        let dots = |index| unsafe { f64::from(GetDeviceCaps(Some(context.0), index)) };
        let dpi = PrinterDpi {
            x: dots(LOGPIXELSX),
            y: dots(LOGPIXELSY),
        };
        if dpi.x <= 0.0 || dpi.y <= 0.0 {
            return Err(CommandError::new(
                ErrorCode::PrintFailed,
                format!("Printer '{printer_name}' reports no resolution"),
            ));
        }
        Ok(dpi)
    }

    /// `paper_mm` is in the printed orientation, as for the preview.
    pub fn print_images(
        items: &[PrintItem],
        settings: &PrintSettings,
        paper_mm: (f64, f64),
    ) -> CommandResult<Option<PaperSize>> {
        let context = printer_context(
            ContextKind::Printing,
            &settings.printer_name,
            &settings.layout.orientation,
            paper_mm,
        )?;
        let dc = context.0;

        // SAFETY: the context is live while `context` is.
        let (sheet, reports_paper) = unsafe {
            let caps = |index| f64::from(GetDeviceCaps(Some(dc), index));
            let (printable_width, printable_height) = (caps(HORZRES), caps(VERTRES));
            let sheet = DeviceSheet {
                // Some virtual devices report no physical size: their printable area is the paper.
                paper_width: caps(PHYSICALWIDTH).max(printable_width),
                paper_height: caps(PHYSICALHEIGHT).max(printable_height),
                offset_x: caps(PHYSICALOFFSETX),
                offset_y: caps(PHYSICALOFFSETY),
                printable_width,
                printable_height,
                dpi_x: caps(LOGPIXELSX),
                dpi_y: caps(LOGPIXELSY),
            };
            (
                sheet,
                caps(PHYSICALWIDTH) > 0.0 && caps(PHYSICALHEIGHT) > 0.0,
            )
        };
        let substituted = (reports_paper && sheet.dpi_x > 0.0 && sheet.dpi_y > 0.0)
            .then(|| {
                let printed = (
                    sheet.paper_width / sheet.dpi_x * 25.4,
                    sheet.paper_height / sheet.dpi_y * 25.4,
                );
                substituted_paper(paper_mm, printed)
            })
            .flatten();
        let (grid, density) = device_grid(sheet, &settings.layout)?;
        let pages = page_slots(items.len(), settings.layout.copies(), grid.cells.len());
        let caption_font = (CAPTION_FONT_MM / 25.4 * sheet.dpi_y).round() as i32;
        let mut cells = CellPreparer::new(items, settings, &grid, density)?;

        let doc_name = to_wide("Rinva Print");
        let doc_info = DOCINFOW {
            cbSize: std::mem::size_of::<DOCINFOW>() as i32,
            lpszDocName: PCWSTR(doc_name.as_ptr()),
            lpszOutput: PCWSTR::null(),
            lpszDatatype: PCWSTR::null(),
            fwType: 0,
        };
        // SAFETY: `doc_name` outlives the call and the context is live.
        if unsafe { StartDocW(dc, &doc_info) } <= 0 {
            return Err(CommandError::new(
                ErrorCode::PrintFailed,
                "StartDocW failed",
            ));
        }

        for slots in pages {
            // SAFETY: the document is started on a live context.
            if unsafe { StartPage(dc) } <= 0 {
                return Err(print_failed(dc, "StartPage"));
            }
            let _caption_font = (settings.layout.caption != CaptionKind::None)
                .then(|| FontGuard::select(dc, caption_font));

            for (&frame, &index) in grid.cells.iter().zip(&slots) {
                let Some((ready, layout)) =
                    cells.cell(frame, index).inspect_err(|_| abort_doc(dc))?
                else {
                    continue;
                };
                let bitmap = &ready.bitmap;
                let dest = device_rect(&layout);

                // A negative `biHeight` declares a top-down DIB, matching the buffer.
                let bmi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: bitmap.width as i32,
                        biHeight: -(bitmap.height as i32),
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        biSizeImage: 0,
                        biXPelsPerMeter: 0,
                        biYPelsPerMeter: 0,
                        biClrUsed: 0,
                        biClrImportant: 0,
                    },
                    bmiColors: [Default::default()],
                };

                // SAFETY: `bmi` describes the pixels as 32 bpp with the buffer's own width and
                // height, so the read stays in bounds; the context is live and the page started.
                let result = unsafe {
                    StretchDIBits(
                        dc,
                        dest.x,
                        dest.y,
                        dest.width,
                        dest.height,
                        0,
                        0,
                        bitmap.width as i32,
                        bitmap.height as i32,
                        Some(bitmap.bgra.as_ptr() as *const _),
                        &bmi,
                        DIB_RGB_COLORS,
                        SRCCOPY,
                    )
                };
                if result <= 0 {
                    return Err(print_failed(dc, "StretchDIBits"));
                }

                if let Some(text) = ready.caption.as_deref() {
                    draw_caption(dc, caption_rect(frame, &layout, grid.caption_height), text);
                }
            }

            // SAFETY: the page is started on a live context.
            if unsafe { EndPage(dc) } <= 0 {
                return Err(print_failed(dc, "EndPage"));
            }
        }

        // SAFETY: the document is started on a live context.
        if unsafe { EndDoc(dc) } <= 0 {
            return Err(CommandError::new(ErrorCode::PrintFailed, "EndDoc failed"));
        }

        Ok(substituted)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn dialog_sheets_map_to_driver_paper_codes() {
            let codes = [
                ((210.0, 297.0), DMPAPER_A4),
                ((297.0, 420.0), DMPAPER_A3),
                ((148.0, 210.0), DMPAPER_A5),
                ((216.0, 279.0), DMPAPER_LETTER),
                ((216.0, 356.0), DMPAPER_LEGAL),
            ];
            for (paper_mm, code) in codes {
                assert_eq!(
                    paper_request(paper_mm),
                    Some(PaperRequest::Standard(code as i16)),
                    "{paper_mm:?}"
                );
            }
        }

        /// Manual check of the GDI bindings, prints nothing.
        #[test]
        #[ignore = "needs an installed printer"]
        fn the_default_printer_reports_its_resolution() {
            let printer = get_default_printer_name().expect("default printer");

            let dpi = printer_dpi(&printer, "portrait", (210.0, 297.0)).expect("resolution");

            assert!(dpi.x >= 72.0 && dpi.y >= 72.0, "{printer}: {dpi:?}");
        }

        #[test]
        fn landscape_sheet_asks_for_the_same_paper() {
            assert_eq!(
                paper_request((297.0, 210.0)),
                Some(PaperRequest::Standard(DMPAPER_A4 as i16))
            );
        }

        #[test]
        fn sheet_without_a_code_is_asked_for_by_size() {
            assert_eq!(
                paper_request((150.0, 100.0)),
                Some(PaperRequest::Custom {
                    width: 1000,
                    length: 1500
                })
            );
        }

        /// A4 at 300 dpi with an unprintable edge of 50 px on the left and top, 30 px on the
        /// right and bottom.
        const SHEET: DeviceSheet = DeviceSheet {
            paper_width: 2480.0,
            paper_height: 3508.0,
            offset_x: 50.0,
            offset_y: 50.0,
            printable_width: 2400.0,
            printable_height: 3428.0,
            dpi_x: 300.0,
            dpi_y: 300.0,
        };

        fn single_cell(margin_mm: f64) -> PrintLayout {
            PrintLayout {
                copies: 1,
                orientation: "portrait".to_string(),
                scale_mode: "fit".to_string(),
                custom_scale: 100.0,
                center_on_page: true,
                margins: PrintMargins {
                    top: margin_mm,
                    bottom: margin_mm,
                    left: margin_mm,
                    right: margin_mm,
                },
                rows: 1,
                columns: 1,
                gap: 0.0,
                auto_rotate: false,
                caption: CaptionKind::None,
            }
        }

        fn close(left: f64, right: f64) -> bool {
            (left - right).abs() < 0.01
        }

        #[test]
        fn margins_are_measured_from_the_paper_edge() {
            let margin = 10.0 / 25.4 * 300.0;

            let (grid, _) = device_grid(SHEET, &single_cell(10.0)).expect("grid");

            let cell = grid.cells[0];
            assert!(close(cell.x, margin - 50.0), "{cell:?}");
            assert!(close(cell.y, margin - 50.0), "{cell:?}");
            assert!(close(cell.width, 2480.0 - 2.0 * margin), "{cell:?}");
            assert!(close(cell.height, 3508.0 - 2.0 * margin), "{cell:?}");
        }

        #[test]
        fn margins_narrower_than_the_unprintable_edge_grow_to_it() {
            let (grid, _) = device_grid(SHEET, &single_cell(0.0)).expect("grid");

            let cell = grid.cells[0];
            assert!(close(cell.x, 0.0), "{cell:?}");
            assert!(close(cell.y, 0.0), "{cell:?}");
            assert!(close(cell.width, 2400.0), "{cell:?}");
            assert!(close(cell.height, 3428.0), "{cell:?}");
        }

        #[test]
        fn impossible_sheet_keeps_the_printer_paper() {
            for paper_mm in [(0.0, 297.0), (f64::NAN, 297.0), (210.0, 5000.0)] {
                assert_eq!(paper_request(paper_mm), None, "{paper_mm:?}");
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod unix {
    use super::*;
    use std::process::Command;

    pub fn enumerate_printers() -> CommandResult<Vec<PrinterInfo>> {
        let default = Command::new("lpstat")
            .arg("-d")
            .output()
            .ok()
            .and_then(|o| {
                let s = String::from_utf8_lossy_owned(o.stdout);
                s.split(':').nth(1).map(|n| n.trim().to_string())
            });

        let output = Command::new("lpstat")
            .arg("-a")
            .output()
            .context("lpstat failed")?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut printers = Vec::new();
        for line in stdout.lines() {
            if let Some(name) = line.split_whitespace().next() {
                let is_default = default.as_deref() == Some(name);
                let accepting = line.contains("accepting");
                printers.push(PrinterInfo {
                    name: name.to_string(),
                    is_default,
                    is_online: accepting,
                });
            }
        }
        Ok(printers)
    }

    /// Sends the job as one PDF on `lp`'s stdin; `lp` cannot lay out grids, captions, copies or
    /// orientation, so the sheets arrive pre-rendered ([`sheets_pdf`]).
    pub fn print_images(
        items: &[PrintItem],
        settings: &PrintSettings,
        paper_mm: (f64, f64),
    ) -> CommandResult<Option<PaperSize>> {
        use std::io::Write;
        use std::process::Stdio;

        let document = sheets_pdf(items, settings, paper_mm)?;
        let mut child = Command::new("lp")
            .arg("-d")
            .arg(&settings.printer_name)
            .arg("-t")
            .arg("Rinva Print")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .context("lp command failed")?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(&document)
                .context("Failed to send the job to lp")?;
        }
        let output = child.wait_with_output().context("lp command failed")?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(CommandError::new(
                ErrorCode::PrintFailed,
                format!("lp failed: {stderr}"),
            ));
        }
        // `lp` does not report the paper it chose.
        Ok(None)
    }
}

#[tauri::command]
pub async fn get_printers() -> CommandResult<Vec<PrinterInfo>> {
    crate::blocking::spawn(|| {
        #[cfg(target_os = "windows")]
        {
            win::enumerate_printers()
        }
        #[cfg(not(target_os = "windows"))]
        {
            unix::enumerate_printers()
        }
    })
    .await?
}

/// Resolution the printer uses for the sheet, which sets "actual size" in the preview.
#[tauri::command]
pub async fn get_printer_dpi(
    printer_name: String,
    orientation: String,
    paper_width: f64,
    paper_height: f64,
) -> CommandResult<PrinterDpi> {
    crate::blocking::spawn(move || {
        #[cfg(target_os = "windows")]
        {
            win::printer_dpi(&printer_name, &orientation, (paper_width, paper_height))
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (printer_name, orientation, paper_width, paper_height);
            Ok(SHEET_PRINTER)
        }
    })
    .await?
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperSize {
    pub width_mm: f64,
    pub height_mm: f64,
}

/// The dialog rounds Letter and Legal to whole millimeters, and a device reports its paper in
/// whole pixels.
const SAME_PAPER_MM: f64 = 2.0;

/// The paper a device prints on when it is not the `requested` one. Both sizes are in
/// millimeters, and orientation is ignored: a turned sheet is the same paper.
pub fn substituted_paper(requested: (f64, f64), printed: (f64, f64)) -> Option<PaperSize> {
    let sides = |(width, height): (f64, f64)| (width.min(height), width.max(height));
    let (requested_short, requested_long) = sides(requested);
    let (printed_short, printed_long) = sides(printed);
    let same = (requested_short - printed_short).abs() <= SAME_PAPER_MM
        && (requested_long - printed_long).abs() <= SAME_PAPER_MM;
    (!same).then_some(PaperSize {
        width_mm: printed.0,
        height_mm: printed.1,
    })
}

/// Sheet size in print-device pixels.
#[derive(Debug, Clone, Copy)]
pub struct PageMetrics {
    pub width_px: f64,
    pub height_px: f64,
    pub dpi_x: f64,
    pub dpi_y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PrinterDpi {
    pub x: f64,
    pub y: f64,
}

/// Resolution of the sheets rendered for `lp`.
pub const SHEET_PRINTER: PrinterDpi = PrinterDpi {
    x: SHEET_DPI,
    y: SHEET_DPI,
};

impl PrinterDpi {
    /// Image pixels per inch at "actual size": one printer dot each, the larger dot on a printer
    /// with unequal axes, so that no pixel is lost.
    fn actual_size(self) -> f64 {
        self.x.min(self.y)
    }
}

/// Layout units per inch along each axis, and image pixels per inch at "actual size".
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Density {
    pub x: f64,
    pub y: f64,
    pub actual_size: f64,
}

impl Density {
    /// Layout units are the dots of the device itself.
    pub fn of_device(page: PageMetrics) -> Self {
        let dpi = PrinterDpi {
            x: page.dpi_x,
            y: page.dpi_y,
        };
        Self {
            x: dpi.x,
            y: dpi.y,
            actual_size: dpi.actual_size(),
        }
    }

    /// Layout units are millimeters of a sheet meant for a printer of `dpi`.
    pub fn of_millimeters(dpi: PrinterDpi) -> Self {
        Self {
            x: 25.4,
            y: 25.4,
            actual_size: dpi.actual_size(),
        }
    }

    /// Vertical layout units per horizontal one. One for a device that reports no density.
    fn vertical_per_horizontal(self) -> f64 {
        let ratio = self.y / self.x;
        if ratio.is_finite() && ratio > 0.0 {
            ratio
        } else {
            1.0
        }
    }

    /// Horizontal layout units per image pixel at "actual size".
    fn actual_scale(self) -> f64 {
        let scale = self.x / self.actual_size;
        if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Source crop and destination rectangle, in device pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SheetLayout {
    pub src_x: f64,
    pub src_y: f64,
    pub src_w: f64,
    pub src_h: f64,
    pub dest_x: f64,
    pub dest_y: f64,
    pub dest_w: f64,
    pub dest_h: f64,
}

/// Source coordinates in [`SheetLayout`] refer to the frame after rotation when `rotated`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placement {
    pub layout: SheetLayout,
    pub rotated: bool,
}

/// Cells of one sheet in row-major order, plus the caption band height.
#[derive(Debug, Clone, PartialEq)]
pub struct PageGrid {
    pub cells: Vec<Rect>,
    pub caption_height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeviceRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// [`SheetLayout`] destination rounded for a device. A strip thinner than a dot keeps one dot,
/// since a zero side prints nothing. The size is not below [`resample_size`].
pub fn device_rect(layout: &SheetLayout) -> DeviceRect {
    let side = |length: f64| (length.round() as i32).max(1);
    DeviceRect {
        x: layout.dest_x.round() as i32,
        y: layout.dest_y.round() as i32,
        width: side(layout.dest_w),
        height: side(layout.dest_h),
    }
}

/// Splits the sheet into cells. The dialog preview uses the same layout, so it matches the
/// print.
pub fn page_grid(page: PageMetrics, settings: &PrintLayout) -> CommandResult<PageGrid> {
    let mm_to_px_x = |mm: f64| (mm / 25.4) * page.dpi_x;
    let mm_to_px_y = |mm: f64| (mm / 25.4) * page.dpi_y;

    let margin_l = mm_to_px_x(settings.margins.left);
    let margin_r = mm_to_px_x(settings.margins.right);
    let margin_t = mm_to_px_y(settings.margins.top);
    let margin_b = mm_to_px_y(settings.margins.bottom);

    let printable_w = page.width_px - margin_l - margin_r;
    let printable_h = page.height_px - margin_t - margin_b;

    if printable_w <= 0.0 || printable_h <= 0.0 {
        return Err(CommandError::new(
            ErrorCode::MarginsTooLarge,
            "Margins exceed page size",
        ));
    }

    let (rows, columns) = settings.grid();
    let gap_x = mm_to_px_x(settings.gap_mm());
    let gap_y = mm_to_px_y(settings.gap_mm());
    let cell_w = (printable_w - gap_x * f64::from(columns - 1)) / f64::from(columns);
    let cell_h = (printable_h - gap_y * f64::from(rows - 1)) / f64::from(rows);
    let caption_height = if settings.caption == CaptionKind::None {
        0.0
    } else {
        mm_to_px_y(CAPTION_BAND_MM)
    };
    let frame_h = cell_h - caption_height;

    if cell_w <= 0.0 || frame_h <= 0.0 {
        return Err(CommandError::new(
            ErrorCode::MarginsTooLarge,
            "Margins and gaps leave no room for the photos",
        ));
    }

    let cells = (0..rows)
        .flat_map(|row| (0..columns).map(move |column| (row, column)))
        .map(|(row, column)| Rect {
            x: margin_l + f64::from(column) * (cell_w + gap_x),
            y: margin_t + f64::from(row) * (cell_h + gap_y),
            width: cell_w,
            height: frame_h,
        })
        .collect();

    Ok(PageGrid {
        cells,
        caption_height,
    })
}

/// "Actual size" and "custom scale" apply only to a single-cell sheet, auto-rotation only to "fit"
/// and "fill". In a grid or an unknown mode the image fits. Proportions are kept on paper, not in
/// device pixels.
pub fn place_in_cell(
    frame: Rect,
    (image_width, image_height): (u32, u32),
    settings: &PrintLayout,
    single: bool,
    density: Density,
) -> CommandResult<Placement> {
    if image_width == 0 || image_height == 0 {
        return Err(CommandError::new(
            ErrorCode::RegionOutOfBounds,
            "Image has no pixels to print",
        ));
    }

    let mode = match settings.scale_mode.as_str() {
        "fill" => "fill",
        "actual" | "custom" if single => settings.scale_mode.as_str(),
        _ => "fit",
    };
    let vertical = density.vertical_per_horizontal();
    let frame_width = frame.width * vertical;
    let rotated = settings.auto_rotate
        && matches!(mode, "fit" | "fill")
        && image_width != image_height
        && frame_width != frame.height
        && (image_width > image_height) != (frame_width > frame.height);
    let (img_w, img_h) = if rotated {
        (f64::from(image_height), f64::from(image_width))
    } else {
        (f64::from(image_width), f64::from(image_height))
    };
    let scaled = |scale: f64| (img_w * scale, img_h * vertical * scale);

    let (src_x, src_y, src_w, src_h, (dest_w, dest_h)) = match mode {
        "fill" => {
            let target_aspect = frame_width / frame.height;
            let img_aspect = img_w / img_h;
            let (sx, sy, sw, sh) = if img_aspect > target_aspect {
                let new_w = img_h * target_aspect;
                ((img_w - new_w) / 2.0, 0.0, new_w, img_h)
            } else {
                let new_h = img_w / target_aspect;
                (0.0, (img_h - new_h) / 2.0, img_w, new_h)
            };
            (sx, sy, sw, sh, (frame.width, frame.height))
        }
        "actual" => (0.0, 0.0, img_w, img_h, scaled(density.actual_scale())),
        "custom" => {
            let scale = density.actual_scale() * settings.custom_scale_factor();
            (0.0, 0.0, img_w, img_h, scaled(scale))
        }
        _ => {
            let scale = (frame.width / img_w).min(frame.height / (img_h * vertical));
            (0.0, 0.0, img_w, img_h, scaled(scale))
        }
    };

    let (dest_x, dest_y) = if settings.center_on_page || !single {
        (
            frame.x + (frame.width - dest_w) / 2.0,
            frame.y + (frame.height - dest_h) / 2.0,
        )
    } else {
        (frame.x, frame.y)
    };

    Ok(Placement {
        layout: SheetLayout {
            src_x,
            src_y,
            src_w,
            src_h,
            dest_x,
            dest_y,
            dest_w,
            dest_h,
        },
        rotated,
    })
}

#[cfg(test)]
pub(crate) fn sheet_layout(
    page: PageMetrics,
    dimensions: (u32, u32),
    settings: &PrintLayout,
) -> CommandResult<SheetLayout> {
    let grid = page_grid(page, settings)?;
    let frame = grid
        .cells
        .first()
        .copied()
        .ok_or_else(|| CommandError::new(ErrorCode::MarginsTooLarge, "Page has no cells"))?;
    let density = Density::of_device(page);
    Ok(place_in_cell(frame, dimensions, settings, grid.cells.len() == 1, density)?.layout)
}

/// Caption band right under the image, as wide as the cell.
pub fn caption_rect(frame: Rect, layout: &SheetLayout, caption_height: f64) -> Rect {
    Rect {
        x: frame.x,
        y: layout.dest_y + layout.dest_h,
        width: frame.width,
        height: caption_height,
    }
}

/// Raster size sent to the printer: per axis, the smaller of the source pixels in the cell and
/// the printer dots under the image.
pub fn resample_size(layout: &SheetLayout) -> (u32, u32) {
    let axis = |source: f64, dest: f64| source.min(dest).round().max(1.0) as u32;
    (
        axis(layout.src_w, layout.dest_w),
        axis(layout.src_h, layout.dest_h),
    )
}

/// Image indices per sheet: each image repeats `copies` times in a row and sheets fill in
/// order, so two copies on a 2×2 grid share a sheet.
pub fn page_slots(items: usize, copies: u32, per_page: usize) -> impl Iterator<Item = Vec<usize>> {
    (0..page_count(items, copies, per_page))
        .map(move |page| page_slots_at(items, copies, per_page, page))
}

pub fn page_count(items: usize, copies: u32, per_page: usize) -> usize {
    items
        .saturating_mul(copies.max(1) as usize)
        .div_ceil(per_page.max(1))
}

/// One sheet of [`page_slots`], without laying out the others.
pub fn page_slots_at(items: usize, copies: u32, per_page: usize, page: usize) -> Vec<usize> {
    let copies = copies.max(1) as usize;
    let per_page = per_page.max(1);
    let total = items.saturating_mul(copies);
    let start = page.saturating_mul(per_page).min(total);
    let end = start.saturating_add(per_page).min(total);
    (start..end).map(|slot| slot / copies).collect()
}

/// Preview cell in sheet millimeters.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCell {
    pub item: usize,
    pub image: Rect,
    pub rotated: bool,
    /// The image is cropped to the cell; show it with `object-fit: cover`.
    pub cover: bool,
    pub caption: Option<PreviewCaption>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCaption {
    pub rect: Rect,
    pub text: String,
}

/// Size of the frame [`decode_for_print`] decodes, read without decoding it.
fn item_dimensions(item: &PrintItem) -> Option<(u32, u32)> {
    let (width, height) = crate::commands::image::decoded_dimensions(&item.path, item.frame)?;
    if item.rotation.rem_euclid(180) == 90 {
        Some((height, width))
    } else {
        Some((width, height))
    }
}

/// One preview sheet. `page` is the requested sheet, clamped to the last one.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPage {
    pub page: usize,
    pub page_count: usize,
    pub cells: Vec<PreviewCell>,
}

/// Preview sheet before reading images: grid and slot indices follow from the settings alone,
/// so images of other sheets are never read.
struct PreviewPlan {
    grid: PageGrid,
    page: usize,
    page_count: usize,
    slots: Vec<usize>,
}

impl PreviewPlan {
    /// The sheet is in millimeters, so a "device pixel" here is one millimeter.
    fn new(
        item_count: usize,
        layout: &PrintLayout,
        paper_width_mm: f64,
        paper_height_mm: f64,
        page: usize,
    ) -> CommandResult<Self> {
        let metrics = PageMetrics {
            width_px: paper_width_mm,
            height_px: paper_height_mm,
            dpi_x: 25.4,
            dpi_y: 25.4,
        };
        let grid = page_grid(metrics, layout)?;
        let per_page = grid.cells.len();
        let page_count = page_count(item_count, layout.copies(), per_page);
        let page = page.min(page_count.saturating_sub(1));
        let slots = page_slots_at(item_count, layout.copies(), per_page, page);
        Ok(Self {
            grid,
            page,
            page_count,
            slots,
        })
    }

    fn first_item(&self) -> usize {
        self.slots.first().copied().unwrap_or_default()
    }

    /// Copies run consecutively, so the sheet's images form a contiguous range of the job.
    fn items<'a>(&self, items: &'a [PrintItem]) -> &'a [PrintItem] {
        let Some(&last) = self.slots.last() else {
            return &[];
        };
        items.get(self.first_item()..=last).unwrap_or_default()
    }

    /// An unreadable image leaves its cell empty. The print reports the failure. Archive pages are
    /// unpacked here, and a failed unpack fails the sheet.
    fn lay_out(
        self,
        items: &[PrintItem],
        layout: &PrintLayout,
        dpi: PrinterDpi,
    ) -> CommandResult<PreviewPage> {
        let density = Density::of_millimeters(dpi);
        let single = self.grid.cells.len() == 1;
        let first = self.first_item();
        let facts: Vec<_> = self
            .items(items)
            .iter()
            .map(|item| {
                let _page = crate::archive::hold_blocking(&item.path)?;
                Ok(item_dimensions(item)
                    .map(|size| (size, caption_text(&item.path, layout.caption))))
            })
            .collect::<CommandResult<_>>()?;

        let mut cells = Vec::with_capacity(self.slots.len());
        for (&frame, &index) in self.grid.cells.iter().zip(&self.slots) {
            let Some(Some((size, caption))) = index
                .checked_sub(first)
                .and_then(|offset| facts.get(offset))
            else {
                continue;
            };
            let placement = place_in_cell(frame, *size, layout, single, density)?;
            let placed = placement.layout;
            cells.push(PreviewCell {
                item: index,
                image: Rect {
                    x: placed.dest_x,
                    y: placed.dest_y,
                    width: placed.dest_w,
                    height: placed.dest_h,
                },
                rotated: placement.rotated,
                cover: layout.scale_mode == "fill",
                caption: caption.clone().map(|text| PreviewCaption {
                    rect: caption_rect(frame, &placed, self.grid.caption_height),
                    text,
                }),
            });
        }
        Ok(PreviewPage {
            page: self.page,
            page_count: self.page_count,
            cells,
        })
    }
}

/// Follows the print's [`page_grid`] and [`place_in_cell`]. Sizes and captions are read only for
/// the images of sheet `page`. `dpi` is that of the printer.
pub fn preview_page(
    items: &[PrintItem],
    layout: &PrintLayout,
    paper_width_mm: f64,
    paper_height_mm: f64,
    page: usize,
    dpi: PrinterDpi,
) -> CommandResult<PreviewPage> {
    PreviewPlan::new(items.len(), layout, paper_width_mm, paper_height_mm, page)?
        .lay_out(items, layout, dpi)
}

/// Without `dpi`, "actual size" is shown for a [`SHEET_PRINTER`].
#[tauri::command]
pub async fn preview_print_page(
    items: Vec<PrintItem>,
    layout: PrintLayout,
    paper_width: f64,
    paper_height: f64,
    page: usize,
    dpi: Option<PrinterDpi>,
) -> CommandResult<PreviewPage> {
    let dpi = dpi.unwrap_or(SHEET_PRINTER);
    crate::blocking::spawn(move || {
        preview_page(&items, &layout, paper_width, paper_height, page, dpi)
    })
    .await?
}

/// GDI lays out the sheet the driver confirms, `lp` gets pre-rendered sheets ([`sheets_pdf`]).
/// Returns the paper the driver put in place of the requested one.
#[tauri::command]
pub async fn print_images(
    items: Vec<PrintItem>,
    settings: PrintSettings,
    paper_width: f64,
    paper_height: f64,
) -> CommandResult<Option<PaperSize>> {
    crate::blocking::spawn(move || {
        #[cfg(target_os = "windows")]
        {
            win::print_images(&items, &settings, (paper_width, paper_height))
        }
        #[cfg(not(target_os = "windows"))]
        {
            unix::print_images(&items, &settings, (paper_width, paper_height))
        }
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn banded_gray_matches_a_whole_image_conversion() {
        let mut rgba = image::RgbaImage::from_fn(97, 300, |x, y| {
            let seed = x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503);
            let [red, green, blue, _] = seed.to_le_bytes();
            image::Rgba([red, green, blue, 255])
        });
        let expected = image::DynamicImage::ImageRgba8(rgba.clone()).into_luma8();

        gray_in_bands(&mut rgba);

        for (pixel, gray) in rgba.pixels().zip(expected.pixels()) {
            let value = gray.0[0];
            assert_eq!(pixel.0, [value, value, value, 255]);
        }
    }

    fn settings(copies: u32, custom_scale: f64) -> PrintLayout {
        PrintLayout {
            copies,
            orientation: "portrait".to_string(),
            scale_mode: "custom".to_string(),
            custom_scale,
            center_on_page: true,
            margins: PrintMargins {
                top: 0.0,
                bottom: 0.0,
                left: 0.0,
                right: 0.0,
            },
            rows: 1,
            columns: 1,
            gap: 0.0,
            auto_rotate: false,
            caption: CaptionKind::None,
        }
    }

    #[test]
    fn zero_copies_still_prints_one_page() {
        assert_eq!(settings(0, 100.0).copies(), 1);
    }

    #[test]
    fn copies_are_capped() {
        assert_eq!(settings(u32::MAX, 100.0).copies(), MAX_COPIES);
    }

    #[test]
    fn custom_scale_stays_within_the_dialog_range() {
        assert_eq!(
            settings(1, 0.0).custom_scale_factor(),
            MIN_CUSTOM_SCALE / 100.0
        );
        assert_eq!(
            settings(1, 1e12).custom_scale_factor(),
            MAX_CUSTOM_SCALE / 100.0
        );
        assert_eq!(settings(1, 250.0).custom_scale_factor(), 2.5);
    }

    #[test]
    fn non_finite_custom_scale_falls_back_to_one_to_one() {
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(settings(1, value).custom_scale_factor(), 1.0);
        }
    }

    #[test]
    fn the_requested_paper_in_either_orientation_is_not_a_substitution() {
        // The dialog's Letter against the driver's, and A4 measured in whole 600 dpi pixels.
        let kept = [
            ((216.0, 279.0), (215.9, 279.4)),
            (
                (210.0, 297.0),
                (4961.0 / 600.0 * 25.4, 7016.0 / 600.0 * 25.4),
            ),
            ((297.0, 210.0), (210.0, 297.0)),
        ];
        for (requested, printed) in kept {
            assert_eq!(
                substituted_paper(requested, printed),
                None,
                "{requested:?} printed as {printed:?}"
            );
        }
    }

    #[test]
    fn another_paper_from_the_driver_is_reported_as_printed() {
        assert_eq!(
            substituted_paper((100.0, 150.0), (215.9, 279.4)),
            Some(PaperSize {
                width_mm: 215.9,
                height_mm: 279.4
            })
        );
        assert_eq!(
            substituted_paper((297.0, 210.0), (279.4, 215.9)),
            Some(PaperSize {
                width_mm: 279.4,
                height_mm: 215.9
            })
        );
    }
}

#[cfg(test)]
mod layout_tests {
    use super::{CaptionKind, PageMetrics, PrintLayout, PrintMargins, SheetLayout, sheet_layout};
    use crate::error::ErrorCode;

    /// A4 at 300 dpi, 210 × 297 mm, the numbers GDI reports.
    const A4: PageMetrics = PageMetrics {
        width_px: 2480.0,
        height_px: 3508.0,
        dpi_x: 300.0,
        dpi_y: 300.0,
    };

    fn settings(scale_mode: &str, margin_mm: f64, centered: bool) -> PrintLayout {
        PrintLayout {
            copies: 1,
            orientation: "portrait".to_string(),
            scale_mode: scale_mode.to_string(),
            custom_scale: 100.0,
            center_on_page: centered,
            margins: PrintMargins {
                top: margin_mm,
                bottom: margin_mm,
                left: margin_mm,
                right: margin_mm,
            },
            rows: 1,
            columns: 1,
            gap: 0.0,
            auto_rotate: false,
            caption: CaptionKind::None,
        }
    }

    fn close(left: f64, right: f64) -> bool {
        (left - right).abs() < 0.5
    }

    #[test]
    fn fit_keeps_the_whole_frame_inside_the_margins() {
        let layout = sheet_layout(A4, (4000, 3000), &settings("fit", 10.0, true)).expect("layout");

        let margin = (10.0 / 25.4) * 300.0;
        let printable_w = A4.width_px - margin * 2.0;
        let printable_h = A4.height_px - margin * 2.0;

        assert_eq!((layout.src_x, layout.src_y), (0.0, 0.0));
        assert_eq!((layout.src_w, layout.src_h), (4000.0, 3000.0));

        assert!(close(layout.dest_w / layout.dest_h, 4000.0 / 3000.0));
        assert!(layout.dest_w <= printable_w + 0.5);
        assert!(layout.dest_h <= printable_h + 0.5);
        // At least one side touches the margin, otherwise the scale is too small.
        assert!(close(layout.dest_w, printable_w) || close(layout.dest_h, printable_h));

        assert!(close(
            layout.dest_x - margin,
            printable_w - layout.dest_w - (layout.dest_x - margin)
        ));
    }

    #[test]
    fn fill_crops_the_long_side_symmetrically() {
        let layout = sheet_layout(A4, (4000, 1000), &settings("fill", 0.0, true)).expect("layout");

        assert!(close(layout.dest_w, A4.width_px));
        assert!(close(layout.dest_h, A4.height_px));

        // The frame is wider than the sheet, so it is cropped horizontally around the center.
        assert_eq!(layout.src_y, 0.0);
        assert_eq!(layout.src_h, 1000.0);
        assert!(layout.src_w < 4000.0);
        assert!(close(layout.src_x, (4000.0 - layout.src_w) / 2.0));
    }

    #[test]
    fn actual_size_does_not_scale() {
        let layout =
            sheet_layout(A4, (5000, 5000), &settings("actual", 0.0, false)).expect("layout");

        assert_eq!((layout.dest_w, layout.dest_h), (5000.0, 5000.0));
        assert_eq!((layout.dest_x, layout.dest_y), (0.0, 0.0));
    }

    #[test]
    fn custom_scale_is_a_fraction_of_the_real_size() {
        let mut custom = settings("custom", 0.0, false);
        custom.custom_scale = 50.0;

        let layout = sheet_layout(A4, (1000, 800), &custom).expect("layout");
        assert_eq!((layout.dest_w, layout.dest_h), (500.0, 400.0));
    }

    #[test]
    fn unknown_mode_falls_back_to_fit() {
        let unknown = sheet_layout(A4, (4000, 3000), &settings("fitting", 0.0, true));
        let fit = sheet_layout(A4, (4000, 3000), &settings("fit", 0.0, true));

        assert_eq!(unknown.expect("unknown"), fit.expect("fit"));
    }

    #[test]
    fn margins_wider_than_the_page_are_refused() {
        let error = sheet_layout(A4, (100, 100), &settings("fit", 200.0, true))
            .expect_err("margins wider than the sheet must be refused");
        assert_eq!(error.code(), ErrorCode::MarginsTooLarge);
    }

    #[test]
    fn empty_frame_is_refused() {
        let error = sheet_layout(A4, (0, 100), &settings("fit", 0.0, true))
            .expect_err("an empty frame must be refused");
        assert_eq!(error.code(), ErrorCode::RegionOutOfBounds);
    }

    #[test]
    fn without_centering_the_frame_sits_at_the_margin() {
        let layout = sheet_layout(A4, (400, 300), &settings("fit", 10.0, false)).expect("layout");
        let margin = (10.0 / 25.4) * 300.0;

        assert!(close(layout.dest_x, margin));
        assert!(close(layout.dest_y, margin));
    }

    /// 600×300 dpi: a cell of 2×2 inches has twice as many dots across.
    #[test]
    fn unequal_axes_keep_the_proportions_on_paper() {
        let page = PageMetrics {
            width_px: 1200.0,
            height_px: 600.0,
            dpi_x: 600.0,
            dpi_y: 300.0,
        };
        let layout = |dimensions, mode| {
            let mut settings = settings(mode, 0.0, true);
            settings.auto_rotate = true;
            sheet_layout(page, dimensions, &settings).expect("layout")
        };

        let square = layout((500, 500), "fit");
        assert!(close(square.dest_w, 1200.0) && close(square.dest_h, 600.0));

        let filled = layout((500, 500), "fill");
        assert!(close(filled.src_w, 500.0) && close(filled.src_h, 500.0));

        let wide = layout((400, 200), "fit");
        assert!(close(wide.dest_w, 1200.0) && close(wide.dest_h, 300.0));

        let actual = layout((300, 300), "actual");
        assert!(close(actual.dest_w, 600.0) && close(actual.dest_h, 300.0));
    }

    /// Dot-matrix and roll printers can have different density per axis.
    #[test]
    fn margins_use_the_dpi_of_their_own_axis() {
        let page = PageMetrics {
            width_px: 1200.0,
            height_px: 1200.0,
            dpi_x: 300.0,
            dpi_y: 600.0,
        };

        let layout: SheetLayout =
            sheet_layout(page, (100, 100), &settings("fit", 10.0, false)).expect("layout");

        assert!(close(layout.dest_x, (10.0 / 25.4) * 300.0));
        assert!(close(layout.dest_y, (10.0 / 25.4) * 600.0));
    }
}
