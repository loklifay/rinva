//! Content-aware scaling by seam removal and duplication (Avidan, Shamir, "Seam Carving for
//! Content-Aware Image Resizing", SIGGRAPH 2007).
//!
//! A seam is an 8-connected one-pixel-per-row path of least total gradient energy, found by
//! dynamic programming. Shrinking removes seams one by one; enlarging finds the k best seams on a
//! shrinking copy and duplicates each. Height is changed on the transposed image.

use crate::inpaint::ProgressFn;
use fast_image_resize as fir;
use image::RgbaImage;
use rayon::prelude::*;

/// Tallest image seams are searched on; taller images are row-averaged and the path is
/// interpolated back. Also keeps path costs within `u32`: `512 · (4080 + 65280)` cannot overflow.
const SEARCH_ROWS: usize = 512;

/// Energy added per unit of protection (0-255): a fully protected pixel costs 16 times the
/// largest color step, so seams avoid it whenever a detour exists.
const PROTECT_WEIGHT: u32 = 256;

pub struct ScaleOptions<'a> {
    /// Share of the size change done by seams, 0-1; ordinary resampling does the rest.
    pub amount: f32,
    /// One byte per source pixel; 255 keeps seams out.
    pub protect: Option<&'a [u8]>,
    /// Protects skin tones.
    pub protect_skin: bool,
    /// Receives the completed share; returning `false` stops the work.
    pub progress: Option<ProgressFn<'a>>,
}

impl Default for ScaleOptions<'_> {
    fn default() -> Self {
        Self {
            amount: 1.0,
            protect: None,
            protect_skin: false,
            progress: None,
        }
    }
}

#[derive(Debug)]
pub enum ScaleError {
    /// Stopped by [`ScaleOptions::progress`].
    Cancelled,
    /// Resampling of the part not done by seams failed.
    Resample(String),
}

/// Scales the image to `width × height` preserving content.
pub fn content_aware_scale(
    image: &RgbaImage,
    width: u32,
    height: u32,
    options: &ScaleOptions,
) -> Result<RgbaImage, ScaleError> {
    let (width, height) = (width.max(1), height.max(1));
    let source = Plane::new(image, options);
    let amount = if options.amount.is_finite() {
        options.amount.clamp(0.0, 1.0)
    } else {
        1.0
    };
    let carved_side = |from: usize, to: u32| {
        let to = to as f32;
        let from_side = from as f32;
        ((from_side + (to - from_side) * amount).round() as usize).max(1)
    };
    let carved_width = carved_side(source.width, width);
    let carved_height = carved_side(source.height, height);

    let mut ticker = Ticker {
        done: 0,
        total: source.width.abs_diff(carved_width) + source.height.abs_diff(carved_height),
        progress: options.progress,
    };
    if !ticker.report() {
        return Err(ScaleError::Cancelled);
    }
    // A shrinking height goes before a growing width, or the plane between them outgrows both.
    let height_first = carved_width > source.width && carved_height < source.height;
    let carved = if height_first {
        carve_height(source, carved_height, &mut ticker)
            .and_then(|low| carve_width(low, carved_width, &mut ticker))
    } else {
        carve_width(source, carved_width, &mut ticker)
            .and_then(|wide| carve_height(wide, carved_height, &mut ticker))
    };
    carved
        .ok_or(ScaleError::Cancelled)?
        .into_image(width, height)
}

fn carve_height(plane: Plane, target: usize, ticker: &mut Ticker) -> Option<Plane> {
    if target == plane.height {
        return Some(plane);
    }
    Some(carve_width(plane.transposed(), target, ticker)?.transposed())
}

struct Ticker<'a> {
    done: usize,
    total: usize,
    progress: Option<ProgressFn<'a>>,
}

impl Ticker<'_> {
    fn report(&self) -> bool {
        let share = if self.total == 0 {
            1.0
        } else {
            self.done as f32 / self.total as f32
        };
        self.progress.is_none_or(|progress| progress(share))
    }

    fn tick(&mut self) -> bool {
        self.done += 1;
        self.report()
    }
}

/// Working image: pixels plus the optional per-pixel protection byte.
struct Plane {
    width: usize,
    height: usize,
    pixels: Vec<[u8; 4]>,
    protect: Option<Vec<u8>>,
}

