//! Sample mosaic for rotation adaptation and scale.
//!
//! The sampling window is extended with rotated and scaled copies of itself, stacked in a column
//! to its right with gaps that cannot be sampled. The PatchMatch hot loop does not know about the
//! copies. A [`Piece`] maps a copy point to a window point; usability is inherited from the source
//! pixel.

use super::{Plane, RotationAdaptation, bilinear_taps};
use rayon::prelude::*;

/// Largest mosaic area; at about 50 bytes per pixel a fill takes about 430 MiB. Larger mosaics
/// are solved at a reduced working level ([`excess`]).
pub(super) const MAX_MOSAIC_PIXELS: usize = 1 << 23;

/// Border around each piece that repeats its edge, to avoid a false gradient at the copy boundary.
/// 16 pixels keep pieces separate up to the fifth pyramid level.
const MARGIN: usize = 16;

/// Pieces start at multiples of this so each halving lands a copy exactly on coarse-level pixels.
const ALIGN: usize = 2 * MARGIN;

const SCALES: [f32; 2] = [0.8, 1.25];

/// Maps a mosaic point to a window point: `window = linear · point + offset`.
#[derive(Clone, Copy, Debug)]
pub(super) struct Affine {
    pub(super) linear: [[f32; 2]; 2],
    pub(super) offset: [f32; 2],
}

impl Affine {
    const IDENTITY: Self = Self {
        linear: [[1.0, 0.0], [0.0, 1.0]],
        offset: [0.0, 0.0],
    };

    pub(super) fn apply(self, x: f32, y: f32) -> [f32; 2] {
        [
            self.linear[0][0] * x + self.linear[0][1] * y + self.offset[0],
            self.linear[1][0] * x + self.linear[1][1] * y + self.offset[1],
        ]
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Piece {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
    pub(super) to_window: Affine,
}

impl Piece {
    fn contains(&self, x: usize, y: usize) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width && y < self.y + self.height
    }
}

/// Mosaic layout. The first piece is the window itself in the top-left corner.
pub(super) struct Mosaic {
    pieces: Vec<Piece>,
}

impl Mosaic {
    fn single(width: usize, height: usize) -> Self {
        Self {
            pieces: vec![Piece {
                x: 0,
                y: 0,
                width,
                height,
                to_window: Affine::IDENTITY,
            }],
        }
    }

