//! Content-aware fill.
//!
//! The hole is completed from pieces of the image itself: PatchMatch (Barnes et al., 2009) with
//! voting over overlapping patches (Wexler et al., 2007).
//!
//! Each pyramid level runs E-M. E: for every hole patch, find a similar one among known pixels
//! (propagating finds to neighbours plus random probes). M: rebuild each hole pixel from the best
//! few patches covering it.
//!
//! Without a pyramid, a large hole fills with repeated fine texture. The hole size sets the depth
//! ([`plan_pyramid`]); the coarsest level starts by closing the hole in rings from its edges
//! ([`seed_coarsest`]), and each next level starts from the previous level's upscaled
//! correspondences ([`solve`]).

mod auto_area;
mod mosaic;
mod remove;

pub use remove::{RemoveOptions, removal_hole, remove_object};

use image::{Rgba, RgbaImage};
use rayon::prelude::*;
use std::sync::LazyLock;

/// Patch side. Odd, so a patch has a center pixel.
const PATCH: usize = 7;
const RADIUS: usize = PATCH / 2;

/// Largest level side; cost grows quadratically and the result is interpolated back.
const MAX_WORK_SIDE: u32 = 1600;

/// The pyramid stops when the hole spans about this many patches; deeper, texture blurs away.
const COARSEST_HOLE_PATCHES: usize = 4;

/// Same for a thin hole (wire, hair), counted by thickness.
const COARSEST_THIN_PATCHES: usize = 2;

/// A hole is thin if its thickness is at most this fraction of its length.
const THIN_RATIO: usize = 4;

/// Minimum level size in patches on the shorter side.
const MIN_LEVEL_PATCHES: usize = 3;

/// Levels with a hole wider than this only refine upscaled correspondences (one search pass, one
/// vote); full E-M costs seconds there.
const REFINE_ONLY_EXTENT: usize = 192;

/// sRGB 0..=255 to linear light 0..=255.
static SRGB_TO_LINEAR: LazyLock<[f32; 256]> = LazyLock::new(|| {
    let mut table = [0.0f32; 256];
    for (value, slot) in table.iter_mut().enumerate() {
        let c = value as f32 / 255.0;
        let linear = if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        };
        *slot = linear * 255.0;
    }
    table
});

/// Interpolates between table nodes; truncation would darken hole features.
fn to_linear(channel: f32) -> f32 {
    let channel = channel.clamp(0.0, 255.0);
    let low = (channel as usize).min(254);
    let fraction = channel - low as f32;
    SRGB_TO_LINEAR[low] + (SRGB_TO_LINEAR[low + 1] - SRGB_TO_LINEAR[low]) * fraction
}

/// Pixel features: YCoCg in linear light premultiplied by alpha, then alpha 0..=255.
fn colour_features(rgba: [f32; 4]) -> [f32; 4] {
    let a = (rgba[3] / 255.0).clamp(0.0, 1.0);
    let r = to_linear(rgba[0]) * a;
    let g = to_linear(rgba[1]) * a;
    let b = to_linear(rgba[2]) * a;
    [
        0.25 * r + 0.5 * g + 0.25 * b,
        0.5 * r - 0.5 * b,
        -0.25 * r + 0.5 * g - 0.25 * b,
        a * 255.0,
    ]
}

/// E-M iterations at the coarsest level; each finer level halves them, down to
/// [`MIN_ITERATIONS`].
const COARSEST_ITERATIONS: usize = 10;
const MIN_ITERATIONS: usize = 3;

/// Numbers per pixel in patch comparison: luma, two chroma, two gradient components, alpha.
const FEATURES: usize = 6;

/// Weights of chroma, gradient and alpha in the patch distance. The gradient keeps long
/// same-brightness edges (a horizon) intact.
const CHROMA_WEIGHT: f32 = 0.25;
const GRADIENT_WEIGHT: f32 = 0.5;
const ALPHA_WEIGHT: f32 = 0.15;

/// Best patches that rebuild a pixel.
const VOTE_CANDIDATES: usize = 8;

/// Voting softness per stage, as a share of the median error; tightens to keep texture sharp.
const VOTE_TEMPERATURE: [f32; 3] = [0.5, 0.35, 0.2];

/// Trust in invented content per stage; early patches rely mostly on known pixels.
const TRUST_SCHEDULE: [f32; 3] = [0.35, 0.6, 1.0];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Pixels of a level before features are computed.
struct Plane {
    width: usize,
    height: usize,
    /// RGBA, four numbers per pixel, channels 0..=255.
    color: Vec<f32>,
    hole: Vec<bool>,
    /// Whether the pixel may serve as a source: not a hole and allowed by the sampling area.
    usable: Vec<bool>,
}

struct Level {
    width: usize,
    height: usize,
    /// Part of the level holding the window, from the top-left. Mosaic copies ([`mosaic`]) beyond
    /// it are sources only.
    frame_width: usize,
    frame_height: usize,
    /// RGBA, four numbers per pixel, channels 0..=255.
    color: Vec<f32>,
    /// Features for patch comparison: [`FEATURES`] numbers per pixel.
    features: Vec<f32>,
    /// Weight of a hole pixel in patch comparison; known pixels weigh one.
    trust: f32,
    hole: Vec<bool>,
    /// Whether the pixel may serve as a source: not a hole and allowed by the sampling area.
    usable: Vec<bool>,
    /// Indices of hole pixels and of pixels whose gradient depends on the hole; only their
    /// features change between iterations.
    dirty_color: Vec<u32>,
    dirty_gradient: Vec<u32>,
}

impl Level {
    fn new(plane: Plane, (frame_width, frame_height): (usize, usize)) -> Self {
        let Plane {
            width,
            height,
            color,
            hole,
            usable,
        } = plane;
        let mut dirty_color = Vec::new();
        let mut dirty_gradient = Vec::new();
        for y in 0..frame_height {
            for x in 0..frame_width {
                let i = y * width + x;
                if hole[i] {
                    dirty_color.push(i as u32);
                }
                // At an edge the central difference reads the pixel itself, hence eight neighbours.
                let touches = (y.saturating_sub(1)..=(y + 1).min(height - 1)).any(|ny| {
                    (x.saturating_sub(1)..=(x + 1).min(width - 1)).any(|nx| hole[ny * width + nx])
                });
                if touches {
                    dirty_gradient.push(i as u32);
                }
            }
        }

        Self {
            width,
            height,
            frame_width,
            frame_height,
            color,
            features: Vec::new(),
            trust: 1.0,
            hole,
            usable,
            dirty_color,
            dirty_gradient,
        }
    }

    /// Allocates features only while the level is solved: 24 of 42 bytes per pixel.
    fn prepare_features(&mut self) {
        self.features = vec![0.0; self.width * self.height * FEATURES];
        self.rebuild_features();
    }

    /// Recomputes all features, in parallel by rows.
    fn rebuild_features(&mut self) {
        let width = self.width;
        let height = self.height;
        self.features
            .par_chunks_exact_mut(FEATURES)
            .zip(self.color.par_chunks_exact(4))
            .for_each(|(features, colour)| {
                let [luma, co, cg, alpha] =
                    colour_features([colour[0], colour[1], colour[2], colour[3]]);
                features[0] = luma;
                features[1] = co;
                features[2] = cg;
                features[5] = alpha;
            });
        let luma: Vec<f32> = self
            .features
            .par_chunks_exact(FEATURES)
            .map(|features| features[0])
            .collect();
        self.features
            .par_chunks_exact_mut(width * FEATURES)
            .enumerate()
            .for_each(|(y, row)| {
                let up = &luma[y.saturating_sub(1) * width..][..width];
                let middle = &luma[y * width..][..width];
                let down = &luma[(y + 1).min(height - 1) * width..][..width];
                for (x, features) in row.as_chunks_mut::<FEATURES>().0.iter_mut().enumerate() {
                    let left = middle[x.saturating_sub(1)];
                    let right = middle[(x + 1).min(width - 1)];
                    features[3] = (right - left) * 0.5;
                    features[4] = (down[x] - up[x]) * 0.5;
                }
            });
    }

    /// Recomputes features after the hole's colors changed.
    fn refresh_hole_features(&mut self) {
        for k in 0..self.dirty_color.len() {
            self.rebuild_color_features(self.dirty_color[k] as usize);
        }
        for k in 0..self.dirty_gradient.len() {
            self.rebuild_gradient_features(self.dirty_gradient[k] as usize);
        }
    }

    fn rebuild_color_features(&mut self, i: usize) {
        let c = i * 4;
        let [luma, co, cg, alpha] = colour_features([
            self.color[c],
            self.color[c + 1],
            self.color[c + 2],
            self.color[c + 3],
        ]);
        let f = i * FEATURES;
        self.features[f] = luma;
        self.features[f + 1] = co;
        self.features[f + 2] = cg;
        self.features[f + 5] = alpha;
    }

    /// Luma gradient by central difference.
    fn rebuild_gradient_features(&mut self, i: usize) {
        let x = i % self.width;
        let y = i / self.width;
        let left = self.luma(x.saturating_sub(1), y);
        let right = self.luma((x + 1).min(self.width - 1), y);
        let up = self.luma(x, y.saturating_sub(1));
        let down = self.luma(x, (y + 1).min(self.height - 1));

        let f = i * FEATURES;
        self.features[f + 3] = (right - left) * 0.5;
        self.features[f + 4] = (down - up) * 0.5;
    }

    fn luma(&self, x: usize, y: usize) -> f32 {
        self.features[self.index(x, y) * FEATURES]
    }

    fn set_trust(&mut self, trust: f32) {
        self.trust = trust;
    }

    /// Pixel weight in patch comparison, see [`Level::trust`].
    fn weight(&self, i: usize) -> f32 {
        if self.hole[i] { self.trust } else { 1.0 }
    }

    fn index(&self, x: usize, y: usize) -> usize {
        y * self.width + x
    }

    fn pixel(&self, x: usize, y: usize) -> [f32; 4] {
        let i = self.index(x, y) * 4;
        [
            self.color[i],
            self.color[i + 1],
            self.color[i + 2],
            self.color[i + 3],
        ]
    }

    /// Summed-area table of marked pixels: the count in any rectangle in O(1).
    fn prefix(&self, mark: impl Fn(usize) -> bool) -> Prefix {
        let stride = self.width + 1;
        let mut sum = vec![0u32; stride * (self.height + 1)];
        for y in 0..self.height {
            let mut row = 0;
            for x in 0..self.width {
                if mark(self.index(x, y)) {
                    row += 1;
                }
                sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + row;
            }
        }
        Prefix { sum, stride }
    }
}

/// Summed-area table over a level, see [`Level::prefix`].
struct Prefix {
    sum: Vec<u32>,
    stride: usize,
}

impl Prefix {
    /// Marked pixels in the `width` by `height` rectangle with top-left corner (x, y).
    fn count(&self, x: usize, y: usize, width: usize, height: usize) -> u32 {
        let (right, bottom) = (x + width, y + height);
        self.sum[bottom * self.stride + right] + self.sum[y * self.stride + x]
            - self.sum[y * self.stride + right]
            - self.sum[bottom * self.stride + x]
    }
}

/// Bounds of the non-zero mask values. `None` if there is nothing to fill.
pub fn mask_bounds(mask: &[u8], width: u32, height: u32) -> Option<Bounds> {
    let (mut min_x, mut min_y) = (width, height);
    let (mut max_x, mut max_y) = (0i64, 0i64);

    for y in 0..height {
        for x in 0..width {
            if mask[(y * width + x) as usize] == 0 {
                continue;
            }
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x as i64);
            max_y = max_y.max(y as i64);
        }
    }

    if max_x < min_x as i64 || max_y < min_y as i64 {
        return None;
    }
    Some(Bounds {
        x: min_x,
        y: min_y,
        width: (max_x as u32 - min_x) + 1,
        height: (max_y as u32 - min_y) + 1,
    })
}

/// Where the fill may take samples from.
#[derive(Clone, Copy, Debug, Default)]
pub enum Sampling<'a> {
    /// A window around the selection.
    #[default]
    Nearby,
    /// The window restricted to areas similar to the hole's surroundings (`auto_area`); the whole
    /// window if less than two holes' worth is similar.
    Auto,
    /// The whole layer.
    WholeLayer,
    /// Only where allowed: one byte per pixel, zero forbids. The window still covers the hole.
    Region(&'a [u8]),
}

impl Sampling<'_> {
    /// Whether this pixel may be taken as a source.
    fn allows(self, index: usize) -> bool {
        match self {
            Self::Nearby | Self::Auto | Self::WholeLayer => true,
            Self::Region(region) => region.get(index).is_some_and(|&value| value > 0),
        }
    }
}

/// How much the fill adapts the patch color to the surroundings, by a smooth low-frequency
/// surface over the hole (`adapt_colors`); the level sets its number of terms.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ColorAdaptation {
    /// No adaptation: pieces land exactly as taken.
    None,
    /// Constant offset.
    #[default]
    Default,
    /// Offset and tilt.
    High,
    /// Offset, tilt and curvature.
    VeryHigh,
}

/// Sample rotation, like "Rotation Adaptation" in Photoshop. Each level adds rotated copies
/// ([`mosaic`]): `Low`, `Medium`, `High` are ±10°, ±20°, ±35°; `Full` is 90°, 180°, 270°.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RotationAdaptation {
    #[default]
    None,
    Low,
    Medium,
    High,
    Full,
}

/// Progress: the share done, from zero to one. Returning `false` stops the fill, and
/// [`content_aware_fill_with`] then returns `None`.
pub type ProgressFn<'a> = &'a (dyn Fn(f32) -> bool + Send + Sync);