impl Plane {
    fn new(image: &RgbaImage, options: &ScaleOptions) -> Self {
        let (width, height) = (image.width() as usize, image.height() as usize);
        let pixels: Vec<[u8; 4]> = image.pixels().map(|pixel| pixel.0).collect();
        let given = options.protect.filter(|mask| mask.len() == pixels.len());
        let protect = match (given, options.protect_skin) {
            (None, false) => None,
            (given, skin) => Some(
                pixels
                    .par_iter()
                    .enumerate()
                    .map(|(index, pixel)| {
                        let user = given.map_or(0, |mask| mask[index]);
                        if skin && is_skin(*pixel) { 255 } else { user }
                    })
                    .collect(),
            ),
        };
        Self {
            width,
            height,
            pixels,
            protect,
        }
    }

    fn transposed(self) -> Self {
        Self {
            width: self.height,
            height: self.width,
            pixels: transpose(&self.pixels, self.width, self.height),
            protect: self
                .protect
                .as_ref()
                .map(|mask| transpose(mask, self.width, self.height)),
        }
    }

    /// Result at `width × height`; resampling covers what seams left ([`ScaleOptions::amount`]).
    fn into_image(self, width: u32, height: u32) -> Result<RgbaImage, ScaleError> {
        let raw: Vec<u8> = self.pixels.into_iter().flatten().collect();
        let (from_width, from_height) = (self.width as u32, self.height as u32);
        let raw = if (from_width, from_height) == (width, height) {
            raw
        } else {
            resample(raw, from_width, from_height, width, height)?
        };
        RgbaImage::from_raw(width, height, raw)
            .ok_or_else(|| ScaleError::Resample("Scaled pixels do not match their size".into()))
    }
}

fn transpose<T: Copy + Default + Send + Sync>(values: &[T], width: usize, height: usize) -> Vec<T> {
    let mut out = vec![T::default(); values.len()];
    out.par_chunks_mut(height.max(1))
        .enumerate()
        .for_each(|(x, column)| {
            for (y, value) in column.iter_mut().enumerate() {
                *value = values[y * width + x];
            }
        });
    out
}

/// Resamples in premultiplied alpha so transparent neighbours do not bleed color into edges.
fn resample(
    raw: Vec<u8>,
    from_width: u32,
    from_height: u32,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, ScaleError> {
    let source =
        fir::images::TypedImageRef::<fir::pixels::U8x4>::from_buffer(from_width, from_height, &raw)
            .map_err(|error| ScaleError::Resample(error.to_string()))?;
    let mut resampled = vec![0; width as usize * height as usize * 4];
    let mut target =
        fir::images::TypedImage::<fir::pixels::U8x4>::from_buffer(width, height, &mut resampled)
            .map_err(|error| ScaleError::Resample(error.to_string()))?;
    let options = fir::ResizeOptions::new()
        .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::CatmullRom));
    fir::Resizer::new()
        .resize_typed(&source, &mut target, &options)
        .map_err(|error| ScaleError::Resample(error.to_string()))?;
    Ok(resampled)
}

/// Skin-tone rule of Kovac et al. (2003) on the color channels.
fn is_skin([red, green, blue, alpha]: [u8; 4]) -> bool {
    let (red, green, blue) = (i32::from(red), i32::from(green), i32::from(blue));
    let spread = red.max(green).max(blue) - red.min(green).min(blue);
    alpha > 0
        && red > 95
        && green > 40
        && blue > 20
        && spread > 15
        && (red - green).abs() > 15
        && red > green
        && red > blue
}

/// Changes the width to `target` by removing or duplicating vertical seams.
fn carve_width(plane: Plane, target: usize, ticker: &mut Ticker) -> Option<Plane> {
    if target < plane.width {
        let columns = find_seams(&plane, plane.width - target, ticker)?;
        return Some(remove_columns(plane, &columns));
    }
    let mut plane = plane;
    while plane.width < target {
        let count = (target - plane.width).min((plane.width / 2).max(1));
        let columns = find_seams(&plane, count, ticker)?;
        plane = duplicate_columns(plane, &columns);
    }
    Some(plane)
}

/// Energy features: color premultiplied by alpha, plus alpha. The color of a transparent pixel is
/// arbitrary and must not produce edges.
fn feature([red, green, blue, alpha]: [u8; 4]) -> [u8; 4] {
    let scale = |channel: u8| ((u32::from(channel) * u32::from(alpha) + 127) / 255) as u8;
    [scale(red), scale(green), scale(blue), alpha]
}

