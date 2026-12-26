//! Print sheet layout: grid, rotation to the cell, resampling.

// The `clippy.toml` relaxation does not cover helper functions.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use rinva_lib::commands::print::{
    CaptionKind, Density, DeviceRect, PageMetrics, Placement, PreviewPage, PrintItem, PrintLayout,
    PrintMargins, PrintSettings, PrinterDpi, Rect, SHEET_DPI, SHEET_PRINTER, device_rect,
    format_exif_date, page_grid, page_slots, place_in_cell, prepare_bitmap, preview_page,
    render_sheets, resample_size, sheets_pdf,
};
use rinva_lib::error::{CommandResult, ErrorCode};
use rinva_lib::file_edit::FileRevision;
use rinva_lib::marks::{self, Marks};
use std::path::Path;

/// A4 at 300 dpi, 210 × 297 mm.
const A4: PageMetrics = PageMetrics {
    width_px: 2480.0,
    height_px: 3508.0,
    dpi_x: 300.0,
    dpi_y: 300.0,
};

fn settings(rows: u32, columns: u32, orientation: &str) -> PrintLayout {
    PrintLayout {
        copies: 1,
        orientation: orientation.to_string(),
        scale_mode: "fit".to_string(),
        custom_scale: 100.0,
        center_on_page: true,
        margins: PrintMargins {
            top: 0.0,
            bottom: 0.0,
            left: 0.0,
            right: 0.0,
        },
        rows,
        columns,
        gap: 0.0,
        auto_rotate: false,
        caption: CaptionKind::None,
    }
}

/// [`place_in_cell`] on a device with the density of [`A4`].
fn place(
    cell: Rect,
    dimensions: (u32, u32),
    settings: &PrintLayout,
    single: bool,
) -> CommandResult<Placement> {
    place_in_cell(cell, dimensions, settings, single, Density::of_device(A4))
}

fn preview(
    items: &[PrintItem],
    layout: &PrintLayout,
    paper: (f64, f64),
    page: usize,
) -> CommandResult<PreviewPage> {
    preview_page(items, layout, paper.0, paper.1, page, SHEET_PRINTER)
}

fn job(layout: PrintLayout) -> PrintSettings {
    PrintSettings {
        printer_name: String::new(),
        grayscale: false,
        layout,
    }
}

fn close(left: f64, right: f64) -> bool {
    (left - right).abs() < 0.5
}

fn write_image(path: &Path, width: u32, height: u32) {
    image::RgbImage::from_pixel(width, height, image::Rgb([120, 60, 30]))
        .save(path)
        .expect("write image");
}

#[test]
fn grid_splits_the_printable_area_into_equal_cells() {
    let grid = page_grid(A4, &settings(3, 2, "portrait")).expect("grid");

    assert_eq!(grid.cells.len(), 6);
    for cell in &grid.cells {
        assert!(close(cell.width, A4.width_px / 2.0));
        assert!(close(cell.height, A4.height_px / 3.0));
    }
    assert!(close(grid.cells[1].x, A4.width_px / 2.0));
    assert!(close(grid.cells[2].y, A4.height_px / 3.0));
}

/// In landscape a "3 rows × 2 columns" grid follows the sheet's long side, i.e. two rows of three.
#[test]
fn landscape_swaps_rows_and_columns() {
    let landscape = PageMetrics {
        width_px: A4.height_px,
        height_px: A4.width_px,
        ..A4
    };

    let grid = page_grid(landscape, &settings(3, 2, "landscape")).expect("grid");

    assert_eq!(grid.cells.len(), 6);
    assert!(close(grid.cells[0].width, landscape.width_px / 3.0));
    assert!(close(grid.cells[0].height, landscape.height_px / 2.0));
}