    /// Piece containing the pixel, or `None` for a gap.
    pub(super) fn piece_at(&self, x: usize, y: usize) -> Option<&Piece> {
        self.pieces.iter().find(|piece| piece.contains(x, y))
    }
}

/// Copies requested by the settings as (angle in degrees, scale).
fn copies(rotation: RotationAdaptation, scale: bool) -> Vec<(f32, f32)> {
    let angles: &[f32] = match rotation {
        RotationAdaptation::None => &[],
        RotationAdaptation::Low => &[-10.0, 10.0],
        RotationAdaptation::Medium => &[-20.0, 20.0],
        RotationAdaptation::High => &[-35.0, 35.0],
        RotationAdaptation::Full => &[90.0, 180.0, 270.0],
    };
    let mut copies: Vec<(f32, f32)> = angles.iter().map(|&angle| (angle, 1.0)).collect();
    if scale {
        copies.extend(SCALES.iter().map(|&factor| (0.0, factor)));
    }
    copies
}

/// Sine and cosine snapped to integers within rounding error, so a 90° turn reads one pixel
/// instead of blending four.
fn rotation(angle: f32) -> (f32, f32) {
    let snap = |value: f32| {
        let whole = value.round();
        if (value - whole).abs() < 1e-6 {
            whole
        } else {
            value
        }
    };
    let (sin, cos) = (-angle.to_radians()).sin_cos();
    (snap(sin), snap(cos))
}

fn copy_size(width: usize, height: usize, angle: f32, factor: f32) -> (usize, usize) {
    let (sin, cos) = rotation(angle);
    let (scaled_width, scaled_height) = (width as f32 * factor, height as f32 * factor);
    let copy_width = (scaled_width * cos.abs() + scaled_height * sin.abs()).round() as usize;
    let copy_height = (scaled_width * sin.abs() + scaled_height * cos.abs()).round() as usize;
    (copy_width.max(1), copy_height.max(1))
}

/// Maps a copy with top-left corner `origin` into the window, rotating and scaling about the
/// centers of the copy and the window.
fn copy_to_window(
    window: (usize, usize),
    size: (usize, usize),
    origin: (usize, usize),
    angle: f32,
    factor: f32,
) -> Affine {
    let (sin, cos) = rotation(angle);
    let linear = [[cos / factor, -sin / factor], [sin / factor, cos / factor]];
    let window_center = [(window.0 as f32 - 1.0) * 0.5, (window.1 as f32 - 1.0) * 0.5];
    let copy_center = [
        origin.0 as f32 + (size.0 as f32 - 1.0) * 0.5,
        origin.1 as f32 + (size.1 as f32 - 1.0) * 0.5,
    ];
    let offset = [
        window_center[0] - linear[0][0] * copy_center[0] - linear[0][1] * copy_center[1],
        window_center[1] - linear[1][0] * copy_center[0] - linear[1][1] * copy_center[1],
    ];
    Affine { linear, offset }
}

fn aligned(value: usize) -> usize {
    value.div_ceil(ALIGN) * ALIGN
}

struct Layout {
    origins: Vec<(usize, usize)>,
    width: usize,
    height: usize,
}

fn copy_sizes(window: (usize, usize), copies: &[(f32, f32)]) -> Vec<(usize, usize)> {
    copies
        .iter()
        .map(|&(angle, factor)| copy_size(window.0, window.1, angle, factor))
        .collect()
}

/// How many times the mosaic of `window` exceeds [`MAX_MOSAIC_PIXELS`]; `None` if it fits or no
/// copies are requested.
pub(super) fn excess(
    window: (usize, usize),
    rotation: RotationAdaptation,
    scale: bool,
) -> Option<f64> {
    let copies = copies(rotation, scale);
    if copies.is_empty() {
        return None;
    }
    let Some(layout) = layout(window, &copy_sizes(window, &copies)) else {
        return Some(f64::INFINITY);
    };
    let area = layout.width * layout.height;
    (area > MAX_MOSAIC_PIXELS).then(|| area as f64 / MAX_MOSAIC_PIXELS as f64)
}

/// Lays out the copies; `None` if the mosaic area overflows `usize`.
fn layout(window: (usize, usize), sizes: &[(usize, usize)]) -> Option<Layout> {
    let column = aligned(window.0.checked_add(2 * MARGIN)?);
    let mut origins = Vec::with_capacity(sizes.len());
    let mut top = 0usize;
    let mut bottom = window.1;
    let mut right = window.0;
    for &(width, height) in sizes {
        origins.push((column, top));
        let end = top.checked_add(height)?;
        bottom = bottom.max(end);
        right = right.max(column.checked_add(width)?);
        top = aligned(end.checked_add(2 * MARGIN)?);
    }
    right.checked_mul(bottom).map(|_| Layout {
        origins,
        width: right,
        height: bottom,
    })
}

/// Builds the mosaic from the window and the requested copies. Returns the window unchanged
/// without copies or when the mosaic exceeds [`MAX_MOSAIC_PIXELS`].
pub(super) fn assemble(
    window: Plane,
    rotation: RotationAdaptation,
    scale: bool,
) -> (Plane, Mosaic) {
    let size = (window.width, window.height);
    let copies = copies(rotation, scale);
    let sizes = copy_sizes(size, &copies);
    let Some(Layout {
        origins,
        width,
        height,
    }) = (!copies.is_empty())
        .then(|| layout(size, &sizes))
        .flatten()
        .filter(|layout| layout.width * layout.height <= MAX_MOSAIC_PIXELS)
    else {
        return (window, Mosaic::single(size.0, size.1));
    };

    let mut mosaic = Mosaic::single(size.0, size.1);
    for ((&(angle, factor), &copy), &origin) in copies.iter().zip(&sizes).zip(&origins) {
        mosaic.pieces.push(Piece {
            x: origin.0,
            y: origin.1,
            width: copy.0,
            height: copy.1,
            to_window: copy_to_window(size, copy, origin, angle, factor),
        });
    }

    let mut color = vec![0.0f32; width * height * 4];
    let mut hole = vec![false; width * height];
    let mut usable = vec![false; width * height];
    color
        .par_chunks_exact_mut(width * 4)
        .zip(hole.par_chunks_exact_mut(width))
        .zip(usable.par_chunks_exact_mut(width))
        .enumerate()
        .for_each(|(y, ((color_row, hole_row), usable_row))| {
            for (index, piece) in mosaic.pieces.iter().enumerate() {
                let top = piece.y.saturating_sub(MARGIN);
                if y < top || y >= piece.y + piece.height + MARGIN {
                    continue;
                }
                let left = piece.x.saturating_sub(MARGIN);
                let right = (piece.x + piece.width + MARGIN).min(width);
                for x in left..right {
                    let inside = piece.contains(x, y);
                    let [window_x, window_y] = piece.to_window.apply(x as f32, y as f32);
                    let (sample, own) = sample_window(&window, window_x, window_y);
                    color_row[x * 4..x * 4 + 4].copy_from_slice(&sample);
                    if inside && index == 0 {
                        let at = y * size.0 + x;
                        hole_row[x] = window.hole[at];
                        usable_row[x] = window.usable[at];
                    } else {
                        usable_row[x] = inside && own;
                    }
                }
            }
        });

    (
        Plane {
            width,
            height,
            color,
            hole,
            usable,
        },
        mosaic,
    )
}

/// Window color at a point and whether it is usable. A point outside the window is clamped to
/// its edge and is usable only if it is inside and all blended pixels are usable.
fn sample_window(window: &Plane, x: f32, y: f32) -> ([f32; 4], bool) {
    let last_x = (window.width - 1) as f32;
    let last_y = (window.height - 1) as f32;
    let within = (0.0..=last_x).contains(&x) && (0.0..=last_y).contains(&y);
    let Some(taps) = bilinear_taps(
        x.clamp(0.0, last_x),
        y.clamp(0.0, last_y),
        window.width,
        window.height,
    ) else {
        return ([0.0; 4], false);
    };
    let mut colour = [0.0f32; 4];
    let mut usable = within;
    for (index, weight) in taps {
        if weight <= 0.0 {
            continue;
        }
        usable &= window.usable[index];
        for (slot, value) in colour
            .iter_mut()
            .zip(&window.color[index * 4..index * 4 + 4])
        {
            *slot += value * weight;
        }
    }
    (colour, usable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_maps_back_onto_the_window() {
        let window = (40usize, 30usize);
        for (angle, factor) in [(90.0, 1.0), (180.0, 1.0), (270.0, 1.0), (0.0, 1.25)] {
            let size = copy_size(window.0, window.1, angle, factor);
            let origin = (64, 32);
            let map = copy_to_window(window, size, origin, angle, factor);
            let corners = [
                map.apply(origin.0 as f32, origin.1 as f32),
                map.apply(
                    (origin.0 + size.0 - 1) as f32,
                    (origin.1 + size.1 - 1) as f32,
                ),
            ];
            for [x, y] in corners {
                assert!(
                    (-0.5..=window.0 as f32 - 0.5).contains(&x)
                        && (-0.5..=window.1 as f32 - 0.5).contains(&y),
                    "angle {angle}°, scale {factor}: a corner of the copy left the window ({x}, {y})"
                );
            }
        }

        let size = copy_size(window.0, window.1, 180.0, 1.0);
        let map = copy_to_window(window, size, (0, 0), 180.0, 1.0);
        assert_eq!(map.apply(0.0, 0.0), [39.0, 29.0]);
        assert_eq!(map.apply(39.0, 29.0), [0.0, 0.0]);
    }

    /// A narrow, long window rotated by 90° stretches the mosaic into a square as wide as the
    /// window is long.
    #[test]
    fn a_mosaic_over_the_budget_is_not_built() {
        let (width, height) = (8usize, 70_000usize);
        let window = Plane {
            width,
            height,
            color: vec![0.0; width * height * 4],
            hole: vec![false; width * height],
            usable: vec![true; width * height],
        };
        let (plane, mosaic) = assemble(window, RotationAdaptation::Full, false);
        assert_eq!((plane.width, plane.height), (width, height));
        assert_eq!(mosaic.pieces.len(), 1);
    }

    #[test]
    fn a_copy_inherits_what_may_be_sampled() {
        let (width, height) = (24usize, 24usize);
        let usable: Vec<bool> = (0..width * height).map(|i| i % width < 12).collect();
        let window = Plane {
            width,
            height,
            color: vec![0.0; width * height * 4],
            hole: vec![false; width * height],
            usable: usable.clone(),
        };
        let (plane, mosaic) = assemble(window, RotationAdaptation::Full, false);
        assert_eq!(mosaic.pieces.len(), 4);

        for y in 0..plane.height {
            for x in 0..plane.width {
                if !plane.usable[y * plane.width + x] {
                    continue;
                }
                let piece = mosaic.piece_at(x, y);
                assert!(
                    piece.is_some(),
                    "the usable pixel ({x}, {y}) lies in the gap"
                );
                let Some(piece) = piece else { continue };
                let [wx, wy] = piece.to_window.apply(x as f32, y as f32);
                let (wx, wy) = (wx.round() as usize, wy.round() as usize);
                assert!(
                    usable[wy * width + wx],
                    "pixel ({x}, {y}) is usable but its preimage ({wx}, {wy}) is not"
                );
            }
        }
    }
}