/// The `count` lowest-energy seams.
fn find_seams(plane: &Plane, count: usize, ticker: &mut Ticker) -> Option<Seams> {
    let (width, height) = (plane.width, plane.height);
    let step = height.div_ceil(SEARCH_ROWS).max(1);
    let search_height = height.div_ceil(step);

    let mut features = vec![[0u8; 4]; width * search_height];
    let mut protect = plane
        .protect
        .as_ref()
        .map(|_| vec![0u8; width * search_height]);
    features
        .par_chunks_mut(width)
        .enumerate()
        .for_each(|(row, out)| {
            let rows = row * step..((row + 1) * step).min(height);
            let count = rows.len() as u32;
            for (x, value) in out.iter_mut().enumerate() {
                let mut sum = [0u32; 4];
                for y in rows.clone() {
                    let pixel = feature(plane.pixels[y * width + x]);
                    for (total, channel) in sum.iter_mut().zip(pixel) {
                        *total += u32::from(channel);
                    }
                }
                *value = sum.map(|total| ((total + count / 2) / count) as u8);
            }
        });
    if let (Some(out), Some(mask)) = (protect.as_mut(), plane.protect.as_ref()) {
        out.par_chunks_mut(width)
            .enumerate()
            .for_each(|(row, out)| {
                let rows = row * step..((row + 1) * step).min(height);
                let count = rows.len() as u32;
                for (x, value) in out.iter_mut().enumerate() {
                    let total: u32 = rows.clone().map(|y| u32::from(mask[y * width + x])).sum();
                    *value = ((total + count / 2) / count) as u8;
                }
            });
    }

    let mut carver = Carver::new(&features, protect.as_deref(), width, search_height);
    let mut by_row = vec![Vec::with_capacity(count); search_height];
    for _ in 0..count {
        if !ticker.tick() {
            return None;
        }
        for (row, column) in by_row.iter_mut().zip(carver.remove_seam()) {
            row.push(column);
        }
    }
    for row in &mut by_row {
        row.sort_unstable();
    }
    Some(Seams {
        by_row,
        step,
        width,
        height,
    })
}

/// Seams found on averaged rows, interpolated to a real row only while that row is rebuilt.
struct Seams {
    /// Ascending seam columns of each searched row.
    by_row: Vec<Vec<u32>>,
    /// Real rows averaged into one searched row.
    step: usize,
    width: usize,
    height: usize,
}

impl Seams {
    fn count(&self) -> usize {
        self.by_row.first().map_or(0, Vec::len)
    }

    /// Ascending seam columns of real row `y`, interpolated into `scratch` between the nearest
    /// searched rows and spread to be strictly increasing so no two seams share a pixel.
    fn row<'s>(&'s self, y: usize, scratch: &'s mut Vec<u32>) -> &'s [u32] {
        if self.step == 1 {
            return &self.by_row[y];
        }
        let last = self.by_row.len().saturating_sub(1);
        let position = ((y as f32 + 0.5) / self.step as f32 - 0.5).max(0.0);
        let lower = (position.floor() as usize).min(last);
        let upper = (lower + 1).min(last);
        let blend = (position - lower as f32).clamp(0.0, 1.0);
        let (from, to) = (&self.by_row[lower], &self.by_row[upper]);
        let count = from.len();
        let mut next_free = 0usize;
        scratch.clear();
        scratch.extend(from.iter().zip(to).enumerate().map(|(index, (&a, &b))| {
            let guess = (a as f32 + (b as f32 - a as f32) * blend).round() as usize;
            let highest = self.width - (count - index);
            let column = guess.clamp(next_free, highest);
            next_free = column + 1;
            column as u32
        }));
        scratch
    }
}

fn remove_columns(plane: Plane, seams: &Seams) -> Plane {
    let new_width = plane.width - seams.count();
    Plane {
        width: new_width,
        height: plane.height,
        pixels: rebuild_rows(&plane.pixels, plane.width, new_width, seams, skip_row),
        protect: plane
            .protect
            .as_deref()
            .map(|mask| rebuild_rows(mask, plane.width, new_width, seams, skip_row)),
    }
}