/// Fill settings.
pub struct FillOptions<'a> {
    /// Where to take samples from.
    pub sampling: Sampling<'a>,
    /// Longest side of the search level; larger windows are solved reduced.
    pub max_work_side: u32,
    /// How much to adapt the patch color to the surroundings.
    pub color_adaptation: ColorAdaptation,
    /// Also search horizontally mirrored samples (the search takes about a third longer).
    pub mirror: bool,
    /// Also search rotated samples.
    pub rotation: RotationAdaptation,
    /// Also search samples at scales 0.8 and 1.25, for perspective.
    pub scale: bool,
    /// Pixel source when it is not the layer itself (a flattened document). Ignored if the size
    /// differs.
    pub source: Option<&'a RgbaImage>,
    /// Receives progress and reports cancellation.
    pub progress: Option<ProgressFn<'a>>,
}

impl Default for FillOptions<'_> {
    fn default() -> Self {
        Self {
            sampling: Sampling::Nearby,
            max_work_side: MAX_WORK_SIDE,
            color_adaptation: ColorAdaptation::default(),
            mirror: false,
            rotation: RotationAdaptation::None,
            scale: false,
            source: None,
            progress: None,
        }
    }
}

/// The user stopped the work.
struct Cancelled;

/// Progress counter in units of level area times iterations, since levels differ in cost.
struct Work<'a> {
    report: Option<ProgressFn<'a>>,
    done: f64,
    total: f64,
}

impl Work<'_> {
    /// Records completed work and checks for cancellation.
    fn advance(&mut self, units: f64) -> Result<(), Cancelled> {
        self.done += units;
        let Some(report) = self.report else {
            return Ok(());
        };
        let share = if self.total > 0.0 {
            (self.done / self.total).clamp(0.0, 1.0) as f32
        } else {
            0.0
        };
        if report(share) {
            Ok(())
        } else {
            Err(Cancelled)
        }
    }

    /// Records that the work is over, including steps after the last level.
    fn finished(&self) {
        if let Some(report) = self.report {
            report(1.0);
        }
    }
}

/// Work window: by default a square of side `4·√(max(w, 50)·max(h, 50))` around the hole,
/// shifted inwards at frame edges (matches Photoshop 25.4).
fn work_window(bounds: Bounds, width: u32, height: u32, sampling: Sampling<'_>) -> Bounds {
    let nearby = sampling_square(bounds, width, height);

    match sampling {
        Sampling::Nearby | Sampling::Auto => nearby,
        Sampling::WholeLayer => Bounds {
            x: 0,
            y: 0,
            width,
            height,
        },
        // An empty allowed area falls back to the regular window; the fill could not run otherwise.
        Sampling::Region(region) => match mask_bounds(region, width, height) {
            Some(area) => bounding_both(nearby, area),
            None => nearby,
        },
    }
}

/// Default square sampling window, see [`work_window`]; a longer hole stays inside whole.
pub fn sampling_square(bounds: Bounds, width: u32, height: u32) -> Bounds {
    let hole_width = f64::from(bounds.width.max(50));
    let hole_height = f64::from(bounds.height.max(50));
    let side = (4.0 * (hole_width * hole_height).sqrt()).round() as u64;
    let span = |start: u32, extent: u32, limit: u32| -> (u32, u32) {
        let side = side.max(u64::from(extent));
        if side >= u64::from(limit) {
            return (0, limit);
        }
        let doubled_center = 2 * u64::from(start) + u64::from(extent);
        let first = doubled_center.saturating_sub(side) / 2;
        let first = first.min(u64::from(limit) - side);
        (first as u32, side as u32)
    };
    let (x, window_width) = span(bounds.x, bounds.width, width);
    let (y, window_height) = span(bounds.y, bounds.height, height);
    Bounds {
        x,
        y,
        width: window_width,
        height: window_height,
    }
}

/// Smallest rectangle covering both.
fn bounding_both(a: Bounds, b: Bounds) -> Bounds {
    let x = a.x.min(b.x);
    let y = a.y.min(b.y);
    let right = (a.x + a.width).max(b.x + b.width);
    let bottom = (a.y + a.height).max(b.y + b.height);
    Bounds {
        x,
        y,
        width: right - x,
        height: bottom - y,
    }
}

/// Fills the mask area from the rest of the image. The mask is one byte per pixel: 0 untouched,
/// 255 filled, between blended.
pub fn content_aware_fill(image: &RgbaImage, mask: &[u8]) -> RgbaImage {
    content_aware_fill_with(image, mask, &FillOptions::default()).unwrap_or_else(|| image.clone())
}

/// [`content_aware_fill`] with the full set of options. `None` if the work was cancelled through
/// [`FillOptions::progress`].
pub fn content_aware_fill_with(
    image: &RgbaImage,
    mask: &[u8],
    options: &FillOptions<'_>,
) -> Option<RgbaImage> {
    let width = image.width();
    let height = image.height();
    let mut out = image.clone();

    // A source on a foreign grid is worse than falling back to the layer itself.
    let source = match options.source {
        Some(other) if other.width() == width && other.height() == height => other,
        _ => image,
    };

    let Some(bounds) = mask_bounds(mask, width, height) else {
        return Some(out);
    };
    let window = work_window(bounds, width, height, options.sampling);
    let automatic;
    let sampling = match options.sampling {
        Sampling::Auto => match auto_area::auto_area(source, mask, window) {
            Some(area) => {
                automatic = area;
                Sampling::Region(&automatic)
            }
            None => Sampling::Nearby,
        },
        other => other,
    };

    let (scale, level_w, level_h) = work_level(window, options);

    let sampled = sample_window(source, mask, sampling, window, level_w, level_h);
    if !sampled.hole.iter().any(|&h| h) {
        return Some(out);
    }
    if sampled.hole.iter().all(|&h| h) {
        return Some(out);
    }
    let (plane, mosaic) = mosaic::assemble(sampled, options.rotation, options.scale);
    let mut solved = Level::new(plane, (level_w, level_h));

    let mut work = Work {
        report: options.progress,
        done: 0.0,
        total: estimate_work(&solved),
    };
    let solution = solve(&mut solved, options.mirror, &mut work).ok()?;

    // Kept apart from blending: color adaptation needs the fill unaffected by mask softness.
    let area = (bounds.width * bounds.height) as usize;
    let mut fill = vec![0.0f32; area * 4];

    // A stretched reduced copy would be blurry, so the result is built from the original pixels.
    match solution {
        Some(solution) if scale < 1.0 => synthesize_native(
            source,
            mask,
            sampling,
            &Reduced {
                level: &solved,
                solution: &solution,
                mosaic: &mosaic,
                window,
                scale,
            },
            bounds,
            &mut fill,
        ),
        _ => synthesize_from_level(&solved, window, scale, mask, width, bounds, &mut fill),
    }

    adapt_colors(source, mask, bounds, &mut fill, options.color_adaptation);

    for y in 0..bounds.height {
        for x in 0..bounds.width {
            let gx = bounds.x + x;
            let gy = bounds.y + y;
            let weight = mask[(gy * width + gx) as usize] as f32 / 255.0;
            if weight <= 0.0 {
                continue;
            }

            let i = (y * bounds.width + x) as usize * 4;
            let original = image.get_pixel(gx, gy).0;
            let filled = [fill[i], fill[i + 1], fill[i + 2], fill[i + 3]];
            out.put_pixel(gx, gy, Rgba(blend_straight(original, filled, weight)));
        }
    }

    work.finished();
    Some(out)
}

/// `original` replaced by `fill` with `weight` in straight alpha. Each color counts by its share of
/// the resulting alpha, so a transparent side adds none of its color.
fn blend_straight(original: [u8; 4], fill: [f32; 4], weight: f32) -> [u8; 4] {
    let original = original.map(f32::from);
    let mix = |from: f32, to: f32, share: f32| {
        (from + (to - from) * share).round().clamp(0.0, 255.0) as u8
    };
    let alpha = original[3] + (fill[3] - original[3]) * weight;
    let opaque = original[3] >= 255.0 && fill[3].round() >= 255.0;
    // The division would shift rounding of opaque pixels, whose share is the weight itself.
    let share = if opaque || alpha <= 0.0 {
        weight
    } else {
        fill[3] * weight / alpha
    };
    [
        mix(original[0], fill[0], share),
        mix(original[1], fill[1], share),
        mix(original[2], fill[2], share),
        mix(original[3], fill[3], weight),
    ]
}

const MIN_WORK_SIDE: u32 = PATCH as u32 * 4;

/// Scale and size of the fine level; shrinks until the mosaic fits [`mosaic::MAX_MOSAIC_PIXELS`]
/// (detail still comes from native pixels, see [`synthesize_native`]).
fn work_level(window: Bounds, options: &FillOptions<'_>) -> (f32, usize, usize) {
    let side = window.width.max(window.height);
    let mut limit = options.max_work_side.max(MIN_WORK_SIDE);
    loop {
        let scale = if side > limit {
            limit as f32 / side as f32
        } else {
            1.0
        };
        let level_w = ((window.width as f32 * scale).round() as usize).max(1);
        let level_h = ((window.height as f32 * scale).round() as usize).max(1);
        let current = side.min(limit);
        let Some(excess) = mosaic::excess((level_w, level_h), options.rotation, options.scale)
        else {
            return (scale, level_w, level_h);
        };
        if current <= MIN_WORK_SIDE {
            return (scale, level_w, level_h);
        }
        let shrunk = (f64::from(current) / excess.sqrt()) as u32;
        limit = shrunk.clamp(MIN_WORK_SIDE, current - 1);
    }
}

/// Cost of the fill in abstract units, scaled from the window plan to the whole mosaic.
fn estimate_work(level: &Level) -> f64 {
    let Some(shape) = HoleShape::of(level) else {
        return 0.0;
    };
    let plan = plan_pyramid(level.frame_width, level.frame_height, shape);
    let total: f64 = plan
        .iter()
        .map(|planned| (planned.width * planned.height) as f64 * planned.schedule.iterations as f64)
        .sum();
    let mosaic = (level.width * level.height) as f64
        / (level.frame_width * level.frame_height).max(1) as f64;
    // Allowance for the rebuild at native resolution and color adaptation.
    total * mosaic * 1.15
}

/// Hole size that decides the pyramid depth.
#[derive(Clone, Copy)]
struct HoleShape {
    /// Long side of the bounding box, or the thickness for a thin hole.
    extent: usize,
    thin: bool,
}

impl HoleShape {
    /// `None` if the level has no hole.
    fn of(level: &Level) -> Option<Self> {
        let (mut x0, mut y0, mut x1, mut y1) = (level.width, level.height, 0, 0);
        for &index in &level.dirty_color {
            let (x, y) = (index as usize % level.width, index as usize / level.width);
            (x0, y0) = (x0.min(x), y0.min(y));
            (x1, y1) = (x1.max(x + 1), y1.max(y + 1));
        }
        if x1 <= x0 || y1 <= y0 {
            return None;
        }
        let length = (x1 - x0).max(y1 - y0);
        let thickness = hole_thickness(level, (x0, y0, x1, y1));
        let thin = thickness.saturating_mul(THIN_RATIO) <= length;
        Some(Self {
            extent: if thin { thickness } else { length },
            thin,
        })
    }
}

/// Hole thickness: twice the largest distance from a hole pixel to the nearest non-hole one;
/// beyond the level edge there is no hole.
fn hole_thickness(level: &Level, (x0, y0, x1, y1): (usize, usize, usize, usize)) -> usize {
    let width = x1 - x0;
    let height = y1 - y0;
    let mut inside = vec![false; width * height];
    for y in 0..height {
        for x in 0..width {
            inside[y * width + x] = level.hole[level.index(x0 + x, y0 + y)];
        }
    }
    let deepest = chamfer_distance(width, height, &inside, true)
        .into_iter()
        .max()
        .unwrap_or(0);
    (2 * deepest).div_ceil(CHAMFER_STRAIGHT) as usize
}

/// Chamfer distance step for a straight and a diagonal move, in thirds of a pixel.
const CHAMFER_STRAIGHT: u32 = 3;
const CHAMFER_DIAGONAL: u32 = 4;

/// 3-4 chamfer distance (thirds of a pixel) from each `inside` point to the nearest outside one;
/// `edge_is_outside` treats the area past the grid as outside.
fn chamfer_distance(
    width: usize,
    height: usize,
    inside: &[bool],
    edge_is_outside: bool,
) -> Vec<u32> {
    const FAR: u32 = u32::MAX / 4;
    let edge = if edge_is_outside { 0 } else { FAR };
    let mut distance: Vec<u32> = inside
        .iter()
        .map(|&within| if within { FAR } else { 0 })
        .collect();
    let at = |distance: &[u32], x: i64, y: i64| -> u32 {
        if x < 0 || y < 0 || x as usize >= width || y as usize >= height {
            edge
        } else {
            distance[y as usize * width + x as usize]
        }
    };
    let forward = [
        (-1, 0, CHAMFER_STRAIGHT),
        (0, -1, CHAMFER_STRAIGHT),
        (-1, -1, CHAMFER_DIAGONAL),
        (1, -1, CHAMFER_DIAGONAL),
    ];
    for y in 0..height as i64 {
        for x in 0..width as i64 {
            let i = y as usize * width + x as usize;
            for (dx, dy, step) in forward {
                distance[i] = distance[i].min(at(&distance, x + dx, y + dy).saturating_add(step));
            }
        }
    }
    for y in (0..height as i64).rev() {
        for x in (0..width as i64).rev() {
            let i = y as usize * width + x as usize;
            for (dx, dy, step) in forward {
                distance[i] = distance[i].min(at(&distance, x - dx, y - dy).saturating_add(step));
            }
        }
    }
    distance
}

