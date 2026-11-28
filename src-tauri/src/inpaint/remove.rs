//! Remove tool: the brushed area disappears and is filled with a continuation of its surroundings.
//!
//! Regions enclosed by a stroke are closed, and the hole is [`GROW`] pixels wider than the stroke
//! so the soft edge of an object is not copied into the patch. The shared content-aware fill
//! engine fills the hole; a long thin hole is solved in tiles ([`remove_object`]).

use super::{
    CHAMFER_STRAIGHT, ColorAdaptation, FillOptions, MAX_WORK_SIDE, ProgressFn, Sampling,
    chamfer_distance, content_aware_fill_with, expand_mask, mask_bounds,
};
use image::{GenericImageView, RgbaImage};

const GROW: u32 = 2;

/// A hole filling less than this share of its bounding box is sparse.
const SPARSE_SHARE: f64 = 0.25;

/// A sparse hole is tiled only if its bounding box is longer than this. Tiles are 5–8 times
/// slower and sharper only when a single call would downscale by more than half.
const TILED_EXTENT: u32 = 2 * MAX_WORK_SIDE;

/// Tile side: this many hole thicknesses, at least [`MIN_TILE`], so the hole stays thin inside a
/// tile.
const TILE_PER_THICKNESS: u32 = 8;
const MIN_TILE: u32 = 256;

/// Sampling margin around a tile: this many hole thicknesses, at least [`MIN_MARGIN`].
const MARGIN_PER_THICKNESS: u32 = 6;
const MIN_MARGIN: u32 = 48;

#[derive(Default)]
pub struct RemoveOptions<'a> {
    /// Pixels to sample instead of the layer, e.g. the flattened document. Must match the layer
    /// size.
    pub source: Option<&'a RgbaImage>,
    /// Selection, one byte per pixel; the hole never leaves its nonzero part.
    pub limit: Option<&'a [u8]>,
    pub progress: Option<ProgressFn<'a>>,
}

/// Hole left by a stroke: one byte per pixel, 255 to fill. Any nonzero stroke value counts as
/// painted, including the brush's semi-transparent edge.
pub fn removal_hole(stroke: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut hole: Vec<u8> = stroke
        .iter()
        .map(|&v| if v > 0 { 255 } else { 0 })
        .collect();
    if hole.len() != (width as usize) * (height as usize) {
        return hole;
    }
    close_loops(&mut hole, width, height);
    expand_mask(&hole, width, height, GROW)
}

/// Marks as hole everything that cannot reach the edge of the stroke's padded bounding box without
/// crossing the stroke. The frame edge counts as outside: a half ring against it encloses nothing.
fn close_loops(hole: &mut [u8], width: u32, height: u32) {
    let Some(bounds) = mask_bounds(hole, width, height) else {
        return;
    };
    let x0 = bounds.x.saturating_sub(1) as usize;
    let y0 = bounds.y.saturating_sub(1) as usize;
    let x1 = (bounds.x + bounds.width + 1).min(width) as usize;
    let y1 = (bounds.y + bounds.height + 1).min(height) as usize;
    let stride = width as usize;

    let mut outside = vec![false; hole.len()];
    let mut stack = Vec::new();
    let visit = |x: usize, y: usize, outside: &mut [bool], stack: &mut Vec<usize>| {
        let i = y * stride + x;
        if hole[i] == 0 && !outside[i] {
            outside[i] = true;
            stack.push(i);
        }
    };
    for x in x0..x1 {
        visit(x, y0, &mut outside, &mut stack);
        visit(x, y1 - 1, &mut outside, &mut stack);
    }
    for y in y0..y1 {
        visit(x0, y, &mut outside, &mut stack);
        visit(x1 - 1, y, &mut outside, &mut stack);
    }
    while let Some(i) = stack.pop() {
        let (x, y) = (i % stride, i / stride);
        if x > x0 {
            visit(x - 1, y, &mut outside, &mut stack);
        }
        if x + 1 < x1 {
            visit(x + 1, y, &mut outside, &mut stack);
        }
        if y > y0 {
            visit(x, y - 1, &mut outside, &mut stack);
        }
        if y + 1 < y1 {
            visit(x, y + 1, &mut outside, &mut stack);
        }
    }

    for y in y0..y1 {
        for x in x0..x1 {
            let i = y * stride + x;
            if !outside[i] {
                hole[i] = 255;
            }
        }
    }
}