/// Inserts after each seam column its average with the right neighbour; the new pixel inherits
/// the seam pixel's protection.
fn duplicate_columns(plane: Plane, seams: &Seams) -> Plane {
    let new_width = plane.width + seams.count();
    Plane {
        width: new_width,
        height: plane.height,
        pixels: rebuild_rows(
            &plane.pixels,
            plane.width,
            new_width,
            seams,
            |source, out, row| {
                repeat_row(source, out, row, average);
            },
        ),
        protect: plane.protect.as_deref().map(|mask| {
            rebuild_rows(mask, plane.width, new_width, seams, |source, out, row| {
                repeat_row(source, out, row, |value, _| value);
            })
        }),
    }
}

fn rebuild_rows<T: Copy + Default + Send + Sync>(
    values: &[T],
    width: usize,
    new_width: usize,
    seams: &Seams,
    build: impl Fn(&[T], &mut [T], &[u32]) + Send + Sync,
) -> Vec<T> {
    let mut out = vec![T::default(); new_width * seams.height];
    out.par_chunks_mut(new_width)
        .zip(values.par_chunks(width))
        .enumerate()
        .for_each_init(
            || Vec::with_capacity(seams.count()),
            |scratch, (y, (out, source))| build(source, out, seams.row(y, scratch)),
        );
    out
}

/// Copies the row without the ascending columns in `row`.
fn skip_row<T: Copy>(source: &[T], out: &mut [T], row: &[u32]) {
    let mut at = 0;
    let mut from = 0;
    for &column in row {
        let column = column as usize;
        let run = column - from;
        out[at..at + run].copy_from_slice(&source[from..column]);
        at += run;
        from = column + 1;
    }
    out[at..].copy_from_slice(&source[from..]);
}

/// Copies the row, inserting `insert(pixel, right neighbour)` after each column in `row`.
fn repeat_row<T: Copy>(source: &[T], out: &mut [T], row: &[u32], insert: impl Fn(T, T) -> T) {
    let mut at = 0;
    let mut seams = row.iter().peekable();
    for (x, &value) in source.iter().enumerate() {
        out[at] = value;
        at += 1;
        if seams.next_if(|&&column| column as usize == x).is_some() {
            out[at] = insert(value, source[(x + 1).min(source.len() - 1)]);
            at += 1;
        }
    }
}

/// Alpha-weighted average, so a transparent neighbour does not tint the inserted pixel.
fn average(left: [u8; 4], right: [u8; 4]) -> [u8; 4] {
    let (left_alpha, right_alpha) = (u32::from(left[3]), u32::from(right[3]));
    let weight = left_alpha + right_alpha;
    let mix = |a: u8, b: u8| {
        let blended = (u32::from(a) * left_alpha + u32::from(b) * right_alpha + weight / 2)
            .checked_div(weight)
            .unwrap_or_else(|| (u32::from(a) + u32::from(b)).div_ceil(2));
        blended as u8
    };
    [
        mix(left[0], right[0]),
        mix(left[1], right[1]),
        mix(left[2], right[2]),
        weight.div_ceil(2) as u8,
    ]
}

/// Removes seams one by one without moving pixels, recomputing only what a seam touched. Rows
/// have stride `width`; row `y` occupies `offset[y]..offset[y] + live`.
struct Carver<'a> {
    features: &'a [[u8; 4]],
    protect: Option<&'a [u8]>,
    width: usize,
    height: usize,
    live: usize,
    offset: Vec<usize>,
    column: Vec<u32>,
    energy: Vec<u32>,
    /// Cost of the cheapest path from the top row to the pixel.
    cost: Vec<u32>,
}

/// Read-only inputs of the pixel energy, split from the buffers being written meanwhile.
struct EnergyView<'b> {
    features: &'b [[u8; 4]],
    protect: Option<&'b [u8]>,
    width: usize,
    height: usize,
    live: usize,
    offset: &'b [usize],
    column: &'b [u32],
}