#[test]
fn gaps_separate_cells_and_shrink_them() {
    let mut spaced = settings(1, 2, "portrait");
    spaced.gap = 10.0;
    let gap = 10.0 / 25.4 * 300.0;

    let grid = page_grid(A4, &spaced).expect("grid");

    assert!(close(grid.cells[0].width, (A4.width_px - gap) / 2.0));
    assert!(close(
        grid.cells[1].x,
        grid.cells[0].x + grid.cells[0].width + gap
    ));
}

#[test]
fn caption_takes_its_band_from_the_cell() {
    let mut captioned = settings(2, 2, "portrait");
    captioned.caption = CaptionKind::FileName;
    let band = 6.0 / 25.4 * 300.0;

    let grid = page_grid(A4, &captioned).expect("grid");

    assert!(close(grid.caption_height, band));
    assert!(close(grid.cells[0].height, A4.height_px / 2.0 - band));
}

#[test]
fn gaps_wider_than_the_page_are_refused() {
    let mut crowded = settings(1, 10, "portrait");
    crowded.gap = 50.0;

    let error = page_grid(A4, &crowded).expect_err("gaps wider than the sheet must be refused");

    assert_eq!(error.code(), ErrorCode::MarginsTooLarge);
}

#[test]
fn auto_rotate_turns_a_landscape_photo_in_a_portrait_cell() {
    let mut rotating = settings(1, 1, "portrait");
    rotating.auto_rotate = true;
    let cell = Rect {
        x: 0.0,
        y: 0.0,
        width: 1000.0,
        height: 1500.0,
    };

    let placement = place(cell, (3000, 2000), &rotating, true).expect("placement");

    assert!(placement.rotated);
    assert!(close(placement.layout.dest_w, 1000.0));
    assert!(close(placement.layout.dest_h, 1500.0));
}

#[test]
fn without_auto_rotate_the_photo_keeps_its_orientation() {
    let cell = Rect {
        x: 0.0,
        y: 0.0,
        width: 1000.0,
        height: 1500.0,
    };

    let placement =
        place(cell, (3000, 2000), &settings(1, 1, "portrait"), true).expect("placement");

    assert!(!placement.rotated);
    assert!(close(placement.layout.dest_w, 1000.0));
    assert!(close(placement.layout.dest_h, 1000.0 * 2.0 / 3.0));
}

/// In a grid "actual size" would overlap neighbors, so it fits the cell.
#[test]
fn actual_size_in_a_grid_falls_back_to_fit() {
    let mut actual = settings(2, 2, "portrait");
    actual.scale_mode = "actual".to_string();
    let cell = Rect {
        x: 100.0,
        y: 100.0,
        width: 500.0,
        height: 500.0,
    };

    let placement = place(cell, (4000, 2000), &actual, false).expect("placement");

    assert!(close(placement.layout.dest_w, 500.0));
    assert!(close(placement.layout.dest_x, 100.0));
    assert!(close(placement.layout.dest_y, 100.0 + 125.0));
}

#[test]
fn copies_repeat_each_photo_and_fill_pages_in_order() {
    let pages = |items, copies, per_page| page_slots(items, copies, per_page).collect::<Vec<_>>();

    assert_eq!(pages(2, 2, 4), vec![vec![0, 0, 1, 1]]);
    assert_eq!(pages(3, 1, 2), vec![vec![0, 1], vec![2]]);
    assert_eq!(pages(1, 3, 1), vec![vec![0], vec![0], vec![0]]);
    assert!(pages(0, 1, 4).is_empty());
}

#[test]
fn raster_is_resampled_to_the_smaller_of_source_and_printer() {
    let cell = Rect {
        x: 0.0,
        y: 0.0,
        width: 600.0,
        height: 400.0,
    };
    let fit = settings(1, 1, "portrait");

    let large = place(cell, (6000, 4000), &fit, true).expect("large");
    let small = place(cell, (300, 200), &fit, true).expect("small");

    assert_eq!(resample_size(&large.layout), (600, 400));
    assert_eq!(resample_size(&small.layout), (300, 200));
}

