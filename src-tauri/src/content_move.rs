//! Content-aware move: the selection moves to a new place and content-aware fill
//! ([`crate::inpaint`]) hides the seams.
//!
//! At the new place the middle of the selection is copied as is, while a band along the
//! selection edge is resynthesized from the new surroundings. With [`MoveMode::Move`] the
//! vacated area is filled from its surroundings; with [`MoveMode::Extend`] it stays. The object
//! can be rotated, flipped and scaled on the way ([`Placement`]).

use crate::inpaint::{
    self, ColorAdaptation, FillOptions, ProgressFn, Sampling, content_aware_fill_with,
};
use image::RgbaImage;

/// Smaller determinants make the placement degenerate: the object would collapse into a line.
const MIN_DETERMINANT: f64 = 1e-6;

/// Affine map of a document point, `x' = a·x + c·y + e`, `y' = b·x + d·y + f`, in the
/// `CanvasRenderingContext2D.transform` order `[a, b, c, d, e, f]`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement([f64; 6]);

impl Placement {
    /// Pure whole-pixel translation; the object is copied bit for bit.
    pub fn translation(dx: i32, dy: i32) -> Self {
        Self([1.0, 0.0, 0.0, 1.0, f64::from(dx), f64::from(dy)])
    }

    /// `None` if the matrix is not invertible or has non-finite values.
    pub fn new(matrix: [f64; 6]) -> Option<Self> {
        let [a, b, c, d, ..] = matrix;
        let determinant = a * d - b * c;
        (matrix.iter().all(|value| value.is_finite()) && determinant.abs() >= MIN_DETERMINANT)
            .then_some(Self(matrix))
    }

    fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        let [a, b, c, d, e, f] = self.0;
        (a * x + c * y + e, b * x + d * y + f)
    }

    fn inverse(&self) -> Self {
        let [a, b, c, d, e, f] = self.0;
        let determinant = a * d - b * c;
        let (ia, ib, ic, id) = (
            d / determinant,
            -b / determinant,
            -c / determinant,
            a / determinant,
        );
        Self([ia, ib, ic, id, -(ia * e + ic * f), -(ib * e + id * f)])
    }

    fn is_identity(&self) -> bool {
        self.0 == [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
    }
}

/// Rectangle in document pixels; may extend past the frame.
#[derive(Clone, Copy, Debug)]
struct Rect {
    x: i64,
    y: i64,
    width: i64,
    height: i64,
}

/// Maps new-place pixels back to the old place via the inverse placement on pixel centers.
struct Source<'a> {
    inverse: Placement,
    image: &'a RgbaImage,
    selection: &'a [u8],
}

impl Source<'_> {
    fn point(&self, x: u32, y: u32) -> (f64, f64) {
        let (sx, sy) = self.inverse.apply(f64::from(x) + 0.5, f64::from(y) + 0.5);
        (sx - 0.5, sy - 0.5)
    }

    /// Nearest old-place pixel, if inside the frame.
    fn nearest(&self, x: u32, y: u32) -> Option<(u32, u32)> {
        let (sx, sy) = self.point(x, y);
        let (sx, sy) = (sx.round(), sy.round());
        let (width, height) = self.image.dimensions();
        ((0.0..f64::from(width)).contains(&sx) && (0.0..f64::from(height)).contains(&sy))
            .then_some((sx as u32, sy as u32))
    }

    /// Whether the moved selection covers `(x, y)`, decided by the nearest pixel.
    fn landed(&self, x: u32, y: u32) -> bool {
        self.nearest(x, y).is_some_and(|(sx, sy)| {
            self.selection[(u64::from(sy) * u64::from(self.image.width()) + u64::from(sx)) as usize]
                > 0
        })
    }

    /// Color of the moved pixel: exact for integral points, else alpha-premultiplied bilinear.
    fn color(&self, x: u32, y: u32) -> [u8; 4] {
        let (sx, sy) = self.point(x, y);
        let (width, height) = self.image.dimensions();
        if sx.fract() == 0.0
            && sy.fract() == 0.0
            && (0.0..f64::from(width)).contains(&sx)
            && (0.0..f64::from(height)).contains(&sy)
        {
            return self.image.get_pixel(sx as u32, sy as u32).0;
        }
        let (fx, fy) = (sx - sx.floor(), sy - sy.floor());
        let clamp_x = |value: f64| value.clamp(0.0, f64::from(width - 1)) as u32;
        let clamp_y = |value: f64| value.clamp(0.0, f64::from(height - 1)) as u32;
        let (x0, x1) = (clamp_x(sx.floor()), clamp_x(sx.floor() + 1.0));
        let (y0, y1) = (clamp_y(sy.floor()), clamp_y(sy.floor() + 1.0));
        let taps = [
            (x0, y0, (1.0 - fx) * (1.0 - fy)),
            (x1, y0, fx * (1.0 - fy)),
            (x0, y1, (1.0 - fx) * fy),
            (x1, y1, fx * fy),
        ];
        let mut sum = [0.0f64; 4];
        for (tap_x, tap_y, weight) in taps {
            let pixel = self.image.get_pixel(tap_x, tap_y).0;
            let alpha = f64::from(pixel[3]) * weight;
            for c in 0..3 {
                sum[c] += f64::from(pixel[c]) * alpha;
            }
            sum[3] += alpha;
        }
        if sum[3] <= 0.0 {
            return [0; 4];
        }
        let channel = |value: f64| value.round().clamp(0.0, 255.0) as u8;
        [
            channel(sum[0] / sum[3]),
            channel(sum[1] / sum[3]),
            channel(sum[2] / sum[3]),
            channel(sum[3]),
        ]
    }
}