impl EnergyView<'_> {
    fn source(&self, x: usize, y: usize) -> usize {
        y * self.width + self.column[y * self.width + self.offset[y] + x] as usize
    }

    /// Sum over channels of the differences to the four neighbours in the current, already carved
    /// layout. One-sided differences are used because a central one is zero on a one-pixel line.
    fn at(&self, x: usize, y: usize) -> u32 {
        let centre = self.source(x, y);
        let neighbours = [
            self.source(x.saturating_sub(1), y),
            self.source((x + 1).min(self.live - 1), y),
            self.source(x, y.saturating_sub(1)),
            self.source(x, (y + 1).min(self.height - 1)),
        ];
        let value = self.features[centre];
        let mut energy = 0u32;
        for neighbour in neighbours {
            let other = self.features[neighbour];
            for channel in 0..4 {
                energy += u32::from(value[channel].abs_diff(other[channel]));
            }
        }
        energy
            + self
                .protect
                .map_or(0, |mask| u32::from(mask[centre]) * PROTECT_WEIGHT)
    }
}

/// Energy plus the cheapest of the three parents in the row above.
fn path_cost(above: &[u32], x: usize, energy: u32) -> u32 {
    let mut best = above[x];
    if x > 0 {
        best = best.min(above[x - 1]);
    }
    if let Some(&right) = above.get(x + 1) {
        best = best.min(right);
    }
    best + energy
}

impl<'a> Carver<'a> {
    fn new(
        features: &'a [[u8; 4]],
        protect: Option<&'a [u8]>,
        width: usize,
        height: usize,
    ) -> Self {
        let offset = vec![0; height];
        let column: Vec<u32> = (0..height).flat_map(|_| 0..width as u32).collect();
        let mut energy = vec![0u32; width * height];
        {
            let view = EnergyView {
                features,
                protect,
                width,
                height,
                live: width,
                offset: &offset,
                column: &column,
            };
            energy
                .par_chunks_mut(width)
                .enumerate()
                .for_each(|(y, row)| {
                    for (x, value) in row.iter_mut().enumerate() {
                        *value = view.at(x, y);
                    }
                });
        }
        let mut carver = Self {
            features,
            protect,
            width,
            height,
            live: width,
            offset,
            column,
            energy,
            cost: vec![0u32; width * height],
        };
        carver.fill_costs();
        carver
    }

    fn row(&self, y: usize) -> std::ops::Range<usize> {
        let start = y * self.width + self.offset[y];
        start..start + self.live
    }

    fn fill_costs(&mut self) {
        for y in 0..self.height {
            let row = self.row(y);
            if y == 0 {
                self.cost[row.clone()].copy_from_slice(&self.energy[row]);
                continue;
            }
            let above_range = self.row(y - 1);
            let (head, tail) = self.cost.split_at_mut(row.start);
            let above = &head[above_range];
            let energy = &self.energy[row.clone()];
            for (x, out) in tail[..self.live].iter_mut().enumerate() {
                *out = path_cost(above, x, energy[x]);
            }
        }
    }

    /// Cheapest seam in the current layout. Ties break to the leftmost bottom end, then
    /// straight up, left, right.
    fn cheapest_seam(&self) -> Vec<usize> {
        let mut seam = vec![0usize; self.height];
        let bottom = &self.cost[self.row(self.height - 1)];
        let mut x = bottom
            .iter()
            .enumerate()
            .min_by_key(|&(index, &cost)| (cost, index))
            .map_or(0, |(index, _)| index);
        for y in (0..self.height).rev() {
            seam[y] = x;
            if y == 0 {
                break;
            }
            let above = &self.cost[self.row(y - 1)];
            let mut best = x;
            if x > 0 && above[x - 1] < above[best] {
                best = x - 1;
            }
            if x + 1 < self.live && above[x + 1] < above[best] {
                best = x + 1;
            }
            x = best;
        }
        seam
    }

    /// Removes the cheapest seam and returns the source columns of its pixels.
    fn remove_seam(&mut self) -> Vec<u32> {
        if self.live == 0 || self.height == 0 {
            return vec![0; self.height];
        }
        let seam = self.cheapest_seam();
        let removed = seam
            .iter()
            .enumerate()
            .map(|(y, &x)| self.column[self.row(y).start + x])
            .collect();
        self.shift(&seam);
        self.live -= 1;
        if self.live > 0 {
            self.update_energy(&seam);
            self.update_costs(&seam);
        }
        removed
    }