/// How a level is solved.
#[derive(Clone, Copy)]
struct Schedule {
    iterations: usize,
    /// Coarsest level: starts from scratch, not from upscaled correspondences.
    coarsest: bool,
    /// Only refine upscaled correspondences, see [`REFINE_ONLY_EXTENT`].
    refine_only: bool,
}

/// A planned pyramid level.
struct Planned {
    width: usize,
    height: usize,
    schedule: Schedule,
}

/// Pyramid levels from the original to the coarsest.
fn plan_pyramid(width: usize, height: usize, shape: HoleShape) -> Vec<Planned> {
    let stop = PATCH
        * if shape.thin {
            COARSEST_THIN_PATCHES
        } else {
            COARSEST_HOLE_PATCHES
        };
    let smallest = PATCH * MIN_LEVEL_PATCHES;
    let mut sizes = vec![(width, height, shape.extent)];
    while let Some(&(w, h, extent)) = sizes.last()
        && extent > stop
        && w / 2 >= smallest
        && h / 2 >= smallest
    {
        sizes.push((w / 2, h / 2, extent.div_ceil(2)));
    }

    let depth = sizes.len();
    sizes
        .into_iter()
        .enumerate()
        .map(|(index, (width, height, extent))| {
            let from_coarsest = depth - 1 - index;
            let coarsest = from_coarsest == 0;
            let refine_only = !coarsest && extent > REFINE_ONLY_EXTENT;
            let iterations = if refine_only {
                1
            } else {
                (COARSEST_ITERATIONS >> from_coarsest).max(MIN_ITERATIONS)
            };
            Planned {
                width,
                height,
                schedule: Schedule {
                    iterations,
                    coarsest,
                    refine_only,
                },
            }
        })
        .collect()
}

/// Fill stretched from the level: used when the level is at native resolution or no
/// correspondences were found and only edge closing remains.
fn synthesize_from_level(
    level: &Level,
    window: Bounds,
    scale: f32,
    mask: &[u8],
    width: u32,
    bounds: Bounds,
    fill: &mut [f32],
) {
    for y in 0..bounds.height {
        for x in 0..bounds.width {
            let gx = bounds.x + x;
            let gy = bounds.y + y;
            if mask[(gy * width + gx) as usize] == 0 {
                continue;
            }
            let sx = ((gx - window.x) as f32 * scale).min(level.width as f32 - 1.0);
            let sy = ((gy - window.y) as f32 * scale).min(level.height as f32 - 1.0);
            let value = sample_bilinear(level, sx, sy);
            let i = (y * bounds.width + x) as usize * 4;
            fill[i..i + 4].copy_from_slice(&value);
        }
    }
}

/// Expands the mask by `radius` pixels (octagonal neighbourhood maximum, so soft edges stay soft)
/// to keep the object's antialiased rim out of the samples.
pub fn expand_mask(mask: &[u8], width: u32, height: u32, radius: u32) -> Vec<u8> {
    let mut current = mask.to_vec();
    if radius == 0 || width == 0 || height == 0 {
        return current;
    }

    // Beyond `bounds + radius` the result is zero.
    let Some(bounds) = mask_bounds(mask, width, height) else {
        return current;
    };
    let x0 = bounds.x.saturating_sub(radius) as usize;
    let y0 = bounds.y.saturating_sub(radius) as usize;
    let x1 = (bounds.x + bounds.width + radius).min(width) as usize;
    let y1 = (bounds.y + bounds.height + radius).min(height) as usize;

    let stride = width as usize;
    // A copy, not zeros: rows outside the window are never rewritten, and the buffers are swapped.
    let mut next = current.clone();
    for step in 0..radius {
        let cross = step % 2 == 0;
        next[y0 * stride..y1 * stride]
            .par_chunks_exact_mut(stride)
            .enumerate()
            .for_each(|(offset, row)| {
                let y = y0 + offset;
                for x in x0..x1 {
                    let mut best = current[y * stride + x];
                    for dy in -1i64..=1 {
                        for dx in -1i64..=1 {
                            if cross && dx != 0 && dy != 0 {
                                continue;
                            }
                            let nx = x as i64 + dx;
                            let ny = y as i64 + dy;
                            if nx < 0 || ny < 0 || nx >= width as i64 || ny >= height as i64 {
                                continue;
                            }
                            best = best.max(current[ny as usize * stride + nx as usize]);
                        }
                    }
                    row[x] = best;
                }
            });
        std::mem::swap(&mut current, &mut next);
    }
    current
}

/// Correction terms per level: constant, tilt, curvature.
const ADAPTATION_TERMS: [usize; 3] = [1, 3, 6];

const MAX_TERMS: usize = 6;

/// Required edge samples per unknown.
const SAMPLES_PER_TERM: usize = 40;

/// Samples farther than this many spreads from the fit lose weight (a dark object may cross the
/// edge).
const ADAPTATION_OUTLIER: f32 = 2.5;

/// Outlier-rejection passes.
const ADAPTATION_REWEIGHTS: usize = 2;

/// Converts a median absolute deviation to σ of a normal distribution.
const MEDIAN_TO_SIGMA: f32 = 1.4826;

/// Diagonal regularization for nearly degenerate edges.
const ADAPTATION_RIDGE: f32 = 1e-3;

/// Per-channel correction limit.
const ADAPTATION_LIMIT: f32 = 96.0;

/// Fits the patch color with one smooth surface (terms from [`ColorAdaptation`]) to the seam jump
/// along the whole perimeter, in sRGB where seams are visible.
fn adapt_colors(
    source: &RgbaImage,
    mask: &[u8],
    bounds: Bounds,
    fill: &mut [f32],
    adaptation: ColorAdaptation,
) {
    let terms = match adaptation {
        ColorAdaptation::None => return,
        ColorAdaptation::Default => ADAPTATION_TERMS[0],
        ColorAdaptation::High => ADAPTATION_TERMS[1],
        ColorAdaptation::VeryHigh => ADAPTATION_TERMS[2],
    };

    let samples = collect_seam(source, mask, bounds, fill);
    // Too few samples fall back to a simpler surface.
    let mut terms = terms;
    while terms > 1 && samples.len() < terms * SAMPLES_PER_TERM {
        terms = ADAPTATION_TERMS
            .iter()
            .copied()
            .filter(|&fewer| fewer < terms)
            .max()
            .unwrap_or(1);
    }
    if samples.len() < SAMPLES_PER_TERM {
        return;
    }

    let Some(surface) = fit_seam(&samples, terms) else {
        return;
    };

    let half = Half::of(bounds);
    for y in 0..bounds.height {
        for x in 0..bounds.width {
            let gx = bounds.x + x;
            let gy = bounds.y + y;
            if mask[(gy * source.width() + gx) as usize] == 0 {
                continue;
            }
            let basis = seam_basis(half.at_x(gx), half.at_y(gy));
            let i = (y * bounds.width + x) as usize * 4;
            for (channel, coefficients) in surface.iter().enumerate() {
                let shift: f32 = (0..terms).map(|t| coefficients[t] * basis[t]).sum();
                let shift = shift.clamp(-ADAPTATION_LIMIT, ADAPTATION_LIMIT);
                fill[i + channel] = (fill[i + channel] + shift).clamp(0.0, 255.0);
            }
        }
    }
}

/// Maps hole coordinates to -1..1 to keep quadratic terms within `f32` precision.
#[derive(Clone, Copy)]
struct Half {
    center_x: f32,
    center_y: f32,
    half_x: f32,
    half_y: f32,
}

impl Half {
    fn of(bounds: Bounds) -> Self {
        Self {
            center_x: bounds.x as f32 + bounds.width as f32 * 0.5,
            center_y: bounds.y as f32 + bounds.height as f32 * 0.5,
            half_x: (bounds.width as f32 * 0.5).max(1.0),
            half_y: (bounds.height as f32 * 0.5).max(1.0),
        }
    }

    fn at_x(self, x: u32) -> f32 {
        (x as f32 - self.center_x) / self.half_x
    }

    fn at_y(self, y: u32) -> f32 {
        (y as f32 - self.center_y) / self.half_y
    }
}

/// Jump measured at the hole edge: where, how large per channel and with what weight.
struct SeamSample {
    x: f32,
    y: f32,
    jump: [f32; 3],
    weight: f32,
}

/// Surface terms at a point: constant, tilt, curvature.
fn seam_basis(x: f32, y: f32) -> [f32; MAX_TERMS] {
    [1.0, x, y, x * x, x * y, y * y]
}

/// Collects the jump along the whole hole edge.
fn collect_seam(source: &RgbaImage, mask: &[u8], bounds: Bounds, fill: &[f32]) -> Vec<SeamSample> {
    let width = source.width();
    let height = source.height();
    let half = Half::of(bounds);
    let mut samples = Vec::new();

    for y in 0..bounds.height {
        for x in 0..bounds.width {
            let gx = bounds.x + x;
            let gy = bounds.y + y;
            if mask[(gy * width + gx) as usize] == 0 {
                continue;
            }

            let i = (y * bounds.width + x) as usize * 4;
            let inside = (fill[i + 3] / 255.0).clamp(0.0, 1.0);
            if inside <= 0.01 {
                continue;
            }

            let mut jump = [0.0f32; 3];
            let mut weight = 0.0f32;
            for (dx, dy) in [(-1i64, 0i64), (1, 0), (0, -1), (0, 1)] {
                let nx = gx as i64 + dx;
                let ny = gy as i64 + dy;
                if nx < 0 || ny < 0 || nx >= width as i64 || ny >= height as i64 {
                    continue;
                }
                if mask[ny as usize * width as usize + nx as usize] > 0 {
                    continue;
                }
                let neighbour = source.get_pixel(nx as u32, ny as u32).0;
                // Color is arbitrary under zero alpha.
                let share = inside * (neighbour[3] as f32 / 255.0);
                if share <= 0.01 {
                    continue;
                }
                for (channel, slot) in jump.iter_mut().enumerate() {
                    *slot += (neighbour[channel] as f32 - fill[i + channel]) * share;
                }
                weight += share;
            }
            if weight <= 0.0 {
                continue;
            }
            for slot in jump.iter_mut() {
                *slot /= weight;
            }
            samples.push(SeamSample {
                x: half.at_x(gx),
                y: half.at_y(gy),
                jump,
                weight,
            });
        }
    }

    samples
}

/// Fits a surface to the edge samples; [`ADAPTATION_REWEIGHTS`] times, samples beyond
/// [`ADAPTATION_OUTLIER`] spreads lose weight, so one bad stretch of edge does not tint the patch.
fn fit_seam(samples: &[SeamSample], terms: usize) -> Option<[[f32; MAX_TERMS]; 3]> {
    let mut weights: Vec<f32> = samples.iter().map(|s| s.weight).collect();
    let mut surface = solve_seam(samples, &weights, terms)?;

    for _ in 0..ADAPTATION_REWEIGHTS {
        let errors: Vec<f32> = samples
            .iter()
            .map(|sample| worst_error(&surface, sample, terms))
            .collect();
        let Some(spread) = robust_spread(&errors, &weights) else {
            break;
        };

        let mut kept = 0.0f32;
        let mut dropped = false;
        for (&error, weight) in errors.iter().zip(weights.iter_mut()) {
            if *weight <= 0.0 {
                continue;
            }
            if error > ADAPTATION_OUTLIER * spread {
                *weight = 0.0;
                dropped = true;
            } else {
                kept += *weight;
            }
        }
        if !dropped || kept <= 0.0 {
            break;
        }
        match solve_seam(samples, &weights, terms) {
            Some(refined) => surface = refined,
            None => break,
        }
    }

    Some(surface)
}

/// Largest per-channel deviation of a sample from the fitted surface.
fn worst_error(surface: &[[f32; MAX_TERMS]; 3], sample: &SeamSample, terms: usize) -> f32 {
    let basis = seam_basis(sample.x, sample.y);
    surface
        .iter()
        .zip(&sample.jump)
        .map(|(coefficients, &jump)| {
            let predicted: f32 = (0..terms).map(|t| coefficients[t] * basis[t]).sum();
            (jump - predicted).abs()
        })
        .fold(0.0f32, f32::max)
}

/// Residual spread from the median; outliers inflate a mean square.
fn robust_spread(errors: &[f32], weights: &[f32]) -> Option<f32> {
    let mut alive: Vec<f32> = errors
        .iter()
        .zip(weights)
        .filter(|&(_, &weight)| weight > 0.0)
        .map(|(&error, _)| error)
        .collect();
    if alive.is_empty() {
        return None;
    }
    alive.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
    let median = alive[alive.len() / 2];
    let spread = MEDIAN_TO_SIGMA * median;
    if spread > f32::EPSILON {
        Some(spread)
    } else {
        None
    }
}