/// What remains at the old place.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MoveMode {
    /// The object leaves and its place is filled from the surroundings.
    #[default]
    Move,
    /// The object is copied; the old place is untouched.
    Extend,
}

/// Move settings.
pub struct MoveOptions<'a> {
    pub placement: Placement,
    pub mode: MoveMode,
    /// "Structure", [`STRUCTURE_RANGE`]; lower values widen the edge band.
    pub structure: u8,
    /// "Color", [`COLOR_RANGE`]: how much the middle adapts to the new surroundings.
    pub color: u8,
    /// Progress and cancellation, as in [`FillOptions::progress`].
    pub progress: Option<ProgressFn<'a>>,
}

pub const STRUCTURE_RANGE: std::ops::RangeInclusive<u8> = 1..=7;
pub const COLOR_RANGE: std::ops::RangeInclusive<u8> = 0..=10;

/// Width of the ring around the selection used to compare old and new surroundings.
const RING: u32 = 6;

/// Largest channel-shift spread that still counts as a brightness change, not a hue change.
const BRIGHTNESS_AGREEMENT: f32 = 8.0;

/// Progress share for band resynthesis; the rest goes to filling the old place.
const BAND_SHARE: f32 = 0.4;

/// Band width for a "Structure" value and the selection's shorter side. Photoshop gives identical
/// results for 3 to 7; the band widens at 2 and 1, where the object itself is resynthesized.
pub fn band_width(structure: u8, min_side: u32) -> u32 {
    let side = min_side as f32;
    let width = match structure {
        0 | 1 => (side * 0.3).max(12.0),
        2 => (side * 0.18).max(9.0),
        _ => 6.0,
    };
    (width.round() as u32).min(128)
}

/// RGB correction of the middle for "Color" `color`: none up to 5, then a growing share of a
/// brightness change between mean ring colors `before` and `after`; hue changes never apply.
pub fn middle_shift(color: u8, before: [f32; 3], after: [f32; 3]) -> [f32; 3] {
    let weight = f32::from(color.min(10).saturating_sub(5)) / 5.0;
    let shift: [f32; 3] = std::array::from_fn(|c| after[c] - before[c]);
    let lowest = shift.iter().copied().fold(f32::INFINITY, f32::min);
    let highest = shift.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    if weight == 0.0 || highest - lowest > BRIGHTNESS_AGREEMENT {
        return [0.0; 3];
    }
    shift.map(|value| value * weight)
}

/// Color adaptation of the edge band; "None" is never used since the band smooths the seam.
fn band_adaptation(color: u8) -> ColorAdaptation {
    match color {
        0..=3 => ColorAdaptation::Default,
        4..=7 => ColorAdaptation::High,
        _ => ColorAdaptation::VeryHigh,
    }
}

/// Frame rectangle in which the move masks are computed.
#[derive(Clone, Copy)]
struct Grid {
    x: i64,
    y: i64,
    width: usize,
    height: usize,
}