    fn shift(&mut self, seam: &[usize]) {
        let live = self.live;
        self.energy
            .par_chunks_mut(self.width)
            .zip(self.column.par_chunks_mut(self.width))
            .zip(self.cost.par_chunks_mut(self.width))
            .zip(self.offset.par_iter_mut())
            .zip(seam.par_iter())
            .for_each(|((((energy, column), cost), offset), &x)| {
                let start = *offset;
                if x < live - 1 - x {
                    energy.copy_within(start..start + x, start + 1);
                    column.copy_within(start..start + x, start + 1);
                    cost.copy_within(start..start + x, start + 1);
                    *offset = start + 1;
                } else {
                    energy.copy_within(start + x + 1..start + live, start + x);
                    column.copy_within(start + x + 1..start + live, start + x);
                    cost.copy_within(start + x + 1..start + live, start + x);
                }
            });
    }

    /// Positions in row `y` a seam may have affected: those between the seam positions in rows
    /// `y - 1..=y + 1`, post-removal, with one pixel of margin per side.
    fn touched(&self, seam: &[usize], y: usize) -> (usize, usize) {
        let near = &seam[y.saturating_sub(1)..(y + 2).min(self.height)];
        let low = near.iter().copied().min().unwrap_or(0);
        let high = near.iter().copied().max().unwrap_or(0);
        (low.saturating_sub(1), (high + 1).min(self.live - 1))
    }

    fn update_energy(&mut self, seam: &[usize]) {
        let view = EnergyView {
            features: self.features,
            protect: self.protect,
            width: self.width,
            height: self.height,
            live: self.live,
            offset: &self.offset,
            column: &self.column,
        };
        for y in 0..self.height {
            let (low, high) = self.touched(seam, y);
            let start = y * self.width + self.offset[y];
            for x in low..=high {
                self.energy[start + x] = view.at(x, y);
            }
        }
    }

    /// Recomputes costs near the seam ([`Self::touched`]) and below changed costs of the row above;
    /// elsewhere they move with the pixel, so the result equals a full recount bit for bit.
    fn update_costs(&mut self, seam: &[usize]) {
        let mut changed: Option<(usize, usize)> = None;
        let mut fresh = Vec::new();
        for y in 0..self.height {
            let (mut low, mut high) = self.touched(seam, y);
            if let Some((first, last)) = changed {
                low = low.min(first.saturating_sub(1));
                high = high.max((last + 1).min(self.live - 1));
            }
            let row = self.row(y);
            fresh.clear();
            if y == 0 {
                fresh.extend_from_slice(&self.energy[row.start + low..=row.start + high]);
            } else {
                let above = &self.cost[self.row(y - 1)];
                let energy = &self.energy[row.clone()];
                fresh.extend((low..=high).map(|x| path_cost(above, x, energy[x])));
            }
            let stored = &mut self.cost[row.start + low..=row.start + high];
            let first = fresh.iter().zip(stored.iter()).position(|(a, b)| a != b);
            changed = first.map(|first| {
                let last = fresh
                    .iter()
                    .zip(stored.iter())
                    .rposition(|(a, b)| a != b)
                    .unwrap_or(first);
                stored[first..=last].copy_from_slice(&fresh[first..=last]);
                (low + first, low + last)
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(width: usize, height: usize) -> Vec<[u8; 4]> {
        (0..width * height)
            .map(|index| {
                let mut value = (index as u32).wrapping_mul(0x9E37_79B9);
                value ^= value >> 15;
                value = value.wrapping_mul(0x85EB_CA6B);
                value ^= value >> 13;
                let [a, b, c, _] = value.to_le_bytes();
                [a, b, c, 255]
            })
            .collect()
    }

    #[test]
    fn incremental_costs_match_a_full_recount() {
        let (width, height) = (37, 23);
        let features = noise(width, height);
        let protect: Vec<u8> = (0..width * height)
            .map(|index| (index % 7 * 40) as u8)
            .collect();
        let mut carver = Carver::new(&features, Some(&protect), width, height);
        for _ in 0..20 {
            carver.remove_seam();
            let incremental = carver.cost.clone();
            let energy = carver.energy.clone();
            carver.fill_costs();
            for y in 0..height {
                let row = carver.row(y);
                assert_eq!(
                    incremental[row.clone()],
                    carver.cost[row.clone()],
                    "row {y}"
                );
                let view = EnergyView {
                    features: &features,
                    protect: Some(&protect),
                    width,
                    height,
                    live: carver.live,
                    offset: &carver.offset,
                    column: &carver.column,
                };
                let recounted: Vec<u32> = (0..carver.live).map(|x| view.at(x, y)).collect();
                assert_eq!(energy[row], recounted[..], "energy row {y}");
            }
        }
    }
}