/// Weighted least squares: normal equations solved by Gaussian elimination for a system of at
/// most 6×6.
fn solve_seam(
    samples: &[SeamSample],
    weights: &[f32],
    terms: usize,
) -> Option<[[f32; MAX_TERMS]; 3]> {
    let mut normal = [[0.0f32; MAX_TERMS]; MAX_TERMS];
    let mut rhs = [[0.0f32; MAX_TERMS]; 3];

    for (sample, &weight) in samples.iter().zip(weights) {
        if weight <= 0.0 {
            continue;
        }
        let basis = seam_basis(sample.x, sample.y);
        for row in 0..terms {
            for column in 0..terms {
                normal[row][column] += weight * basis[row] * basis[column];
            }
            for (column, &jump) in rhs.iter_mut().zip(&sample.jump) {
                column[row] += weight * basis[row] * jump;
            }
        }
    }

    let trace: f32 = (0..terms).map(|t| normal[t][t]).sum();
    if trace <= f32::EPSILON {
        return None;
    }
    let ridge = ADAPTATION_RIDGE * trace / terms as f32;
    for (t, row) in normal.iter_mut().enumerate().take(terms) {
        row[t] += ridge;
    }

    let mut matrix = normal;
    let mut right = rhs;
    for step in 0..terms {
        let mut pivot = step;
        for row in step + 1..terms {
            if matrix[row][step].abs() > matrix[pivot][step].abs() {
                pivot = row;
            }
        }
        if matrix[pivot][step].abs() <= f32::EPSILON {
            return None;
        }
        matrix.swap(step, pivot);
        for column in right.iter_mut() {
            column.swap(step, pivot);
        }

        for row in step + 1..terms {
            let factor = matrix[row][step] / matrix[step][step];
            if factor == 0.0 {
                continue;
            }
            let (upper, lower) = matrix.split_at_mut(row);
            for (target, &source) in lower[0][step..terms]
                .iter_mut()
                .zip(&upper[step][step..terms])
            {
                *target -= factor * source;
            }
            for column in right.iter_mut() {
                column[row] -= factor * column[step];
            }
        }
    }

    let mut surface = [[0.0f32; MAX_TERMS]; 3];
    for (coefficients, known) in surface.iter_mut().zip(&right) {
        for row in (0..terms).rev() {
            let mut value = known[row];
            for column in row + 1..terms {
                value -= matrix[row][column] * coefficients[column];
            }
            coefficients[row] = value / matrix[row][row];
        }
    }
    Some(surface)
}

/// Cuts a window out of the image, averaging it down to the working size.
fn sample_window(
    image: &RgbaImage,
    mask: &[u8],
    sampling: Sampling<'_>,
    window: Bounds,
    level_w: usize,
    level_h: usize,
) -> Plane {
    let mut color = vec![0.0f32; level_w * level_h * 4];
    let mut hole = vec![false; level_w * level_h];
    let mut usable = vec![false; level_w * level_h];

    let step_x = window.width as f32 / level_w as f32;
    let step_y = window.height as f32 / level_h as f32;

    for ly in 0..level_h {
        for lx in 0..level_w {
            let x0 = window.x + (lx as f32 * step_x) as u32;
            let y0 = window.y + (ly as f32 * step_y) as u32;
            let x1 = (window.x + ((lx + 1) as f32 * step_x).ceil() as u32)
                .min(window.x + window.width)
                .max(x0 + 1);
            let y1 = (window.y + ((ly + 1) as f32 * step_y).ceil() as u32)
                .min(window.y + window.height)
                .max(y0 + 1);

            let mut acc = [0.0f32; 4];
            let mut count = 0.0f32;
            let mut any_hole = false;
            let mut all_allowed = true;
            for y in y0..y1 {
                for x in x0..x1 {
                    let source = (y * image.width() + x) as usize;
                    if mask[source] > 0 {
                        any_hole = true;
                    }
                    if !sampling.allows(source) {
                        all_allowed = false;
                    }
                    let p = image.get_pixel(x, y).0;
                    for (channel, value) in acc.iter_mut().zip(p.iter()) {
                        *channel += *value as f32;
                    }
                    count += 1.0;
                }
            }

            let i = ly * level_w + lx;
            hole[i] = any_hole;
            usable[i] = !any_hole && all_allowed;
            for (slot, value) in color[i * 4..i * 4 + 4].iter_mut().zip(acc.iter()) {
                *slot = value / count;
            }
        }
    }

    Plane {
        width: level_w,
        height: level_h,
        color,
        hole,
        usable,
    }
}

/// Pixels that bilinearly blend point `(x, y)` of a grid `width` wide, with their weights; `None`
/// if the point is outside the grid.
fn bilinear_taps(x: f32, y: f32, width: usize, height: usize) -> Option<[(usize, f32); 4]> {
    let (last_x, last_y) = (width.checked_sub(1)?, height.checked_sub(1)?);
    if !(x >= 0.0 && y >= 0.0 && x <= last_x as f32 && y <= last_y as f32) {
        return None;
    }
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(last_x), (y0 + 1).min(last_y));
    let (fx, fy) = (x - x0 as f32, y - y0 as f32);
    Some([
        (y0 * width + x0, (1.0 - fx) * (1.0 - fy)),
        (y0 * width + x1, fx * (1.0 - fy)),
        (y1 * width + x0, (1.0 - fx) * fy),
        (y1 * width + x1, fx * fy),
    ])
}

fn sample_bilinear(level: &Level, x: f32, y: f32) -> [f32; 4] {
    let x0 = x.floor().max(0.0) as usize;
    let y0 = y.floor().max(0.0) as usize;
    let x1 = (x0 + 1).min(level.width - 1);
    let y1 = (y0 + 1).min(level.height - 1);
    let fx = x - x0 as f32;
    let fy = y - y0 as f32;

    let p00 = level.pixel(x0, y0);
    let p10 = level.pixel(x1, y0);
    let p01 = level.pixel(x0, y1);
    let p11 = level.pixel(x1, y1);

    let mut out = [0.0f32; 4];
    for (c, channel) in out.iter_mut().enumerate() {
        let top = p00[c] + (p10[c] - p00[c]) * fx;
        let bottom = p01[c] + (p11[c] - p01[c]) * fx;
        *channel = top + (bottom - top) * fy;
    }
    out
}

/// Halves the level. A pixel is a hole if any parent is, a source only if all four parents are
/// usable. A pixel half inside the mosaic margin is kept so edge holes on odd sides survive.
fn downscale(level: &Level) -> Level {
    let width = (level.width / 2).max(1);
    let height = (level.height / 2).max(1);
    let mut color = vec![0.0f32; width * height * 4];
    let mut hole = vec![false; width * height];
    let mut usable = vec![false; width * height];

    color
        .par_chunks_exact_mut(width * 4)
        .zip(hole.par_chunks_exact_mut(width))
        .zip(usable.par_chunks_exact_mut(width))
        .enumerate()
        .for_each(|(y, ((color_row, hole_row), usable_row))| {
            for x in 0..width {
                let mut acc = [0.0f32; 4];
                let mut count = 0.0f32;
                let mut any_hole = false;
                let mut all_usable = true;
                for dy in 0..2 {
                    for dx in 0..2 {
                        let sx = (x * 2 + dx).min(level.width - 1);
                        let sy = (y * 2 + dy).min(level.height - 1);
                        let p = level.pixel(sx, sy);
                        let parent = level.index(sx, sy);
                        if level.hole[parent] {
                            any_hole = true;
                        }
                        if !level.usable[parent] {
                            all_usable = false;
                        }
                        for (channel, value) in acc.iter_mut().zip(p.iter()) {
                            *channel += *value;
                        }
                        count += 1.0;
                    }
                }
                hole_row[x] = any_hole;
                usable_row[x] = all_usable;
                for (slot, value) in color_row[x * 4..x * 4 + 4].iter_mut().zip(acc.iter()) {
                    *slot = value / count;
                }
            }
        });

    let frame = (
        level.frame_width.div_ceil(2).min(width),
        level.frame_height.div_ceil(2).min(height),
    );
    Level::new(
        Plane {
            width,
            height,
            color,
            hole,
            usable,
        },
        frame,
    )
}

/// Carries the coarse solution into the fine hole and recomputes its features; known pixels stay.
fn upscale_into(coarse: &Level, fine: &mut Level) {
    let sx = coarse.width as f32 / fine.width as f32;
    let sy = coarse.height as f32 / fine.height as f32;

    for y in 0..fine.height {
        for x in 0..fine.width {
            let i = fine.index(x, y);
            if !fine.hole[i] {
                continue;
            }
            let value = sample_bilinear(
                coarse,
                ((x as f32 + 0.5) * sx - 0.5).max(0.0),
                ((y as f32 + 0.5) * sy - 0.5).max(0.0),
            );
            for (slot, channel) in fine.color[i * 4..i * 4 + 4].iter_mut().zip(value.iter()) {
                *slot = *channel;
            }
        }
    }

    fine.refresh_hole_features();
}

/// First approximation at the coarsest level: [`onion_peel`], else [`grow_from_the_edges`]. A
/// flat mean start would converge to a uniform solution (sky instead of a horizon).
fn seed_coarsest(level: &mut Level, mirror: bool) {
    let mut acc = [0.0f32; 4];
    let mut count = 0.0f32;
    let frame = (0..level.frame_height)
        .flat_map(|y| (0..level.frame_width).map(move |x| (x, y)))
        .map(|(x, y)| y * level.width + x);
    for i in frame {
        if level.hole[i] {
            continue;
        }
        for (channel, value) in acc.iter_mut().zip(level.color[i * 4..i * 4 + 4].iter()) {
            *channel += *value;
        }
        count += 1.0;
    }
    if count == 0.0 {
        return;
    }
    for channel in acc.iter_mut() {
        *channel /= count;
    }
    for i in 0..level.hole.len() {
        if !level.hole[i] {
            continue;
        }
        for (slot, value) in level.color[i * 4..i * 4 + 4].iter_mut().zip(acc.iter()) {
            *slot = *value;
        }
    }

    level.rebuild_features();
    if !onion_peel(level, mirror) {
        grow_from_the_edges(level);
    }
    level.rebuild_features();
}

/// Comparisons [`onion_peel`] affords; beyond it the sources are thinned.
const PEEL_BUDGET: usize = 1 << 26;

/// Closes the hole in rings: each pixel copies the center of the best-matching source patch
/// (thinned to [`PEEL_BUDGET`]). `false` if the level has no whole source patch.
fn onion_peel(level: &mut Level, mirror: bool) -> bool {
    if level.frame_width < PATCH || level.frame_height < PATCH {
        return false;
    }
    let map = SourceMap::build(level);
    let sources = map.list();
    if sources.is_empty() {
        return false;
    }
    let holes = level.dirty_color.len().max(1);
    let stride = (holes.saturating_mul(sources.len()))
        .div_ceil(PEEL_BUDGET)
        .max(1);
    let sampled: Vec<(usize, usize)> = sources
        .iter()
        .step_by(stride)
        .map(|&index| map.position(index))
        .collect();

    let width = level.width;
    let height = level.height;
    let radius = RADIUS as i64;
    let mut known: Vec<bool> = (0..width * height)
        .map(|i| !level.hole[i] && i % width < level.frame_width && i / width < level.frame_height)
        .collect();
    // Center of the source a hole pixel was taken from, and whether that source is mirrored.
    let mut took: Vec<Option<(usize, bool)>> = vec![None; width * height];
    let mut pending = level.dirty_color.clone();

    loop {
        let front: Vec<usize> = pending
            .iter()
            .map(|&index| index as usize)
            .filter(|&index| {
                let (x, y) = ((index % width) as i64, (index / width) as i64);
                (-1..=1).any(|dy| {
                    (-1..=1).any(|dx| {
                        let (nx, ny) = (x + dx, y + dy);
                        nx >= 0
                            && ny >= 0
                            && (nx as usize) < width
                            && (ny as usize) < height
                            && known[ny as usize * width + nx as usize]
                    })
                })
            })
            .collect();
        if front.is_empty() {
            break;
        }

        let snapshot = &*level;
        let (known_now, took_now) = (&known, &took);
        let chosen: Vec<(usize, Option<(usize, bool)>)> = front
            .par_iter()
            .map(|&index| {
                let (x, y) = ((index % width) as i64, (index / width) as i64);
                let mut offsets: Vec<(i64, i64)> = Vec::with_capacity(PATCH * PATCH);
                for dy in -radius..=radius {
                    for dx in -radius..=radius {
                        let (tx, ty) = (x + dx, y + dy);
                        if tx >= 0
                            && ty >= 0
                            && (tx as usize) < width
                            && (ty as usize) < height
                            && known_now[ty as usize * width + tx as usize]
                        {
                            offsets.push((dx, dy));
                        }
                    }
                }
                let target = |dx: i64, dy: i64| (y + dy) as usize * width + (x + dx) as usize;
                // The center is also compared with direct neighbours, or "grass below, sky center" matches grass.
                let adjacent: Vec<usize> = [(-1i64, 0i64), (1, 0), (0, -1), (0, 1)]
                    .into_iter()
                    .filter(|offset| offsets.contains(offset))
                    .map(|(dx, dy)| target(dx, dy))
                    .collect();

                let mut best = f32::MAX;
                let mut best_source = None;
                let mut consider = |center_x: i64, center_y: i64, mirrored: bool| {
                    if !map.contains(center_x - radius, center_y - radius) {
                        return;
                    }
                    let cutoff = best;
                    let mut sum = 0.0f32;
                    let center = (center_y as usize * width + center_x as usize) * FEATURES;
                    for &neighbour in &adjacent {
                        let t = neighbour * FEATURES;
                        sum += peel_distance(
                            &snapshot.features[t..t + FEATURES],
                            &snapshot.features[center..center + FEATURES],
                        );
                    }
                    if sum >= cutoff {
                        return;
                    }
                    for &(dx, dy) in &offsets {
                        let t = target(dx, dy) * FEATURES;
                        let sx = if mirrored {
                            center_x - dx
                        } else {
                            center_x + dx
                        };
                        let s = ((center_y + dy) as usize * width + sx as usize) * FEATURES;
                        sum += peel_distance(
                            &snapshot.features[t..t + FEATURES],
                            &snapshot.features[s..s + FEATURES],
                        );
                        if sum >= cutoff {
                            return;
                        }
                    }
                    best = sum;
                    best_source = Some((center_y as usize * width + center_x as usize, mirrored));
                };

                for dy in -1..=1i64 {
                    for dx in -1..=1i64 {
                        let (nx, ny) = (x + dx, y + dy);
                        if nx < 0 || ny < 0 || nx as usize >= width || ny as usize >= height {
                            continue;
                        }
                        let Some((source, mirrored)) = took_now[ny as usize * width + nx as usize]
                        else {
                            continue;
                        };
                        let (sx, sy) = ((source % width) as i64, (source / width) as i64);
                        // A step left in the target is a step right in a mirrored source.
                        let cx = if mirrored { sx + dx } else { sx - dx };
                        consider(cx, sy - dy, mirrored);
                    }
                }
                for &(left, top) in &sampled {
                    consider(left as i64 + radius, top as i64 + radius, false);
                    if mirror {
                        consider(left as i64 + radius, top as i64 + radius, true);
                    }
                }
                (index, best_source)
            })
            .collect();

        for (index, source) in chosen {
            known[index] = true;
            let Some((center, mirrored)) = source else {
                continue;
            };
            let (from, to) = (center * 4, index * 4);
            for channel in 0..4 {
                level.color[to + channel] = level.color[from + channel];
            }
            level.rebuild_color_features(index);
            took[index] = Some((center, mirrored));
        }
        pending.retain(|&index| !known[index as usize]);
    }
    true
}