#[test]
fn prepared_bitmap_has_the_resampled_size_and_no_transparency() {
    let cell = Rect {
        x: 0.0,
        y: 0.0,
        width: 60.0,
        height: 40.0,
    };
    let image = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        600,
        400,
        image::Rgba([0, 0, 255, 0]),
    ));
    let placement = place(cell, (600, 400), &settings(1, 1, "portrait"), true).expect("placement");

    let bitmap = prepare_bitmap(image, &placement, false).expect("bitmap");

    assert_eq!((bitmap.width, bitmap.height), (60, 40));
    assert_eq!(bitmap.bgra.len(), 60 * 40 * 4);
    assert_eq!(&bitmap.bgra[..4], &[255, 255, 255, 255]);
}

/// The preview grays the sheet with a CSS filter, under which transparent pixels stay paper.
#[test]
fn grayscale_keeps_transparent_pixels_white() {
    let cell = Rect {
        x: 0.0,
        y: 0.0,
        width: 60.0,
        height: 40.0,
    };
    let image = image::DynamicImage::ImageRgba8(image::RgbaImage::from_fn(600, 400, |x, _| {
        if x < 300 {
            image::Rgba([0, 0, 0, 0])
        } else {
            image::Rgba([0, 0, 0, 255])
        }
    }));
    let placement = place(cell, (600, 400), &settings(1, 1, "portrait"), true).expect("placement");

    let bitmap = prepare_bitmap(image, &placement, true).expect("bitmap");

    assert_eq!(
        &bitmap.bgra[..4],
        &[255, 255, 255, 255],
        "transparent black"
    );
    let last = bitmap.bgra.len() - 4;
    assert_eq!(&bitmap.bgra[last..], &[0, 0, 0, 255], "opaque black");
}

fn print_items(paths: &[&Path]) -> Vec<PrintItem> {
    paths
        .iter()
        .map(|path| PrintItem {
            path: path.to_string_lossy().to_string(),
            rotation: 0,
            flip_horizontal: false,
            flip_vertical: false,
            invert: false,
            frame: 0,
            revision: None,
        })
        .collect()
}

fn shown(path: &Path) -> PrintItem {
    PrintItem {
        revision: Some(FileRevision::of(path).expect("revision")),
        ..print_items(&[path]).remove(0)
    }
}

fn replace_image(path: &Path) {
    let staged = path.with_extension("staged.png");
    write_image(&staged, 30, 20);
    std::fs::rename(&staged, path).expect("replace image");
}

#[test]
fn a_job_with_an_image_replaced_since_it_was_shown_prints_nothing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let kept = dir.path().join("kept.png");
    let replaced = dir.path().join("replaced.png");
    write_image(&kept, 60, 40);
    write_image(&replaced, 60, 40);
    let items = [shown(&kept), shown(&replaced)];
    replace_image(&replaced);

    let mut sheets = 0;
    let error = render_sheets(
        &items,
        &job(settings(1, 1, "portrait")),
        (100.0, 150.0),
        |_| {
            sheets += 1;
            Ok(())
        },
    )
    .expect_err("the replaced image must be refused");

    assert_eq!(error.code(), ErrorCode::FileOutdated);
    assert_eq!(sheets, 0);
}

#[test]
fn an_image_replaced_between_sheets_is_not_printed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let first = dir.path().join("first.png");
    let second = dir.path().join("second.png");
    write_image(&first, 60, 40);
    write_image(&second, 60, 40);

    let mut sheets = 0;
    let error = render_sheets(
        &[shown(&first), shown(&second)],
        &job(settings(1, 1, "portrait")),
        (100.0, 150.0),
        |_| {
            sheets += 1;
            replace_image(&second);
            Ok(())
        },
    )
    .expect_err("the replaced image must be refused");

    assert_eq!(error.code(), ErrorCode::FileOutdated);
    assert_eq!(sheets, 1);
}

