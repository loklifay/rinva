//! Print sheet as a single raster, for `lp`, which has no device context.
//! The layout is the same as for GDI and the preview: [`page_grid`] and [`place_in_cell`].

use super::pdf::PdfDocument;
use super::{
    CAPTION_FONT_MM, CellPreparer, Density, PageMetrics, PrintBitmap, PrintItem, PrintSettings,
    Rect, SheetLayout, caption_rect, device_rect, page_grid, page_slots,
};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use resvg::tiny_skia;

/// Sheet raster resolution; an A4 sheet is 2480 × 3508 px, about 35 MiB while assembled.
pub const SHEET_DPI: f64 = 300.0;

/// A side above A0 (1189 mm) is a corrupt value: its raster would take gigabytes at 300 dpi.
const MAX_PAPER_SIDE_MM: f64 = 1200.0;

/// Losses at this quality are invisible on paper, and a job of dozens of sheets stays in the
/// tens of megabytes.
const SHEET_JPEG_QUALITY: u8 = 92;

/// Renders the job's sheets and hands them to `emit` one at a time.
/// `paper_mm` is in the printed orientation.
pub fn render_sheets(
    items: &[PrintItem],
    settings: &PrintSettings,
    paper_mm: (f64, f64),
    mut emit: impl FnMut(tiny_skia::Pixmap) -> CommandResult<()>,
) -> CommandResult<()> {
    let (width, height) = sheet_pixels(paper_mm)?;
    let page = PageMetrics {
        width_px: f64::from(width),
        height_px: f64::from(height),
        dpi_x: SHEET_DPI,
        dpi_y: SHEET_DPI,
    };
    let grid = page_grid(page, &settings.layout)?;
    let caption_px = (CAPTION_FONT_MM / 25.4 * SHEET_DPI) as f32;

    let mut cells = CellPreparer::new(items, settings, &grid, Density::of_device(page))?;
    for slots in page_slots(items.len(), settings.layout.copies(), grid.cells.len()) {
        let mut sheet = tiny_skia::Pixmap::new(width, height).ok_or_else(|| {
            CommandError::new(ErrorCode::PrintFailed, "Failed to allocate the sheet")
        })?;
        sheet.fill(tiny_skia::Color::WHITE);

        for (&frame, &index) in grid.cells.iter().zip(&slots) {
            let Some((ready, layout)) = cells.cell(frame, index)? else {
                continue;
            };
            draw_bitmap(&mut sheet, &ready.bitmap, &layout)?;
            if let Some(text) = ready.caption.as_deref() {
                draw_caption(
                    &mut sheet,
                    caption_rect(frame, &layout, grid.caption_height),
                    text,
                    caption_px,
                );
            }
        }
        emit(sheet)?;
    }
    Ok(())
}

/// The whole job as a PDF with one [`render_sheets`] sheet per page.
pub fn sheets_pdf(
    items: &[PrintItem],
    settings: &PrintSettings,
    paper_mm: (f64, f64),
) -> CommandResult<Vec<u8>> {
    let mut document = PdfDocument::new();
    render_sheets(items, settings, paper_mm, |sheet| {
        let pixels = (sheet.width(), sheet.height());
        document.add_jpeg_page(&encode_sheet(sheet)?, pixels, paper_mm);
        Ok(())
    })?;
    Ok(document.finish())
}

fn sheet_pixels((width_mm, height_mm): (f64, f64)) -> CommandResult<(u32, u32)> {
    let side = |mm: f64| {
        (mm.is_finite() && mm > 0.0 && mm <= MAX_PAPER_SIDE_MM)
            .then(|| (mm / 25.4 * SHEET_DPI).round().max(1.0) as u32)
    };
    side(width_mm).zip(side(height_mm)).ok_or_else(|| {
        CommandError::new(
            ErrorCode::PrintFailed,
            format!("Paper size {width_mm}x{height_mm} mm is out of range"),
        )
    })
}

/// The [`PrintBitmap`] is already resampled to the cell, so it is stretched only when the
/// original has fewer pixels than the sheet.
fn draw_bitmap(
    sheet: &mut tiny_skia::Pixmap,
    bitmap: &PrintBitmap,
    layout: &SheetLayout,
) -> CommandResult<()> {
    let mut rgba = bitmap.bgra.clone();
    for pixel in rgba.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    let source = tiny_skia::IntSize::from_wh(bitmap.width, bitmap.height)
        .and_then(|size| tiny_skia::Pixmap::from_vec(rgba, size))
        .ok_or_else(|| CommandError::new(ErrorCode::PrintFailed, "Invalid print bitmap"))?;
    let dest = device_rect(layout);
    let transform = tiny_skia::Transform::from_row(
        dest.width as f32 / bitmap.width as f32,
        0.0,
        0.0,
        dest.height as f32 / bitmap.height as f32,
        dest.x as f32,
        dest.y as f32,
    );
    sheet.draw_pixmap(
        0,
        0,
        source.as_ref(),
        &tiny_skia::PixmapPaint {
            quality: tiny_skia::FilterQuality::Bicubic,
            ..tiny_skia::PixmapPaint::default()
        },
        transform,
        None,
    );
    Ok(())
}

/// Centered caption. It renders into a band of its own size so a long name is clipped, not
/// spilled into the next cell.
fn draw_caption(sheet: &mut tiny_skia::Pixmap, rect: Rect, text: &str, font_px: f32) {
    let (width, height) = (rect.width.round() as u32, rect.height.round() as u32);
    let Some(mut band) = tiny_skia::Pixmap::new(width, height) else {
        return;
    };
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}"><text x="{x}" y="{font_px}" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="{font_px}" text-anchor="middle" fill="black">{text}</text></svg>"#,
        x = f64::from(width) / 2.0,
        text = escape_xml(text),
    );
    match crate::utils::parse_svg(svg.as_bytes()) {
        Ok(tree) => resvg::render(&tree, tiny_skia::Transform::identity(), &mut band.as_mut()),
        Err(error) => {
            tracing::warn!("print sheet caption not drawn: {error}");
            return;
        }
    }
    sheet.draw_pixmap(
        rect.x.round() as i32,
        rect.y.round() as i32,
        band.as_ref(),
        &tiny_skia::PixmapPaint::default(),
        tiny_skia::Transform::identity(),
        None,
    );
}

fn escape_xml(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            other => escaped.push(other),
        }
    }
    escaped
}

/// The sheet is opaque (filled white), so premultiplied `tiny_skia` channels equal plain ones
/// and alpha is dropped.
fn encode_sheet(sheet: tiny_skia::Pixmap) -> CommandResult<Vec<u8>> {
    let (width, height) = (sheet.width(), sheet.height());
    let rgb: Vec<u8> = sheet
        .take()
        .as_chunks::<4>()
        .0
        .iter()
        .flat_map(|&[red, green, blue, _]| [red, green, blue])
        .collect();
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, SHEET_JPEG_QUALITY)
        .encode(&rgb, width, height, image::ExtendedColorType::Rgb8)
        .context("Failed to encode the print sheet")?;
    Ok(jpeg)
}