/// Pixel distance for [`onion_peel`]: color and alpha only; the gradient is unreliable at the
/// front.
fn peel_distance(target: &[f32], source: &[f32]) -> f32 {
    let d_luma = target[0] - source[0];
    let d_co = target[1] - source[1];
    let d_cg = target[2] - source[2];
    let d_alpha = target[5] - source[5];
    d_luma * d_luma + CHROMA_WEIGHT * (d_co * d_co + d_cg * d_cg) + ALPHA_WEIGHT * d_alpha * d_alpha
}

/// Weight of a diagonal neighbour: it is exactly this many times farther than a direct one.
const DIAGONAL: f32 = std::f32::consts::FRAC_1_SQRT_2;

/// Neighbours for closing: offset and weight `1/|d|`, which also normalizes the direction.
const NEIGHBOURS: [(i64, i64, f32); 8] = [
    (-1, 0, 1.0),
    (1, 0, 1.0),
    (0, -1, 1.0),
    (0, 1, 1.0),
    (-1, -1, DIAGONAL),
    (1, -1, DIAGONAL),
    (-1, 1, DIAGONAL),
    (1, 1, DIAGONAL),
];

/// How strongly closing follows structure; zero gives uniform neighbour averaging.
const TRANSPORT_SHARPNESS: f32 = 6.0;

/// Closes the hole in layers, weighting neighbours along local edges: coherence transport
/// (Bornemann, März, 2007) in its simplest form.
fn grow_from_the_edges(level: &mut Level) {
    let mut done: Vec<bool> = (0..level.width * level.height)
        .map(|i| {
            !level.hole[i]
                && i % level.width < level.frame_width
                && i / level.width < level.frame_height
        })
        .collect();
    let mut pending = level.dirty_color.len();
    let mut luma: Vec<f32> = level
        .color
        .as_chunks::<4>()
        .0
        .iter()
        .map(|colour| transport_luma(colour))
        .collect();
    let mut layer: Vec<(usize, [f32; 4])> = Vec::new();

    while pending > 0 {
        layer.clear();
        for y in 0..level.frame_height {
            for x in 0..level.frame_width {
                let i = level.index(x, y);
                if done[i] {
                    continue;
                }
                let (normal, anisotropy) = structure_at(level, &done, &luma, x, y);

                let mut acc = [0.0f32; 4];
                let mut total = 0.0f32;
                for (dx, dy, step) in NEIGHBOURS {
                    let nx = x as i64 + dx;
                    let ny = y as i64 + dy;
                    if nx < 0 || ny < 0 {
                        continue;
                    }
                    let (nx, ny) = (nx as usize, ny as usize);
                    if nx >= level.width || ny >= level.height {
                        continue;
                    }
                    let n = level.index(nx, ny);
                    if !done[n] {
                        continue;
                    }

                    let across =
                        (dx as f32 * step * normal[0] + dy as f32 * step * normal[1]).abs();
                    let weight = step * (-TRANSPORT_SHARPNESS * anisotropy * across * across).exp();
                    for (channel, value) in acc.iter_mut().zip(level.color[n * 4..n * 4 + 4].iter())
                    {
                        *channel += *value * weight;
                    }
                    total += weight;
                }

                if total > 0.0 {
                    for channel in acc.iter_mut() {
                        *channel /= total;
                    }
                    layer.push((i, acc));
                }
            }
        }

        // Unreachable with at least one known pixel, but the loop must terminate.
        if layer.is_empty() {
            return;
        }
        for &(i, colour) in &layer {
            level.color[i * 4..i * 4 + 4].copy_from_slice(&colour);
            luma[i] = transport_luma(&colour);
            done[i] = true;
            pending -= 1;
        }
    }
}

/// Luma for structure estimation: sRGB premultiplied by alpha.
fn transport_luma(colour: &[f32]) -> f32 {
    let alpha = (colour[3] / 255.0).clamp(0.0, 1.0);
    (0.25 * colour[0] + 0.5 * colour[1] + 0.25 * colour[2]) * alpha
}

/// Direction across the local structure and its strength, from the structure tensor of filled
/// neighbours: `(λ₁ − λ₂) / (λ₁ + λ₂)` is zero for a featureless blob.
fn structure_at(level: &Level, done: &[bool], luma: &[f32], x: usize, y: usize) -> ([f32; 2], f32) {
    const WINDOW: i64 = 2;

    let mut jxx = 0.0f32;
    let mut jxy = 0.0f32;
    let mut jyy = 0.0f32;
    for dy in -WINDOW..=WINDOW {
        for dx in -WINDOW..=WINDOW {
            let px = x as i64 + dx;
            let py = y as i64 + dy;
            let (Some(gx), Some(gy)) = (
                central_difference(level, done, luma, px, py, 1, 0),
                central_difference(level, done, luma, px, py, 0, 1),
            ) else {
                continue;
            };
            jxx += gx * gx;
            jxy += gx * gy;
            jyy += gy * gy;
        }
    }

    let trace = jxx + jyy;
    if trace <= f32::EPSILON {
        return ([0.0, 0.0], 0.0);
    }
    let spread = ((jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy).sqrt();
    let major = (trace + spread) * 0.5;
    let (nx, ny) = if jxy.abs() > f32::EPSILON {
        (major - jyy, jxy)
    } else if jxx >= jyy {
        (1.0, 0.0)
    } else {
        (0.0, 1.0)
    };
    let length = (nx * nx + ny * ny).sqrt();
    if length <= f32::EPSILON {
        return ([0.0, 0.0], 0.0);
    }
    ([nx / length, ny / length], spread / trace)
}

/// Central luma difference along one axis; `None` if filled neighbours are missing, and such a
/// point stays out of the tensor.
fn central_difference(
    level: &Level,
    done: &[bool],
    luma: &[f32],
    x: i64,
    y: i64,
    dx: i64,
    dy: i64,
) -> Option<f32> {
    let mut values = [0.0f32; 2];
    for (slot, side) in values.iter_mut().zip([-1i64, 1]) {
        let sx = x + dx * side;
        let sy = y + dy * side;
        if sx < 0 || sy < 0 || sx as usize >= level.width || sy as usize >= level.height {
            return None;
        }
        let i = level.index(sx as usize, sy as usize);
        if !done[i] {
            return None;
        }
        *slot = luma[i];
    }
    Some((values[1] - values[0]) * 0.5)
}

/// Solves coarse copies first, then the level itself; returns the last level's correspondences.
/// They are carried up between levels ([`Inherited`]) so the fine level rebuilds at once.
fn solve(
    base: &mut Level,
    mirror: bool,
    work: &mut Work<'_>,
) -> Result<Option<Solution>, Cancelled> {
    let Some(shape) = HoleShape::of(base) else {
        return Ok(None);
    };
    let mut plan = plan_pyramid(base.frame_width, base.frame_height, shape);

    let mut coarser: Vec<Level> = Vec::new();
    while coarser.len() + 1 < plan.len() {
        let source = coarser.last().unwrap_or(base);
        let next = downscale(source);
        if next.hole.iter().all(|&h| h) {
            break;
        }
        coarser.push(next);
    }
    plan.truncate(coarser.len() + 1);
    let coarsest = plan.len() - 1;
    plan[coarsest].schedule = Schedule {
        iterations: COARSEST_ITERATIONS,
        coarsest: true,
        refine_only: false,
    };

    let mut previous: Option<(Level, Option<Solution>)> = None;
    for (index, mut level) in coarser.into_iter().enumerate().rev() {
        let solution = solve_level(
            &mut level,
            previous.take(),
            plan[index + 1].schedule,
            mirror,
            work,
        )?;
        previous = Some((level, solution));
    }
    solve_level(base, previous, plan[0].schedule, mirror, work)
}

/// Sets up the level's initial approximation and solves it; the coarse level is freed after the
/// transfer.
fn solve_level(
    level: &mut Level,
    previous: Option<(Level, Option<Solution>)>,
    schedule: Schedule,
    mirror: bool,
    work: &mut Work<'_>,
) -> Result<Option<Solution>, Cancelled> {
    level.prepare_features();
    let inherited = match previous {
        Some((coarse, solution)) => {
            upscale_into(&coarse, level);
            solution.map(|solution| Inherited {
                frame_width: coarse.frame_width,
                frame_height: coarse.frame_height,
                solution,
            })
        }
        None => {
            seed_coarsest(level, mirror);
            None
        }
    };
    let solution = refine(level, inherited, schedule, mirror, work);
    level.features = Vec::new();
    solution
}

/// Coarse-level correspondences carried to the next level, see [`solve`].
struct Inherited {
    frame_width: usize,
    frame_height: usize,
    solution: Solution,
}

impl Inherited {
    /// Fine-level source from the covering coarse target's match at twice the offset; `None` if
    /// unusable. A mirrored axis `A = source + PATCH - 1 + target` becomes `2A + 1`.
    fn match_for(
        &self,
        center: usize,
        patch: (usize, usize),
        fine_width: usize,
        map: &SourceMap,
    ) -> Option<Match> {
        let (x, y) = (center % fine_width, center / fine_width);
        let coarse_x = (x / 2).min(self.frame_width - 1);
        let coarse_y = (y / 2).min(self.frame_height - 1);
        let target = self.solution.targets.in_frame(coarse_x, coarse_y)?;
        let found = self.solution.nnf.source[target];
        let (coarse_left, coarse_top) = self.solution.targets.patch[target];
        let top = patch.1 as i64 + 2 * (found.y as i64 - coarse_top as i64);
        let left = if found.mirrored {
            let axis = found.x as i64 + PATCH as i64 - 1 + coarse_left as i64;
            2 * axis + 2 - PATCH as i64 - patch.0 as i64
        } else {
            patch.0 as i64 + 2 * (found.x as i64 - coarse_left as i64)
        };
        if !map.contains(left, top) {
            return None;
        }
        Some(Match {
            x: left as usize,
            y: top as usize,
            mirrored: found.mirrored,
        })
    }
}

struct Targets {
    /// Indices of pixels whose patch touches the hole.
    centers: Vec<usize>,
    /// Top-left corner of the patch for each center.
    patch: Vec<(usize, usize)>,
    /// Target index for each window pixel, in rows `frame_width` wide; `NO_TARGET` if not a
    /// target. Window only: mosaic copies are never targets.
    target_of: Vec<u32>,
    frame_width: usize,
    /// Neighbouring targets left, right, above and below on the grid; `NO_TARGET` if absent.
    neighbours: Vec<[u32; 4]>,
    /// Number of hole pixels inside each target's patch, for [`patch_trust`].
    holes: Vec<u32>,
}

const NO_TARGET: u32 = u32::MAX;

impl Targets {
    /// Target of the reduced level covering a native-resolution point; `None` if the point is
    /// outside the level or does not touch the hole.
    fn at(&self, level: &Level, window: Bounds, scale: f32, x: i64, y: i64) -> Option<usize> {
        // Round down, matching how `sample_window` lays out cells.
        let rx = ((x - window.x as i64) as f32 * scale).floor();
        let ry = ((y - window.y as i64) as f32 * scale).floor();
        if rx < 0.0 || ry < 0.0 {
            return None;
        }
        let (rx, ry) = (rx as usize, ry as usize);
        if rx >= level.frame_width || ry >= level.frame_height {
            return None;
        }
        self.in_frame(rx, ry)
    }

    /// Target centered at window point `(x, y)`; `None` if the point is not a target.
    fn in_frame(&self, x: usize, y: usize) -> Option<usize> {
        match self.target_of[y * self.frame_width + x] {
            NO_TARGET => None,
            target => Some(target as usize),
        }
    }
}

fn collect_targets(level: &Level) -> Targets {
    let mut centers = Vec::new();
    let mut patch = Vec::new();
    let mut holes = Vec::new();
    let (frame_width, frame_height) = (level.frame_width, level.frame_height);
    let max_x = frame_width.saturating_sub(PATCH);
    let max_y = frame_height.saturating_sub(PATCH);
    let mut target_of = vec![NO_TARGET; frame_width * frame_height];

    let span_x = PATCH.min(frame_width);
    let span_y = PATCH.min(frame_height);
    let prefix = level.prefix(|i| level.hole[i]);

    for y in 0..frame_height {
        for x in 0..frame_width {
            let px = x.saturating_sub(RADIUS).min(max_x);
            let py = y.saturating_sub(RADIUS).min(max_y);
            let inside = prefix.count(px, py, span_x, span_y);
            if inside > 0 {
                target_of[y * frame_width + x] = centers.len() as u32;
                centers.push(level.index(x, y));
                patch.push((px, py));
                holes.push(inside);
            }
        }
    }

    let mut neighbours = Vec::with_capacity(centers.len());
    for &center in &centers {
        let x = center % level.width;
        let y = center / level.width;
        let at = y * frame_width + x;
        neighbours.push([
            if x > 0 { target_of[at - 1] } else { NO_TARGET },
            if x + 1 < frame_width {
                target_of[at + 1]
            } else {
                NO_TARGET
            },
            if y > 0 {
                target_of[at - frame_width]
            } else {
                NO_TARGET
            },
            if y + 1 < frame_height {
                target_of[at + frame_width]
            } else {
                NO_TARGET
            },
        ]);
    }

    Targets {
        centers,
        patch,
        target_of,
        frame_width,
        neighbours,
        holes,
    }
}

/// Map of valid sources: `true` means the patch with this top-left corner lies entirely in the
/// known part of the level and is entirely allowed by the sampling area.
struct SourceMap {
    valid: Vec<bool>,
    stride: usize,
    max_x: usize,
    max_y: usize,
}

impl SourceMap {
    fn build(level: &Level) -> Self {
        let max_x = level.width.saturating_sub(PATCH);
        let max_y = level.height.saturating_sub(PATCH);
        let stride = max_x + 1;
        let mut valid = vec![false; stride * (max_y + 1)];

        if level.width >= PATCH && level.height >= PATCH {
            let prefix = level.prefix(|i| !level.usable[i]);
            for y in 0..=max_y {
                for x in 0..=max_x {
                    valid[y * stride + x] = prefix.count(x, y, PATCH, PATCH) == 0;
                }
            }
        }

        Self {
            valid,
            stride,
            max_x,
            max_y,
        }
    }

    fn contains(&self, x: i64, y: i64) -> bool {
        if x < 0 || y < 0 || x as usize > self.max_x || y as usize > self.max_y {
            return false;
        }
        self.valid[y as usize * self.stride + x as usize]
    }

    /// Valid source indices in row order, decoded by [`SourceMap::position`]; compact because a
    /// mosaic yields tens of millions.
    fn list(&self) -> Vec<u32> {
        self.valid
            .iter()
            .enumerate()
            .filter(|&(_, &valid)| valid)
            .map(|(index, _)| index as u32)
            .collect()
    }

    fn position(&self, index: u32) -> (usize, usize) {
        let index = index as usize;
        (index % self.stride, index / self.stride)
    }
}

/// Outcome of a level: the source found for each target, how good it is and the softness of the
/// last vote.
struct Solution {
    targets: Targets,
    nnf: Nnf,
    /// Error of each target, comparable between targets, see [`patch_trust`].
    errors: Vec<f32>,
    temperature: f32,
}

fn refine(
    level: &mut Level,
    inherited: Option<Inherited>,
    schedule: Schedule,
    mirror: bool,
    work: &mut Work<'_>,
) -> Result<Option<Solution>, Cancelled> {
    let iterations = schedule.iterations;
    let units = (level.width * level.height) as f64;
    if level.frame_width < PATCH || level.frame_height < PATCH {
        work.advance(units * iterations as f64)?;
        return Ok(None);
    }

    let targets = collect_targets(level);
    if targets.centers.is_empty() {
        work.advance(units * iterations as f64)?;
        return Ok(None);
    }

    let map = SourceMap::build(level);
    let sources = map.list();
    if sources.is_empty() {
        work.advance(units * iterations as f64)?;
        return Ok(None);
    }

    let count = targets.centers.len();
    let level_seed = hash(SEED, (level.width as u64) << 32 | level.height as u64);
    let mut lifted = false;
    let mut current = Nnf {
        source: (0..count)
            .map(|i| {
                let from_coarse = inherited.as_ref().and_then(|inherited| {
                    inherited.match_for(targets.centers[i], targets.patch[i], level.width, &map)
                });
                if let Some(found) = from_coarse {
                    lifted = true;
                    return found;
                }
                let seed = hash(level_seed, i as u64);
                let (x, y) = map.position(sources[(seed % sources.len() as u64) as usize]);
                Match {
                    x,
                    y,
                    mirrored: mirror && seed & (1 << 63) != 0,
                }
            })
            .collect(),
        dist: vec![f32::MAX; count],
    };
    drop(sources);
    drop(inherited);
    let mut next = Nnf {
        source: current.source.clone(),
        dist: current.dist.clone(),
    };

    // Rebuild from the level's own pixels first, or the search compares against stretched blur.
    let last_stage = TRUST_SCHEDULE.len() - 1;
    if lifted {
        level.set_trust(TRUST_SCHEDULE[last_stage]);
        current
            .dist
            .par_iter_mut()
            .zip(current.source.par_iter())
            .zip(targets.patch.par_iter())
            .for_each(|((dist, &source), &patch)| {
                *dist = patch_distance(level, patch, source, f32::MAX)
            });
        vote(level, &targets, &current, last_stage);
        level.refresh_hole_features();
    }

    let full_search = level.width.max(level.height);
    let mut last = None;
    for iteration in 0..iterations {
        // Fine levels start from the carried solution and trust it at once.
        let stage = if schedule.coarsest {
            stage_of(iteration, iterations)
        } else {
            last_stage
        };
        level.set_trust(TRUST_SCHEDULE[stage]);
        // After voting, earlier distances are not comparable with new ones.
        current.dist.fill(f32::MAX);

        // Long-range search only where structure is decided: coarsest level, first iteration.
        let (passes, search) = if schedule.refine_only {
            (1, 2)
        } else if schedule.coarsest {
            (if iteration == 0 { 4 } else { 2 }, full_search)
        } else if iteration == 0 {
            (2, full_search)
        } else {
            (2, (4 * PATCH).min(full_search))
        };
        for pass in 0..passes {
            let seed = hash(level_seed, (iteration as u64) << 8 | pass as u64);
            let pass = Pass {
                seed,
                mirror,
                search,
            };
            patch_match_pass(level, &targets, &map, &current, &mut next, pass);
            std::mem::swap(&mut current, &mut next);
        }
        last = Some(vote(level, &targets, &current, stage));
        level.refresh_hole_features();
        work.advance(units)?;
    }

    let Some((errors, temperature)) = last else {
        return Ok(None);
    };
    Ok(Some(Solution {
        targets,
        nnf: current,
        errors,
        temperature,
    }))
}

/// Schedule stage for an iteration: start, middle, end.
fn stage_of(iteration: usize, iterations: usize) -> usize {
    if iterations <= 1 {
        return TRUST_SCHEDULE.len() - 1;
    }
    let position = iteration * TRUST_SCHEDULE.len() / iterations;
    position.min(TRUST_SCHEDULE.len() - 1)
}

/// A found correspondence: the top-left corner of the source patch and whether the patch is read
/// mirrored horizontally.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Match {
    x: usize,
    y: usize,
    mirrored: bool,
}