#[test]
fn an_image_this_app_edited_since_it_was_shown_is_printed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let photo = dir.path().join("photo.jpg");
    write_image(&photo, 60, 40);
    let item = shown(&photo);
    let rating = Marks {
        rating: 4,
        label: None,
    };
    marks::write(&photo.to_string_lossy(), &rating).expect("rate the photo");
    assert_ne!(
        FileRevision::of(&photo).expect("revision"),
        item.revision.expect("shown revision"),
        "the rating must be written to the photo itself"
    );

    let mut sheets = 0;
    render_sheets(
        &[item],
        &job(settings(1, 1, "portrait")),
        (100.0, 150.0),
        |_| {
            sheets += 1;
            Ok(())
        },
    )
    .expect("render");

    assert_eq!(sheets, 1);
}

/// Without GDI the sheet is assembled with the preview's layout; `lp` alone would print one
/// image per sheet, with no grid or captions.
#[test]
fn sheet_places_photos_in_their_cells_with_captions() {
    let dir = tempfile::tempdir().expect("tempdir");
    let wide = dir.path().join("wide.png");
    write_image(&wide, 300, 200);
    let mut captioned = settings(1, 2, "portrait");
    captioned.caption = CaptionKind::FileName;
    captioned.margins.left = 10.0;
    let captioned = job(captioned);
    let paper = (100.0, 150.0);

    let mut sheets = Vec::new();
    render_sheets(&print_items(&[&wide, &wide]), &captioned, paper, |sheet| {
        sheets.push(sheet);
        Ok(())
    })
    .expect("render");

    assert_eq!(sheets.len(), 1, "two photos on a 1×2 grid make one sheet");
    let sheet = sheets.first().expect("sheet");
    let pixel = |x: f64, y: f64| {
        let color = sheet
            .pixel(x.round() as u32, y.round() as u32)
            .expect("pixel inside the sheet");
        [color.red(), color.green(), color.blue()]
    };
    let preview =
        preview(&print_items(&[&wide, &wide]), &captioned.layout, paper, 0).expect("preview");
    let to_px = |mm: f64| mm / 25.4 * SHEET_DPI;
    for cell in &preview.cells {
        let center = pixel(
            to_px(cell.image.x + cell.image.width / 2.0),
            to_px(cell.image.y + cell.image.height / 2.0),
        );
        assert_eq!(center, [120, 60, 30], "the photo must sit in its own cell");

        let caption = cell.caption.as_ref().expect("caption");
        let inked = (0..to_px(caption.rect.height) as u32).any(|dy| {
            (0..to_px(caption.rect.width) as u32).any(|dx| {
                let [red, ..] = pixel(
                    to_px(caption.rect.x) + f64::from(dx),
                    to_px(caption.rect.y) + f64::from(dy),
                );
                red < 128
            })
        });
        assert!(inked, "there must be a caption under the photo");
    }
    assert_eq!(
        pixel(to_px(5.0), to_px(75.0)),
        [255, 255, 255],
        "the sheet margin is white"
    );
}

/// The viewer prints the frame it shows, not the first one.
#[test]
fn sheet_prints_the_requested_frame() {
    let dir = tempfile::tempdir().expect("tempdir");
    let animation = dir.path().join("animation.gif");
    let mut bytes = Vec::new();
    {
        let mut encoder = gif::Encoder::new(&mut bytes, 30, 20, &[]).expect("encoder");
        for color in [[200, 40, 40, 255], [20, 40, 220, 255]] {
            let mut pixels = image::RgbaImage::from_pixel(30, 20, image::Rgba(color)).into_raw();
            encoder
                .write_frame(&gif::Frame::from_rgba(30, 20, &mut pixels))
                .expect("frame");
        }
    }
    std::fs::write(&animation, bytes).expect("write gif");
    let mut items = print_items(&[&animation]);
    items[0].frame = 1;
    let layout = settings(1, 1, "portrait");
    let preview = preview(&items, &layout, (100.0, 150.0), 0).expect("preview");
    let cell = preview.cells.first().expect("cell");

    let mut sheets = Vec::new();
    render_sheets(&items, &job(layout), (100.0, 150.0), |sheet| {
        sheets.push(sheet);
        Ok(())
    })
    .expect("render");

    let to_px = |mm: f64| (mm / 25.4 * SHEET_DPI).round() as u32;
    let color = sheets[0]
        .pixel(
            to_px(cell.image.x + cell.image.width / 2.0),
            to_px(cell.image.y + cell.image.height / 2.0),
        )
        .expect("pixel inside the sheet");
    let (red, blue) = (color.red(), color.blue());
    assert!(
        blue > 200 && red < 40,
        "the second frame is blue, got red {red} and blue {blue}"
    );
}