/// Removes the area painted by `stroke` (one byte per pixel); `None` if cancelled through
/// [`RemoveOptions::progress`]. A sparse hole longer than [`TILED_EXTENT`] is filled tile by tile.
pub fn remove_object(
    image: &RgbaImage,
    stroke: &[u8],
    options: &RemoveOptions<'_>,
) -> Option<RgbaImage> {
    let (width, height) = image.dimensions();
    if stroke.len() != (width as usize) * (height as usize) {
        return Some(image.clone());
    }
    let mut hole = removal_hole(stroke, width, height);
    if let Some(limit) = options.limit
        && limit.len() == hole.len()
    {
        for (value, &allowed) in hole.iter_mut().zip(limit) {
            if allowed == 0 {
                *value = 0;
            }
        }
    }
    let Some(bounds) = mask_bounds(&hole, width, height) else {
        return Some(image.clone());
    };
    let source = options
        .source
        .filter(|other| other.dimensions() == image.dimensions());

    let count = hole.iter().filter(|&&v| v > 0).count();
    let area = bounds.width as usize * bounds.height as usize;
    let thickness = hole_thickness(&hole, width, bounds);
    let tile = (TILE_PER_THICKNESS * thickness).max(MIN_TILE);
    let sparse = (count as f64) < SPARSE_SHARE * area as f64;
    let extent = bounds.width.max(bounds.height);
    if !sparse || extent <= 2 * tile || extent <= TILED_EXTENT {
        return content_aware_fill_with(image, &hole, &fill_options(source, options.progress));
    }

    let margin = (MARGIN_PER_THICKNESS * thickness).max(MIN_MARGIN);
    let mut out = image.clone();
    let mut working_source = source.cloned();
    let mut left = hole;
    let origins: Vec<(u32, u32)> = (bounds.y..bounds.y + bounds.height)
        .step_by(tile as usize)
        .flat_map(|y| {
            (bounds.x..bounds.x + bounds.width)
                .step_by(tile as usize)
                .map(move |x| (x, y))
        })
        .collect();
    let tiles = origins.len() as f32;

    for (index, &(tile_x, tile_y)) in origins.iter().enumerate() {
        let tile_right = (tile_x + tile).min(bounds.x + bounds.width);
        let tile_bottom = (tile_y + tile).min(bounds.y + bounds.height);
        let pending = (tile_y..tile_bottom).any(|y| {
            let row = (y * width) as usize;
            left[row + tile_x as usize..row + tile_right as usize]
                .iter()
                .any(|&v| v > 0)
        });
        if !pending {
            continue;
        }

        let crop_x = tile_x.saturating_sub(margin);
        let crop_y = tile_y.saturating_sub(margin);
        let crop_width = (tile_right + margin).min(width) - crop_x;
        let crop_height = (tile_bottom + margin).min(height) - crop_y;
        let piece = out.view(crop_x, crop_y, crop_width, crop_height).to_image();
        let piece_source = working_source.as_ref().map(|full| {
            full.view(crop_x, crop_y, crop_width, crop_height)
                .to_image()
        });
        let mut piece_hole = Vec::with_capacity(crop_width as usize * crop_height as usize);
        for y in crop_y..crop_y + crop_height {
            let row = (y * width) as usize;
            piece_hole.extend_from_slice(
                &left[row + crop_x as usize..row + (crop_x + crop_width) as usize],
            );
        }

        let report = options.progress;
        let tile_progress =
            move |share: f32| report.is_none_or(|report| report((index as f32 + share) / tiles));
        let filled = content_aware_fill_with(
            &piece,
            &piece_hole,
            &fill_options(piece_source.as_ref(), Some(&tile_progress)),
        )?;

        for y in tile_y..tile_bottom {
            for x in tile_x..tile_right {
                let i = (y * width + x) as usize;
                if left[i] == 0 {
                    continue;
                }
                let pixel = filled.get_pixel(x - crop_x, y - crop_y);
                out.put_pixel(x, y, *pixel);
                if let Some(full) = working_source.as_mut() {
                    full.put_pixel(x, y, *pixel);
                }
                left[i] = 0;
            }
        }
    }

    if let Some(report) = options.progress {
        report(1.0);
    }
    Some(out)
}

fn fill_options<'a>(
    source: Option<&'a RgbaImage>,
    progress: Option<ProgressFn<'a>>,
) -> FillOptions<'a> {
    FillOptions {
        sampling: Sampling::Auto,
        color_adaptation: ColorAdaptation::Default,
        source,
        progress,
        ..FillOptions::default()
    }
}

/// Hole thickness in pixels: twice the largest distance from a hole pixel to the nearest non-hole
/// pixel.
fn hole_thickness(hole: &[u8], width: u32, bounds: super::Bounds) -> u32 {
    let (bw, bh) = (bounds.width as usize, bounds.height as usize);
    let mut inside = vec![false; bw * bh];
    for y in 0..bh {
        let row = (bounds.y as usize + y) * width as usize + bounds.x as usize;
        for x in 0..bw {
            inside[y * bw + x] = hole[row + x] > 0;
        }
    }
    let deepest = chamfer_distance(bw, bh, &inside, true)
        .into_iter()
        .max()
        .unwrap_or(0);
    (2 * deepest).div_ceil(CHAMFER_STRAIGHT).max(1)
}