/// Feature distance between a target and a source patch, target pixels weighted by trust.
/// Unnormalized to allow early exit on `cutoff`; [`vote`] divides by [`patch_trust`].
fn patch_distance(level: &Level, target: (usize, usize), source: Match, cutoff: f32) -> f32 {
    if source.mirrored {
        distance_between::<true>(level, target, source, cutoff)
    } else {
        distance_between::<false>(level, target, source, cutoff)
    }
}

/// Body of [`patch_distance`]; mirroring is a constant to avoid branching in the hottest loop.
fn distance_between<const MIRRORED: bool>(
    level: &Level,
    (tx, ty): (usize, usize),
    source: Match,
    cutoff: f32,
) -> f32 {
    let mut sum = 0.0f32;
    for dy in 0..PATCH {
        for dx in 0..PATCH {
            let ti = level.index(tx + dx, ty + dy);
            let si = if MIRRORED {
                level.index(source.x + PATCH - 1 - dx, source.y + dy)
            } else {
                level.index(source.x + dx, source.y + dy)
            };
            let q = level.weight(ti);
            let t = ti * FEATURES;
            let s = si * FEATURES;

            // A mirrored patch flips the sign of the horizontal derivative.
            let source_gx = if MIRRORED {
                -level.features[s + 3]
            } else {
                level.features[s + 3]
            };

            let d_luma = level.features[t] - level.features[s];
            let d_co = level.features[t + 1] - level.features[s + 1];
            let d_cg = level.features[t + 2] - level.features[s + 2];
            let d_gx = level.features[t + 3] - source_gx;
            let d_gy = level.features[t + 4] - level.features[s + 4];
            let d_alpha = level.features[t + 5] - level.features[s + 5];

            let color = d_luma * d_luma + CHROMA_WEIGHT * (d_co * d_co + d_cg * d_cg);
            let gradient = (d_gx * d_gx + d_gy * d_gy) * 0.5;
            sum += q * (color + GRADIENT_WEIGHT * gradient + ALPHA_WEIGHT * d_alpha * d_alpha);
        }
        if sum > cutoff {
            return sum;
        }
    }
    sum
}

/// Source pixel matching offset `(dx, dy)` inside the target patch.
fn source_pixel(level: &Level, source: Match, dx: usize, dy: usize) -> usize {
    let sdx = if source.mirrored { PATCH - 1 - dx } else { dx };
    level.index(source.x + sdx, source.y + dy)
}

/// Total trust of a target patch, the distance normalizer.
fn patch_trust(holes: u32, trust: f32) -> f32 {
    let holes = holes as f32;
    ((PATCH * PATCH) as f32 - holes) + trust * holes
}

/// Correspondence field: source and distance per target, swapped on each [`patch_match_pass`].
struct Nnf {
    source: Vec<Match>,
    /// [`f32::MAX`] means not yet computed.
    dist: Vec<f32>,
}

/// Settings of one [`patch_match_pass`].
#[derive(Clone, Copy)]
struct Pass {
    seed: u64,
    mirror: bool,
    /// Initial radius of the random search around a find.
    search: usize,
}

/// One search pass over all targets. Reads the previous state and writes the new one, so the
/// result is independent of core count.
fn patch_match_pass(
    level: &Level,
    targets: &Targets,
    map: &SourceMap,
    current: &Nnf,
    next: &mut Nnf,
    pass: Pass,
) {
    let Pass {
        seed,
        mirror,
        search: radius_start,
    } = pass;

    next.source
        .par_iter_mut()
        .zip(next.dist.par_iter_mut())
        .enumerate()
        .for_each(|(i, (out_source, out_dist))| {
            let target = targets.patch[i];
            let mut best = current.source[i];
            let mut best_distance = if current.dist[i] == f32::MAX {
                patch_distance(level, target, best, f32::MAX)
            } else {
                current.dist[i]
            };

            let try_candidate = |candidate: Match, best: &mut Match, distance: &mut f32| {
                if !map.contains(candidate.x as i64, candidate.y as i64) {
                    return;
                }
                let measured = patch_distance(level, target, candidate, *distance);
                if measured < *distance {
                    *distance = measured;
                    *best = candidate;
                }
            };

            for &neighbour in &targets.neighbours[i] {
                if neighbour == NO_TARGET {
                    continue;
                }
                let found = current.source[neighbour as usize];
                let (jx, jy) = targets.patch[neighbour as usize];
                // A mirrored match shifts horizontally in the opposite direction.
                let step_x = target.0 as i64 - jx as i64;
                let cx = if found.mirrored {
                    found.x as i64 - step_x
                } else {
                    found.x as i64 + step_x
                };
                let cy = found.y as i64 + target.1 as i64 - jy as i64;
                if cx < 0 || cy < 0 {
                    continue;
                }
                try_candidate(
                    Match {
                        x: cx as usize,
                        y: cy as usize,
                        mirrored: found.mirrored,
                    },
                    &mut best,
                    &mut best_distance,
                );
            }

            // Random probes around a find never reach the other orientation.
            if mirror {
                try_candidate(
                    Match {
                        mirrored: !best.mirrored,
                        ..best
                    },
                    &mut best,
                    &mut best_distance,
                );
            }

            // Random numbers derive from a hash of pass and target, identical for any thread count.
            let mut rng = Rng::new(hash(seed, i as u64));
            let mut radius = radius_start;
            while radius >= 1 {
                let anchor = best;
                let span = (radius * 2 + 1) as u32;
                let cx = anchor.x as i64 + rng.next_range(span) as i64 - radius as i64;
                let cy = anchor.y as i64 + rng.next_range(span) as i64 - radius as i64;
                // A refining probe keeps the find's orientation, or the search flips between both.
                let mirrored = if mirror && radius > RADIUS {
                    rng.next_u32() & 1 == 1
                } else {
                    anchor.mirrored
                };
                if cx >= 0 && cy >= 0 {
                    try_candidate(
                        Match {
                            x: cx as usize,
                            y: cy as usize,
                            mirrored,
                        },
                        &mut best,
                        &mut best_distance,
                    );
                }
                radius /= 2;
            }

            *out_source = best;
            *out_dist = best_distance;
        });
}