#[test]
fn print_job_document_has_one_page_per_sheet() {
    let dir = tempfile::tempdir().expect("tempdir");
    let wide = dir.path().join("wide.png");
    write_image(&wide, 300, 200);

    let document = sheets_pdf(
        &print_items(&[&wide, &wide, &wide]),
        &job(settings(1, 2, "portrait")),
        (210.0, 297.0),
    )
    .expect("pdf");

    assert!(document.starts_with(b"%PDF-1.4"));
    let text = String::from_utf8_lossy(&document);
    assert!(
        text.contains("/Count 2"),
        "three photos at two per sheet make two sheets"
    );
    assert!(text.trim_end().ends_with("%%EOF"));
}

#[test]
fn exif_date_is_shown_without_seconds() {
    assert_eq!(
        format_exif_date("2024:05:17 14:03:22").as_deref(),
        Some("2024-05-17 14:03")
    );
}

#[test]
fn a_damaged_exif_date_gives_no_caption() {
    for raw in ["yesterday", "0000:00:00 00:00:00", "2024:05:17 14:0é:22"] {
        assert_eq!(format_exif_date(raw), None, "{raw}");
    }
}

#[test]
fn preview_lays_out_selection_with_captions() {
    let dir = tempfile::tempdir().expect("tempdir");
    let wide = dir.path().join("wide.png");
    let tall = dir.path().join("tall.png");
    write_image(&wide, 300, 200);
    write_image(&tall, 200, 300);
    let items: Vec<PrintItem> = [&wide, &tall, &wide]
        .iter()
        .map(|path| PrintItem {
            path: path.to_string_lossy().to_string(),
            rotation: 0,
            flip_horizontal: false,
            flip_vertical: false,
            invert: false,
            frame: 0,
            revision: None,
        })
        .collect();
    let mut captioned = settings(1, 2, "portrait");
    captioned.caption = CaptionKind::FileName;
    captioned.auto_rotate = true;

    let paper = (200.0, 300.0);
    let page_count = preview(&items, &captioned, paper, 0)
        .expect("preview")
        .page_count;
    let pages: Vec<_> = (0..page_count)
        .map(|page| {
            preview(&items, &captioned, paper, page)
                .expect("preview")
                .cells
        })
        .collect();

    insta::assert_json_snapshot!(pages);
}

/// The layout is flattened into [`PrintSettings`] with no key of its own; the dialog's
/// `paperSize` is extra and skipped.
#[test]
fn print_settings_read_the_layout_from_the_same_object() {
    let settings: PrintSettings = serde_json::from_value(serde_json::json!({
        "printerName": "Office",
        "copies": 2,
        "orientation": "landscape",
        "scaleMode": "fill",
        "customScale": 100,
        "centerOnPage": true,
        "margins": { "top": 1, "bottom": 2, "left": 3, "right": 4 },
        "paperSize": "A4",
        "grayscale": true,
        "rows": 3,
        "columns": 2,
        "gap": 4,
        "autoRotate": true,
        "caption": "fileName"
    }))
    .expect("settings");

    assert_eq!(settings.printer_name, "Office");
    assert!(settings.grayscale);
    assert_eq!(settings.layout.copies, 2);
    assert_eq!(settings.layout.margins.right, 4.0);
    assert_eq!(settings.layout.caption, CaptionKind::FileName);
}