impl Grid {
    /// `rect` grown by `margin` and clipped to the frame.
    fn around(rect: Rect, margin: u32, width: u32, height: u32) -> Self {
        let margin = i64::from(margin);
        let x0 = (rect.x - margin).clamp(0, i64::from(width));
        let y0 = (rect.y - margin).clamp(0, i64::from(height));
        let x1 = (rect.x + rect.width + margin).clamp(x0, i64::from(width));
        let y1 = (rect.y + rect.height + margin).clamp(y0, i64::from(height));
        Self {
            x: x0,
            y: y0,
            width: (x1 - x0) as usize,
            height: (y1 - y0) as usize,
        }
    }

    fn cells(&self) -> impl Iterator<Item = (usize, u32, u32)> + '_ {
        (0..self.height).flat_map(move |row| {
            (0..self.width).map(move |column| {
                (
                    row * self.width + column,
                    (self.x + column as i64) as u32,
                    (self.y + row as i64) as u32,
                )
            })
        })
    }
}

/// Summed-area table of grid marks: the marked count in any rectangle in O(1).
struct Counts {
    sum: Vec<u32>,
    stride: usize,
    width: usize,
    height: usize,
}

impl Counts {
    fn new(width: usize, height: usize, marks: &[bool]) -> Self {
        let stride = width + 1;
        let mut sum = vec![0u32; stride * (height + 1)];
        for y in 0..height {
            let mut row = 0;
            for x in 0..width {
                row += u32::from(marks[y * width + x]);
                sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + row;
            }
        }
        Self {
            sum,
            stride,
            width,
            height,
        }
    }

    /// Marked count and cell count in the square of `radius` around a cell, clipped to the grid.
    fn around(&self, index: usize, radius: usize) -> (u32, usize) {
        let (x, y) = (index % self.width, index / self.width);
        let (x0, x1) = (x.saturating_sub(radius), (x + radius + 1).min(self.width));
        let (y0, y1) = (y.saturating_sub(radius), (y + radius + 1).min(self.height));
        let marked = self.sum[y1 * self.stride + x1] + self.sum[y0 * self.stride + x0]
            - self.sum[y0 * self.stride + x1]
            - self.sum[y1 * self.stride + x0];
        (marked, (x1 - x0) * (y1 - y0))
    }
}

/// Maps a stage's 0..1 progress onto its slice of the whole scale.
fn stage<'a>(
    progress: Option<ProgressFn<'a>>,
    from: f32,
    to: f32,
) -> impl Fn(f32) -> bool + Send + Sync + 'a {
    move |share| progress.is_none_or(|report| report(from + (to - from) * share))
}

/// Fills `hole` (one byte per frame pixel) without samples from `forbidden`. Samples come from
/// the usual window around the hole.
fn fill_avoiding(
    image: &RgbaImage,
    hole: &[u8],
    forbidden: impl Fn(usize) -> bool,
    color_adaptation: ColorAdaptation,
    progress: ProgressFn<'_>,
) -> Option<RgbaImage> {
    let (width, height) = image.dimensions();
    let Some(bounds) = inpaint::mask_bounds(hole, width, height) else {
        return Some(image.clone());
    };
    let window = inpaint::sampling_square(bounds, width, height);
    let mut allowed = vec![0u8; hole.len()];
    for y in window.y..window.y + window.height {
        for x in window.x..window.x + window.width {
            let index = (y * width + x) as usize;
            if !forbidden(index) {
                allowed[index] = 255;
            }
        }
    }
    content_aware_fill_with(
        image,
        hole,
        &FillOptions {
            sampling: Sampling::Region(&allowed),
            color_adaptation,
            progress: Some(progress),
            ..FillOptions::default()
        },
    )
}

/// [`middle_shift`] from the [`RING`] around the moved content against the old surroundings.
fn surroundings_shift(
    source: &Source<'_>,
    grid: &Grid,
    landed: &[bool],
    counts: &Counts,
    color: u8,
) -> [f32; 3] {
    let mut before = [0.0f64; 3];
    let mut after = [0.0f64; 3];
    let mut ring = 0u32;
    for (index, x, y) in grid.cells() {
        if landed[index] || counts.around(index, RING as usize).0 == 0 {
            continue;
        }
        let Some((sx, sy)) = source.nearest(x, y) else {
            continue;
        };
        let old = source.image.get_pixel(sx, sy).0;
        let new = source.image.get_pixel(x, y).0;
        for c in 0..3 {
            before[c] += f64::from(old[c]);
            after[c] += f64::from(new[c]);
        }
        ring += 1;
    }
    if ring == 0 {
        return [0.0; 3];
    }
    let mean = |sum: [f64; 3]| sum.map(|value| (value / f64::from(ring)) as f32);
    middle_shift(color, mean(before), mean(after))
}