/// Best candidates accumulated for one hole pixel.
struct VoteSlot {
    errors: [f32; VOTE_CANDIDATES],
    sources: [u32; VOTE_CANDIDATES],
    count: usize,
    /// Index of the worst accumulated candidate; it is searched for only on replacement.
    worst: usize,
}

impl VoteSlot {
    const fn new() -> Self {
        Self {
            errors: [f32::MAX; VOTE_CANDIDATES],
            sources: [0; VOTE_CANDIDATES],
            count: 0,
            worst: 0,
        }
    }

    /// Keeps only the `VOTE_CANDIDATES` best patches in the slot.
    fn offer(&mut self, error: f32, source: u32) {
        if self.count < VOTE_CANDIDATES {
            self.errors[self.count] = error;
            self.sources[self.count] = source;
            self.count += 1;
            if self.count == VOTE_CANDIDATES {
                self.worst = self.worst_index();
            }
            return;
        }

        if error < self.errors[self.worst] {
            self.errors[self.worst] = error;
            self.sources[self.worst] = source;
            self.worst = self.worst_index();
        }
    }

    fn worst_index(&self) -> usize {
        let mut worst = 0;
        for i in 1..VOTE_CANDIDATES {
            if self.errors[i] > self.errors[worst] {
                worst = i;
            }
        }
        worst
    }
}

/// Target centers whose patches cover `coord` along one axis: `coord ± RADIUS`, wider at edges
/// where [`collect_targets`] clamps patches.
fn covering_centers(coord: usize, extent: usize) -> std::ops::RangeInclusive<usize> {
    let last_start = extent.saturating_sub(PATCH);
    let first = if coord >= PATCH { coord - RADIUS } else { 0 };
    let last = if coord >= last_start {
        extent.saturating_sub(1)
    } else {
        (coord + RADIUS).min(extent.saturating_sub(1))
    };
    first..=last
}

/// Rebuilds the hole from the best few covering patches per pixel, summed premultiplied by alpha.
fn vote(level: &mut Level, targets: &Targets, nnf: &Nnf, stage: usize) -> (Vec<f32>, f32) {
    let count = targets.centers.len();
    if count == 0 {
        return (Vec::new(), f32::EPSILON);
    }

    let trust = TRUST_SCHEDULE[stage];
    let errors: Vec<f32> = targets
        .holes
        .iter()
        .zip(&nnf.dist)
        .map(|(&holes, &dist)| dist / patch_trust(holes, trust).max(f32::EPSILON))
        .collect();

    let mut scratch = errors.clone();
    let middle = scratch.len() / 2;
    scratch.select_nth_unstable_by(middle, |a, b| {
        a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal)
    });
    let median = scratch[middle].max(f32::EPSILON);
    let temperature = (median * VOTE_TEMPERATURE[stage]).max(f32::EPSILON);

    // Votes are gathered per pixel, not scattered per target, which keeps the gathering parallel.
    let filled: Vec<(u32, [f32; 4])> = level
        .dirty_color
        .par_iter()
        .filter_map(|&hole_index| {
            let index = hole_index as usize;
            let (x, y) = (index % level.width, index / level.width);

            let mut slot = VoteSlot::new();
            for cy in covering_centers(y, level.frame_height) {
                for cx in covering_centers(x, level.frame_width) {
                    let Some(target) = targets.in_frame(cx, cy) else {
                        continue;
                    };
                    let (px, py) = targets.patch[target];
                    slot.offer(
                        errors[target],
                        source_pixel(level, nnf.source[target], x - px, y - py) as u32,
                    );
                }
            }
            if slot.count == 0 {
                return None;
            }

            let best = slot.errors[..slot.count]
                .iter()
                .copied()
                .fold(f32::MAX, f32::min);

            let mut acc = [0.0f32; 4];
            let mut total = 0.0f32;
            for k in 0..slot.count {
                let weight = (-(slot.errors[k] - best) / temperature).exp();
                let s = slot.sources[k] as usize;
                accumulate(
                    &mut acc,
                    level.pixel(s % level.width, s / level.width),
                    weight,
                );
                total += weight;
            }
            if total <= 0.0 {
                return None;
            }

            Some((hole_index, unpremultiplied(acc, total)))
        })
        .collect();

    for (index, rgba) in filled {
        let at = index as usize * 4;
        level.color[at..at + 4].copy_from_slice(&rgba);
    }

    (errors, temperature)
}

/// Adds a vote to the alpha-premultiplied sum, see [`vote`].
fn accumulate(acc: &mut [f32; 4], colour: [f32; 4], weight: f32) {
    let alpha = colour[3] / 255.0;
    acc[0] += colour[0] * alpha * weight;
    acc[1] += colour[1] * alpha * weight;
    acc[2] += colour[2] * alpha * weight;
    acc[3] += colour[3] * weight;
}

/// Builds the native-resolution fill from correspondences found on the reduced copy, with the
/// weights of [`vote`].
fn synthesize_native(
    image: &RgbaImage,
    mask: &[u8],
    sampling: Sampling<'_>,
    reduced: &Reduced<'_>,
    bounds: Bounds,
    fill: &mut [f32],
) {
    let Reduced {
        level,
        solution,
        mosaic,
        window,
        scale,
    } = *reduced;
    let width = image.width();
    let step = 1.0 / scale;

    let links: Vec<Option<Link>> = solution
        .targets
        .centers
        .iter()
        .zip(&solution.nnf.source)
        .map(|(&center, &source)| {
            let native = |value: f32| (value * step).round() as i64;
            let (center_x, center_y) = (source.x + RADIUS, source.y + RADIUS);
            let piece = mosaic.piece_at(center_x, center_y)?;
            let [source_x, source_y] = piece.to_window.apply(center_x as f32, center_y as f32);
            let mut linear = piece.to_window.linear;
            if source.mirrored {
                linear[0][0] = -linear[0][0];
                linear[1][0] = -linear[1][0];
            }
            Some(Link {
                target_x: window.x as i64 + native((center % level.width) as f32 + 0.5),
                target_y: window.y as i64 + native((center / level.width) as f32 + 0.5),
                source_x: window.x as i64 + native(source_x + 0.5),
                source_y: window.y as i64 + native(source_y + 0.5),
                linear,
            })
        })
        .collect();

    let radius = RADIUS as i64;
    let row_stride = bounds.width as usize * 4;
    fill.par_chunks_exact_mut(row_stride)
        .enumerate()
        .for_each(|(row, out)| {
            let gy = bounds.y as i64 + row as i64;
            for column in 0..bounds.width {
                let gx = bounds.x as i64 + column as i64;
                if mask[gy as usize * width as usize + gx as usize] == 0 {
                    continue;
                }

                let mut candidates = [(0.0f32, [0.0f32; 4]); PATCH * PATCH];
                let mut count = 0usize;
                let mut best = f32::MAX;
                for dy in -radius..=radius {
                    for dx in -radius..=radius {
                        let target = solution.targets.at(level, window, scale, gx + dx, gy + dy);
                        let Some(target) = target else { continue };
                        let Some(link) = links[target] else { continue };
                        let Some(colour) = link.source_colour(image, mask, sampling, gx, gy) else {
                            continue;
                        };

                        let error = solution.errors[target];
                        best = best.min(error);
                        candidates[count] = (error, colour);
                        count += 1;
                    }
                }

                let mut acc = [0.0f32; 4];
                let mut total = 0.0f32;
                for &(error, colour) in &candidates[..count] {
                    let vote_weight = (-(error - best) / solution.temperature).exp();
                    accumulate(&mut acc, colour, vote_weight);
                    total += vote_weight;
                }

                let filled = if total > 0.0 {
                    unpremultiplied(acc, total)
                } else {
                    sample_bilinear(
                        level,
                        ((gx - window.x as i64) as f32 * scale).min(level.width as f32 - 1.0),
                        ((gy - window.y as i64) as f32 * scale).min(level.height as f32 - 1.0),
                    )
                };

                let at = column as usize * 4;
                out[at..at + 4].copy_from_slice(&filled);
            }
        });
}

/// Reduced copy and the solution found on it, see [`synthesize_native`].
#[derive(Clone, Copy)]
struct Reduced<'a> {
    level: &'a Level,
    solution: &'a Solution,
    mosaic: &'a mosaic::Mosaic,
    /// Window of the source image the copy was cut from.
    window: Bounds,
    /// How many times smaller the copy is than native resolution.
    scale: f32,
}

/// Target-to-source correspondence in native pixels; `linear` maps steps (mirroring, rotation,
/// scale of the mosaic copy), see [`synthesize_native`].
#[derive(Clone, Copy)]
struct Link {
    target_x: i64,
    target_y: i64,
    source_x: i64,
    source_y: i64,
    linear: [[f32; 2]; 2],
}

impl Link {
    /// Source color for hole pixel `(x, y)`; `None` if outside the frame or on a filled or
    /// forbidden pixel.
    fn source_colour(
        &self,
        image: &RgbaImage,
        mask: &[u8],
        sampling: Sampling<'_>,
        x: i64,
        y: i64,
    ) -> Option<[f32; 4]> {
        let (dx, dy) = ((x - self.target_x) as f32, (y - self.target_y) as f32);
        let taps = bilinear_taps(
            self.source_x as f32 + self.linear[0][0] * dx + self.linear[0][1] * dy,
            self.source_y as f32 + self.linear[1][0] * dx + self.linear[1][1] * dy,
            image.width() as usize,
            image.height() as usize,
        )?;
        let pixels = image.as_raw();
        let mut colour = [0.0f32; 4];
        for (index, weight) in taps {
            if weight <= 0.0 {
                continue;
            }
            if mask[index] > 0 || !sampling.allows(index) {
                return None;
            }
            for (slot, &value) in colour.iter_mut().zip(&pixels[index * 4..index * 4 + 4]) {
                *slot += f32::from(value) * weight;
            }
        }
        Some(colour)
    }
}

/// Converts accumulated votes from alpha-premultiplied color back to plain color.
fn unpremultiplied(acc: [f32; 4], total: f32) -> [f32; 4] {
    let alpha = acc[3] / total;
    if alpha <= f32::EPSILON {
        return [0.0; 4];
    }
    let unpremultiply = 255.0 / (alpha * total);
    [
        (acc[0] * unpremultiply).clamp(0.0, 255.0),
        (acc[1] * unpremultiply).clamp(0.0, 255.0),
        (acc[2] * unpremultiply).clamp(0.0, 255.0),
        alpha.clamp(0.0, 255.0),
    ]
}

/// Base seed for all random numbers of the fill.
const SEED: u64 = 0x9E37_79B9_7F4A_7C15;