/// The sheet count can shrink after a grid or copies edit while the dialog shows a far sheet.
/// Three copies of the second image leave two of them on the last sheet.
#[test]
fn preview_page_past_the_end_shows_the_last_sheet() {
    let dir = tempfile::tempdir().expect("tempdir");
    let first = dir.path().join("first.png");
    let second = dir.path().join("second.png");
    write_image(&first, 300, 200);
    write_image(&second, 200, 300);
    let mut copied = settings(1, 2, "portrait");
    copied.copies = 3;

    let page =
        preview(&print_items(&[&first, &second]), &copied, (200.0, 300.0), 9).expect("preview");

    insta::assert_json_snapshot!(page);
}

/// The preview is in millimeters and GDI in dots of the printer, 10×15 cm paper here.
#[test]
fn preview_and_device_place_a_scaled_photo_alike() {
    let dir = tempfile::tempdir().expect("tempdir");
    let photo = dir.path().join("photo.png");
    write_image(&photo, 600, 300);
    let items = print_items(&[&photo]);
    let paper = (100.0, 150.0);

    for (dpi_x, dpi_y) in [(300.0, 300.0), (600.0, 600.0), (600.0, 300.0)] {
        for percent in [50.0, 100.0] {
            let mut scaled = settings(1, 1, "portrait");
            scaled.scale_mode = "custom".to_string();
            scaled.custom_scale = percent;
            let device = PageMetrics {
                width_px: paper.0 / 25.4 * dpi_x,
                height_px: paper.1 / 25.4 * dpi_y,
                dpi_x,
                dpi_y,
            };
            let grid = page_grid(device, &scaled).expect("grid");
            let printed = place_in_cell(
                grid.cells[0],
                (600, 300),
                &scaled,
                true,
                Density::of_device(device),
            )
            .expect("placement")
            .layout;
            let dpi = PrinterDpi { x: dpi_x, y: dpi_y };
            let shown = preview_page(&items, &scaled, paper.0, paper.1, 0, dpi).expect("preview");
            let shown = shown.cells[0].image;

            for (millimeters, dots, dpi) in [
                (shown.x, printed.dest_x, dpi_x),
                (shown.y, printed.dest_y, dpi_y),
                (shown.width, printed.dest_w, dpi_x),
                (shown.height, printed.dest_h, dpi_y),
            ] {
                assert!(
                    close(millimeters / 25.4 * dpi, dots),
                    "{percent}% at {dpi_x}×{dpi_y} dpi: {millimeters} mm against {dots} dots"
                );
            }
            assert!(
                close(shown.width, shown.height * 2.0),
                "proportions on paper: {shown:?}"
            );
        }
    }
}

#[test]
fn a_strip_thinner_than_a_dot_is_still_printed() {
    let mut custom = settings(1, 1, "portrait");
    custom.scale_mode = "custom".to_string();
    custom.custom_scale = 10.0;
    for layout in [
        settings(1, 1, "portrait"),
        settings(2, 2, "portrait"),
        custom,
    ] {
        let grid = page_grid(A4, &layout).expect("grid");
        let single = grid.cells.len() == 1;
        for dimensions in [(16_384, 1), (1, 16_384)] {
            let placed = place(grid.cells[0], dimensions, &layout, single)
                .expect("placement")
                .layout;
            let DeviceRect { width, height, .. } = device_rect(&placed);

            assert_eq!(width.min(height), 1, "{dimensions:?}");
            assert!(width.max(height) > 1000, "{dimensions:?}");
            let (raster_width, raster_height) = resample_size(&placed);
            assert!(raster_width <= width as u32 && raster_height <= height as u32);
        }
    }
}