/// Bounding box of the selected `area` after placement.
fn placed_rect(area: inpaint::Bounds, placement: &Placement) -> Rect {
    let (left, top) = (f64::from(area.x), f64::from(area.y));
    let (right, bottom) = (left + f64::from(area.width), top + f64::from(area.height));
    let corners = [(left, top), (right, top), (right, bottom), (left, bottom)]
        .map(|(x, y)| placement.apply(x, y));
    let xs = corners.map(|corner| corner.0);
    let ys = corners.map(|corner| corner.1);
    let lowest = |values: [f64; 4]| values.into_iter().fold(f64::INFINITY, f64::min);
    let highest = |values: [f64; 4]| values.into_iter().fold(f64::NEG_INFINITY, f64::max);
    let x = lowest(xs).floor() as i64;
    let y = lowest(ys).floor() as i64;
    Rect {
        x,
        y,
        width: highest(xs).ceil() as i64 - x,
        height: highest(ys).ceil() as i64 - y,
    }
}

/// Moves the selection (coverage bytes, above zero selected) by `options.placement`. Neither fill
/// samples the other place, or a ghost appears. `None` if cancelled via [`MoveOptions::progress`].
pub fn content_aware_move(
    image: &RgbaImage,
    selection: &[u8],
    options: &MoveOptions<'_>,
) -> Option<RgbaImage> {
    let (width, height) = image.dimensions();
    let Some(area) = inpaint::mask_bounds(selection, width, height) else {
        return Some(image.clone());
    };
    if options.placement.is_identity() {
        return Some(image.clone());
    }
    let source = Source {
        inverse: options.placement.inverse(),
        image,
        selection,
    };

    let placed = placed_rect(area, &options.placement);
    let min_side = placed
        .width
        .min(placed.height)
        .clamp(0, i64::from(u32::MAX)) as u32;
    let band = band_width(options.structure, min_side);
    let grid = Grid::around(placed, band.max(RING) + 1, width, height);
    let landed: Vec<bool> = grid.cells().map(|(_, x, y)| source.landed(x, y)).collect();
    let counts = Counts::new(grid.width, grid.height, &landed);
    let shift = surroundings_shift(&source, &grid, &landed, &counts, options.color);

    let mut out = image.clone();
    let mut band_hole = vec![0u8; selection.len()];
    for (index, x, y) in grid.cells() {
        if !landed[index] {
            continue;
        }
        let (marked, cells) = counts.around(index, band as usize);
        if marked as usize != cells {
            band_hole[(y * width + x) as usize] = 255;
        }
        let color = source.color(x, y);
        let pixel = std::array::from_fn(|c| match shift.get(c) {
            Some(offset) => (f32::from(color[c]) + offset).round().clamp(0.0, 255.0) as u8,
            None => color[c],
        });
        out.put_pixel(x, y, image::Rgba(pixel));
    }

    let band_end = match options.mode {
        MoveMode::Move => BAND_SHARE,
        MoveMode::Extend => 1.0,
    };
    let band_progress = stage(options.progress, 0.0, band_end);
    out = fill_avoiding(
        &out,
        &band_hole,
        |index| selection[index] > 0,
        band_adaptation(options.color),
        &band_progress,
    )?;

    if options.mode == MoveMode::Move {
        let landed_at = |index: usize| {
            let index = index as u64;
            let (x, y) = (index % u64::from(width), index / u64::from(width));
            source.landed(x as u32, y as u32)
        };
        let mut old_hole = vec![0u8; selection.len()];
        for y in area.y..area.y + area.height {
            for x in area.x..area.x + area.width {
                let index = (y * width + x) as usize;
                if selection[index] > 0 && !landed_at(index) {
                    old_hole[index] = 255;
                }
            }
        }
        let hole_progress = stage(options.progress, band_end, 1.0);
        out = fill_avoiding(
            &out,
            &old_hole,
            landed_at,
            ColorAdaptation::Default,
            &hole_progress,
        )?;
    }
    Some(out)
}