/// SplitMix64 mix, keeping a target's random stream independent of thread count.
fn hash(seed: u64, value: u64) -> u64 {
    let mut z = seed
        .wrapping_add(value.wrapping_mul(0x9E37_79B9_7F4A_7C15))
        .wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Deterministic generator: the fill result repeats from run to run.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed | 1)
    }

    fn next_u32(&mut self) -> u32 {
        // xorshift64*
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        (x.wrapping_mul(0x2545F4914F6CDD1D) >> 32) as u32
    }

    fn next_range(&mut self, bound: u32) -> u32 {
        if bound == 0 {
            0
        } else {
            self.next_u32() % bound
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opaque_pixels_blend_by_the_mask_weight_alone() {
        for original in 0..=255u8 {
            for coverage in 1..=255u8 {
                let weight = f32::from(coverage) / 255.0;
                let fill = 97.3;
                let from = f32::from(original);
                let mixed = (from + (fill - from) * weight).round() as u8;

                assert_eq!(
                    blend_straight(
                        [original, original, original, 255],
                        [fill, fill, fill, 255.0],
                        weight
                    ),
                    [mixed, mixed, mixed, 255],
                    "{original} at {coverage}"
                );
            }
        }
    }

    #[test]
    fn covering_centers_matches_the_definition() {
        for extent in 1..=(PATCH * 2 + 2) {
            let last_start = extent.saturating_sub(PATCH);
            for coord in 0..extent {
                let expected: Vec<usize> = (0..extent)
                    .filter(|&center| {
                        // Same as in `collect_targets`.
                        let start = center.saturating_sub(RADIUS).min(last_start);
                        start <= coord && coord < start + PATCH.min(extent)
                    })
                    .collect();
                let actual: Vec<usize> = covering_centers(coord, extent).collect();
                assert_eq!(
                    actual, expected,
                    "level {extent}, point {coord}: the range of centers diverged from the definition"
                );
            }
        }
    }

    #[test]
    fn vote_slot_keeps_the_best_candidates() {
        let offers: Vec<(f32, u32)> = (0..20).map(|i| (20.0 - i as f32, i)).collect();

        let mut forward = VoteSlot::new();
        for &(error, source) in &offers {
            forward.offer(error, source);
        }
        let mut backward = VoteSlot::new();
        for &(error, source) in offers.iter().rev() {
            backward.offer(error, source);
        }

        let collect = |slot: &VoteSlot| {
            let mut kept: Vec<u32> = slot.sources[..slot.count].to_vec();
            kept.sort_unstable();
            kept
        };
        assert_eq!(collect(&forward), vec![12, 13, 14, 15, 16, 17, 18, 19]);
        assert_eq!(collect(&backward), collect(&forward));
    }

    /// Reference for [`expand_mask`]: dilation over the whole frame.
    fn dilate_whole_frame(mask: &[u8], width: u32, height: u32, radius: u32) -> Vec<u8> {
        let stride = width as usize;
        let mut current = mask.to_vec();
        let mut next = vec![0u8; current.len()];
        for step in 0..radius {
            let cross = step % 2 == 0;
            for y in 0..height as usize {
                for x in 0..stride {
                    let mut best = current[y * stride + x];
                    for dy in -1i64..=1 {
                        for dx in -1i64..=1 {
                            if cross && dx != 0 && dy != 0 {
                                continue;
                            }
                            let nx = x as i64 + dx;
                            let ny = y as i64 + dy;
                            if nx < 0 || ny < 0 || nx >= width as i64 || ny >= height as i64 {
                                continue;
                            }
                            best = best.max(current[ny as usize * stride + nx as usize]);
                        }
                    }
                    next[y * stride + x] = best;
                }
            }
            std::mem::swap(&mut current, &mut next);
        }
        current
    }

    fn dot(width: u32, height: u32, x: u32, y: u32) -> Vec<u8> {
        let mut mask = vec![0u8; (width * height) as usize];
        mask[(y * width + x) as usize] = 255;
        mask
    }

    #[test]
    fn windowed_dilation_matches_the_whole_frame() {
        let (w, h) = (64u32, 48u32);
        for radius in [1u32, 3, 7] {
            for (x, y) in [(32u32, 24u32), (0, 0), (63, 47), (1, 46)] {
                let mask = dot(w, h, x, y);
                assert_eq!(
                    expand_mask(&mask, w, h, radius),
                    dilate_whole_frame(&mask, w, h, radius),
                    "radius {radius}, point ({x}, {y})"
                );
            }
        }
    }

    #[test]
    fn a_soft_edge_keeps_its_values() {
        let (w, h) = (16u32, 1u32);
        let mut mask = vec![0u8; (w * h) as usize];
        mask[8] = 255;
        mask[9] = 128;

        let grown = expand_mask(&mask, w, h, 2);

        assert_eq!(grown[6], 255);
        assert_eq!(grown[10], 255);
        assert_eq!(grown[11], 128);
        assert_eq!(grown[12], 0);
    }

    #[test]
    fn an_empty_mask_stays_empty() {
        let mask = vec![0u8; 32];
        assert_eq!(expand_mask(&mask, 8, 4, 5), mask);
    }

    /// Vertical stripes: the fill must continue the pattern, not smear it.
    fn striped(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, _| {
            if (x / 8) % 2 == 0 {
                Rgba([200, 40, 40, 255])
            } else {
                Rgba([40, 60, 200, 255])
            }
        })
    }

    fn rect_mask(width: u32, height: u32, bounds: Bounds) -> Vec<u8> {
        let mut mask = vec![0u8; (width * height) as usize];
        for y in bounds.y..bounds.y + bounds.height {
            for x in bounds.x..bounds.x + bounds.width {
                mask[(y * width + x) as usize] = 255;
            }
        }
        mask
    }

    #[test]
    fn empty_mask_leaves_the_image_untouched() {
        let image = striped(64, 64);
        let mask = vec![0u8; 64 * 64];
        assert_eq!(
            content_aware_fill(&image, &mask).into_raw(),
            image.into_raw()
        );
    }

    #[test]
    fn mask_bounds_covers_every_marked_pixel() {
        let mut mask = vec![0u8; 16 * 16];
        mask[3 * 16 + 4] = 255;
        mask[9 * 16 + 11] = 1;

        assert_eq!(
            mask_bounds(&mask, 16, 16),
            Some(Bounds {
                x: 4,
                y: 3,
                width: 8,
                height: 7
            })
        );
        assert_eq!(mask_bounds(&vec![0u8; 16 * 16], 16, 16), None);
    }

    #[test]
    fn fill_takes_colours_from_the_picture() {
        let image = striped(96, 96);
        let hole = Bounds {
            x: 40,
            y: 40,
            width: 16,
            height: 16,
        };
        let mask = rect_mask(96, 96, hole);

        let filled = content_aware_fill(&image, &mask);

        for y in hole.y..hole.y + hole.height {
            for x in hole.x..hole.x + hole.width {
                let p = filled.get_pixel(x, y).0;
                let to_red = (p[0] as i32 - 200).abs() + (p[2] as i32 - 40).abs();
                let to_blue = (p[0] as i32 - 40).abs() + (p[2] as i32 - 200).abs();
                assert!(
                    to_red.min(to_blue) < 120,
                    "color {p:?} at ({x}, {y}) matches none of the stripes"
                );
                assert_eq!(p[3], 255, "alpha must stay opaque");
            }
        }
    }

    #[test]
    fn pixels_outside_the_mask_stay_exactly_as_they_were() {
        let image = striped(80, 80);
        let mask = rect_mask(
            80,
            80,
            Bounds {
                x: 30,
                y: 30,
                width: 12,
                height: 12,
            },
        );

        let filled = content_aware_fill(&image, &mask);

        for y in 0..80 {
            for x in 0..80 {
                if mask[(y * 80 + x) as usize] > 0 {
                    continue;
                }
                assert_eq!(
                    filled.get_pixel(x, y),
                    image.get_pixel(x, y),
                    "pixel ({x}, {y}) outside the mask changed"
                );
            }
        }
    }

    #[test]
    fn hole_in_a_solid_colour_is_filled_with_that_colour() {
        let image = RgbaImage::from_pixel(64, 64, Rgba([90, 140, 60, 255]));
        let mask = rect_mask(
            64,
            64,
            Bounds {
                x: 24,
                y: 24,
                width: 12,
                height: 12,
            },
        );

        let filled = content_aware_fill(&image, &mask);

        for y in 24..36 {
            for x in 24..36 {
                assert_eq!(
                    filled.get_pixel(x, y).0,
                    [90, 140, 60, 255],
                    "a solid-color image must stay solid"
                );
            }
        }
    }

    #[test]
    fn partial_mask_blends_the_fill_with_the_original() {
        // A dot of another color on a solid background: the fill yields the background, and a
        // half-strength mask yields exactly the midpoint between dot and background.
        let mut image = RgbaImage::from_pixel(64, 64, Rgba([200, 0, 0, 255]));
        image.put_pixel(32, 32, Rgba([0, 0, 200, 255]));
        let mut mask = vec![0u8; 64 * 64];
        mask[32 * 64 + 32] = 128;

        let filled = content_aware_fill(&image, &mask).get_pixel(32, 32).0;

        assert!(
            (filled[0] as i32 - 100).abs() <= 2,
            "the red channel must land in the middle, got {}",
            filled[0]
        );
        assert!(
            (filled[2] as i32 - 100).abs() <= 2,
            "the blue channel must land in the middle, got {}",
            filled[2]
        );
    }

    #[test]
    #[ignore = "timing measurement: run manually in release"]
    fn large_hole_fills_in_reasonable_time() {
        let image = striped(2000, 1500);
        let mask = rect_mask(
            2000,
            1500,
            Bounds {
                x: 700,
                y: 500,
                width: 400,
                height: 400,
            },
        );

        let started = std::time::Instant::now();
        content_aware_fill(&image, &mask);
        let elapsed = started.elapsed();
        println!("fill 400x400: {elapsed:?}");
        assert!(elapsed.as_secs() < 20, "too slow: {elapsed:?}");
    }

    #[test]
    #[ignore = "timing measurement: run manually in release"]
    fn adapted_samples_fill_a_large_hole_in_reasonable_time() {
        let image = striped(2000, 1500);
        let mask = rect_mask(
            2000,
            1500,
            Bounds {
                x: 700,
                y: 500,
                width: 400,
                height: 400,
            },
        );

        for (rotation, scale) in [
            (RotationAdaptation::None, false),
            (RotationAdaptation::Low, false),
            (RotationAdaptation::Medium, false),
            (RotationAdaptation::High, false),
            (RotationAdaptation::Full, false),
            (RotationAdaptation::None, true),
            (RotationAdaptation::Full, true),
        ] {
            let options = FillOptions {
                rotation,
                scale,
                ..FillOptions::default()
            };
            let started = std::time::Instant::now();
            content_aware_fill_with(&image, &mask, &options);
            let elapsed = started.elapsed();
            println!("fill 400x400, rotation {rotation:?}, scale {scale}: {elapsed:?}");
            assert!(elapsed.as_secs() < 30, "too slow: {elapsed:?}");
        }
    }

    #[test]
    fn an_oversized_mosaic_shrinks_the_working_level() {
        let window = Bounds {
            x: 0,
            y: 0,
            width: 1600,
            height: 1600,
        };
        for (rotation, scale) in [
            (RotationAdaptation::Low, false),
            (RotationAdaptation::High, true),
            (RotationAdaptation::Full, true),
        ] {
            let options = FillOptions {
                rotation,
                scale,
                ..FillOptions::default()
            };
            let (factor, level_w, level_h) = work_level(window, &options);
            assert!(
                factor < 1.0,
                "{rotation:?}, scale {scale}: the level did not shrink"
            );
            assert!(
                mosaic::excess((level_w, level_h), rotation, scale).is_none(),
                "{rotation:?}, scale {scale}: the mosaic {level_w}x{level_h} still did not fit"
            );
            let larger = (level_w + level_w / 50, level_h + level_h / 50);
            assert!(
                mosaic::excess(larger, rotation, scale).is_some(),
                "{rotation:?}, scale {scale}: the level {level_w}x{level_h} was shrunk more than needed"
            );
        }

        let (factor, level_w, level_h) = work_level(window, &FillOptions::default());
        assert_eq!((factor, level_w, level_h), (1.0, 1600, 1600));
    }

    /// Environment variable through which [`probe_fill_memory_peak`] passes the case to the child
    /// process: `width|height|rotation|scale`.
    #[cfg(windows)]
    const PROBE_CASE: &str = "RINVA_FILL_PROBE_CASE";

    /// Each case runs in a child process because the peak only grows. Run:
    /// `cargo test --profile release-tests --lib -- --ignored --nocapture probe_fill_memory_peak`.
    #[cfg(windows)]
    #[test]
    #[ignore = "diagnostics: time and memory measurement of the fill"]
    fn probe_fill_memory_peak() {
        if let Ok(case) = std::env::var(PROBE_CASE) {
            run_fill_probe_case(&case);
            return;
        }
        let settings = [
            ("None", false),
            ("Low", false),
            ("Medium", false),
            ("High", false),
            ("Full", false),
            ("None", true),
            ("High", true),
            ("Full", true),
        ];
        for (width, height) in [(2000, 1500), (2000, 2000)] {
            for (rotation, scale) in settings {
                let case = format!("{width}|{height}|{rotation}|{scale}");
                let Ok(exe) = std::env::current_exe() else {
                    return;
                };
                let output = std::process::Command::new(exe)
                    .args([
                        "--exact",
                        "inpaint::tests::probe_fill_memory_peak",
                        "--ignored",
                        "--nocapture",
                        "--test-threads=1",
                    ])
                    .env(PROBE_CASE, &case)
                    .output();
                let Ok(output) = output else {
                    println!("{case}: the child process failed to start");
                    continue;
                };
                for line in String::from_utf8_lossy(&output.stdout).lines() {
                    if let Some((_, result)) = line.split_once("PROBE ") {
                        println!("{width}x{height} {rotation:<6} scale {scale:<5} {result}");
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    fn run_fill_probe_case(case: &str) {
        let parts: Vec<&str> = case.split('|').collect();
        let [width, height, rotation, scale] = parts[..] else {
            return;
        };
        let (Ok(width), Ok(height)) = (width.parse::<u32>(), height.parse::<u32>()) else {
            return;
        };
        let rotation = match rotation {
            "Low" => RotationAdaptation::Low,
            "Medium" => RotationAdaptation::Medium,
            "High" => RotationAdaptation::High,
            "Full" => RotationAdaptation::Full,
            _ => RotationAdaptation::None,
        };
        let image = striped(width, height);
        let mask = rect_mask(
            width,
            height,
            Bounds {
                x: (width - 400) / 2,
                y: (height - 400) / 2,
                width: 400,
                height: 400,
            },
        );
        let options = FillOptions {
            rotation,
            scale: scale == "true",
            ..FillOptions::default()
        };

        let (baseline, _) = process_commit();
        let started = std::time::Instant::now();
        let filled = content_aware_fill_with(&image, &mask, &options);
        let elapsed = started.elapsed().as_millis();
        let (_, peak) = process_commit();
        let checksum = filled.map_or(0, |filled| {
            filled
                .as_raw()
                .iter()
                .fold(SEED, |state, &byte| hash(state, u64::from(byte)))
        });
        println!(
            "PROBE {elapsed:>5} ms  peak {:>5} MiB  result {checksum:016x}",
            peak.saturating_sub(baseline) / (1024 * 1024),
        );
    }

    /// Committed memory of the process now and its peak.
    #[cfg(windows)]
    fn process_commit() -> (usize, usize) {
        use windows::Win32::System::ProcessStatus::{
            GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
        };
        use windows::Win32::System::Threading::GetCurrentProcess;

        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        // SAFETY: the current-process pseudo-handle needs no closing, and the buffer is a local
        // struct of exactly the size passed.
        let read = unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                &mut counters,
                size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            )
        };
        if read.is_err() {
            return (0, 0);
        }
        (counters.PagefileUsage, counters.PeakPagefileUsage)
    }

    #[test]
    fn a_fully_masked_image_is_left_alone() {
        let image = striped(32, 32);
        let mask = vec![255u8; 32 * 32];

        assert_eq!(
            content_aware_fill(&image, &mask).into_raw(),
            image.into_raw()
        );
    }
}
