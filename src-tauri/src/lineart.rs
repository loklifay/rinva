//! Line-art fill: filling the area between lines with gap closing, and coloring enclosed areas
//! from color hints.
//!
//! Both operations decide where an area ends and rely on the exact Euclidean distance to lines
//! (Felzenszwalb and Huttenlocher, 2012). A gap of up to `gap` pixels is a place within half the
//! gap of a line; a fill does not cross it and coloring meets the neighboring color there.

use rayon::prelude::*;
use std::collections::{HashMap, VecDeque};

/// RGBA pixels of an image, row by row.
#[derive(Clone, Copy)]
pub struct Pixels<'a> {
    pixels: &'a [[u8; 4]],
    width: usize,
    height: usize,
}

impl<'a> Pixels<'a> {
    /// `None` if the buffer length is not `width × height × 4`.
    #[must_use]
    pub fn new(data: &'a [u8], width: usize, height: usize) -> Option<Self> {
        let len = width.checked_mul(height)?.checked_mul(4)?;
        if len != data.len() {
            return None;
        }
        Some(Self {
            pixels: data.as_chunks::<4>().0,
            width,
            height,
        })
    }
}

/// Rectangle in image pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: usize,
    pub y: usize,
    pub width: usize,
    pub height: usize,
}

impl Rect {
    fn grown(self, margin: usize, width: usize, height: usize) -> Self {
        let x = self.x.saturating_sub(margin);
        let y = self.y.saturating_sub(margin);
        Self {
            x,
            y,
            width: (self.x + self.width + margin).min(width) - x,
            height: (self.y + self.height + margin).min(height) - y,
        }
    }

    fn global(&self, local: usize, stride: usize) -> usize {
        (self.y + local / self.width) * stride + self.x + local % self.width
    }
}

/// Parameters of a click fill.
#[derive(Clone, Copy, Debug)]
pub struct FillRequest {
    pub x: usize,
    pub y: usize,
    /// Largest per-channel difference at which a pixel is still filled.
    pub tolerance: u8,
    /// Fill only the area connected to the point, or all similar pixels of the image.
    pub contiguous: bool,
    /// The fill does not cross line breaks up to this many pixels wide; 0 disables it.
    pub gap: usize,
    /// How many pixels the fill extends under the line.
    pub expand: usize,
}

/// Fill coverage: one byte per pixel inside `rect`, zero outside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Coverage {
    pub rect: Rect,
    pub alpha: Vec<u8>,
}

impl Coverage {
    fn empty() -> Self {
        Self {
            rect: Rect {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            alpha: Vec::new(),
        }
    }
}

/// Largest per-channel difference, alpha included, as in a magic wand. Two transparent pixels
/// are equal whatever their color.
fn difference(a: [u8; 4], b: [u8; 4]) -> u8 {
    if a[3] == 0 && b[3] == 0 {
        return 0;
    }
    a.iter()
        .zip(b)
        .map(|(left, right)| left.abs_diff(right))
        .max()
        .unwrap_or(0)
}

/// Coverage of a click fill at a point; `None` if the point is outside the image. Coverage is
/// full inside the area and soft at the outer edge of the expansion.
#[must_use]
pub fn fill_region(image: Pixels<'_>, request: &FillRequest) -> Option<Coverage> {
    let FillRequest {
        x,
        y,
        tolerance,
        contiguous,
        gap,
        expand,
    } = *request;
    let Pixels {
        pixels,
        width,
        height,
    } = image;
    if x >= width || y >= height {
        return None;
    }
    let start = y * width + x;
    let seed = pixels[start];
    // Computed per visited pixel: a small contiguous area must not cost a pass over the image.
    let difference_at = |index: usize| difference(pixels[index], seed);

    let region = if contiguous {
        let region = flood(width, height, start, |index| {
            difference_at(index) <= tolerance
        });
        if gap > 0 {
            close_gaps(region, width, height, start, gap)
        } else {
            region
        }
    } else {
        pixels
            .par_iter()
            .map(|pixel| difference(*pixel, seed) <= tolerance)
            .collect()
    };
    Some(grow(&region, difference_at, width, height, expand))
}

/// Connected area around `start`, filled in row spans; only a span's neighbors above and below
/// are queued.
fn flood(width: usize, height: usize, start: usize, inside: impl Fn(usize) -> bool) -> Vec<bool> {
    let mut filled = vec![false; width * height];
    let mut spans = vec![start];

    while let Some(index) = spans.pop() {
        if filled[index] || !inside(index) {
            continue;
        }
        let row = index - index % width;
        let mut left = index % width;
        while left > 0 && !filled[row + left - 1] && inside(row + left - 1) {
            left -= 1;
        }
        let mut right = index % width;
        while right + 1 < width && !filled[row + right + 1] && inside(row + right + 1) {
            right += 1;
        }
        filled[row + left..=row + right].fill(true);

        let y = index / width;
        for neighbour in [y.checked_sub(1), (y + 1 < height).then_some(y + 1)]
            .into_iter()
            .flatten()
        {
            let base = neighbour * width;
            let mut column = left;
            while column <= right {
                if !filled[base + column] && inside(base + column) {
                    spans.push(base + column);
                    while column <= right && !filled[base + column] && inside(base + column) {
                        column += 1;
                    }
                } else {
                    column += 1;
                }
            }
        }
    }
    filled
}

/// Bounding box of marked pixels; `None` if none are marked.
fn bounds(marked: &[bool], width: usize) -> Option<Rect> {
    let mut left = usize::MAX;
    let mut top = usize::MAX;
    let mut right = 0;
    let mut bottom = 0;
    for (row_index, row) in marked.chunks(width).enumerate() {
        let Some(first) = row.iter().position(|&value| value) else {
            continue;
        };
        let last = row.iter().rposition(|&value| value).unwrap_or(first);
        left = left.min(first);
        right = right.max(last + 1);
        top = top.min(row_index);
        bottom = row_index + 1;
    }
    (left != usize::MAX).then(|| Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

/// Edge-adjacent neighbors of a pixel inside a `width × height` image.
fn neighbours(index: usize, width: usize, height: usize) -> impl Iterator<Item = usize> {
    let (x, y) = (index % width, index / width);
    [
        (x > 0).then(|| index - 1),
        (x + 1 < width).then(|| index + 1),
        (y > 0).then(|| index - width),
        (y + 1 < height).then(|| index + width),
    ]
    .into_iter()
    .flatten()
}

/// `region` without what lies beyond gaps up to `gap` wide. The core (pixels farther than half a
/// gap from the outside) splits at breaks, then a wave from all pieces claims each pixel.
fn close_gaps(
    region: Vec<bool>,
    width: usize,
    height: usize,
    start: usize,
    gap: usize,
) -> Vec<bool> {
    let Some(rect) = bounds(&region, width) else {
        return region;
    };
    let distances = squared_distances(rect.width, rect.height, Edge::Line, |local| {
        !region[rect.global(local, width)]
    });
    let reach = ((gap + 1) * (gap + 1)) as f32;
    let core = |local: usize| region[rect.global(local, width)] && 4.0 * distances[local] > reach;

    let mut labels = vec![0u32; rect.width * rect.height];
    // Pixel indices of an image within the side limit fit in `u32`.
    let mut wave: Vec<u32> = Vec::new();
    let mut label = 0;
    for first in 0..labels.len() {
        if labels[first] != 0 || !core(first) {
            continue;
        }
        label += 1;
        labels[first] = label;
        let mut at = wave.len();
        wave.push(first as u32);
        while let Some(&pixel) = wave.get(at) {
            at += 1;
            for next in neighbours(pixel as usize, rect.width, rect.height) {
                if labels[next] == 0 && core(next) {
                    labels[next] = label;
                    wave.push(next as u32);
                }
            }
        }
    }
    drop(distances);
    if label == 0 {
        return region;
    }

    let mut at = 0;
    while let Some(&pixel) = wave.get(at) {
        at += 1;
        let pixel = pixel as usize;
        for next in neighbours(pixel, rect.width, rect.height) {
            if labels[next] == 0 && region[rect.global(next, width)] {
                labels[next] = labels[pixel];
                wave.push(next as u32);
            }
        }
    }
    drop(wave);

    let seed = labels[(start / width - rect.y) * rect.width + start % width - rect.x];
    let mut closed = vec![false; width * height];
    for (local, &owner) in labels.iter().enumerate() {
        if owner == seed {
            closed[rect.global(local, width)] = true;
        }
    }
    closed
}

/// Coverage of the region expanded by `expand` pixels. A step is allowed only to a neighbor that
/// differs from the sample at least as much, so expansion stops mid-line and thin lines do not leak.
fn grow(
    region: &[bool],
    difference_at: impl Fn(usize) -> u8,
    width: usize,
    height: usize,
    expand: usize,
) -> Coverage {
    let Some(rect) = bounds(region, width) else {
        return Coverage::empty();
    };
    if expand == 0 {
        let alpha = (0..rect.width * rect.height)
            .map(|local| {
                if region[rect.global(local, width)] {
                    255
                } else {
                    0
                }
            })
            .collect();
        return Coverage { rect, alpha };
    }

    let window = rect.grown(expand + 1, width, height);
    let distances = squared_distances(window.width, window.height, Edge::Open, |local| {
        region[window.global(local, width)]
    });
    let reach = expand as f32 + 0.5;
    let mut alpha = vec![0u8; window.width * window.height];
    let mut wave = Vec::new();
    for (local, value) in alpha.iter_mut().enumerate() {
        if region[window.global(local, width)] {
            *value = 255;
            wave.push(local);
        }
    }
    let mut at = 0;
    while let Some(&pixel) = wave.get(at) {
        at += 1;
        let level = difference_at(window.global(pixel, width));
        for next in neighbours(pixel, window.width, window.height) {
            if alpha[next] != 0 || difference_at(window.global(next, width)) < level {
                continue;
            }
            let share = (reach - distances[next].sqrt()).clamp(0.0, 1.0);
            let value = (share * 255.0).round() as u8;
            if value > 0 {
                alpha[next] = value;
                wave.push(next);
            }
        }
    }

    let covered: Vec<bool> = alpha.iter().map(|&value| value > 0).collect();
    let Some(inner) = bounds(&covered, window.width) else {
        return Coverage::empty();
    };
    let cropped = (0..inner.width * inner.height)
        .map(|local| alpha[inner.global(local, window.width)])
        .collect();
    Coverage {
        rect: Rect {
            x: window.x + inner.x,
            y: window.y + inner.y,
            ..inner
        },
        alpha: cropped,
    }
}

/// What lies beyond the image edge when measuring distance.
#[derive(Clone, Copy)]
enum Edge {
    /// The edge is a line, measured like a stroke.
    Line,
    /// Nothing lies beyond the edge.
    Open,
}

/// Squared Euclidean distance from each pixel to the nearest pixel where `is_site` is true;
/// infinity if there is none.
fn squared_distances(
    width: usize,
    height: usize,
    edge: Edge,
    is_site: impl Fn(usize) -> bool,
) -> Vec<f32> {
    let mut out = vec![0f32; width * height];
    ColumnDistances::new(width, height, edge, is_site)
        .finish_rows(&mut out, |row, distances| row.copy_from_slice(distances));
    out
}

/// First pass of the exact Felzenszwalb-Huttenlocher algorithm: distance to the nearest site in
/// the same column. [`Self::finish_rows`] is the second pass, per row, with no full-size buffer.
struct ColumnDistances {
    /// Column distance within a `pad` border; `u32::MAX` if the column has no sites.
    vertical: Vec<u32>,
    width: usize,
    pad: usize,
}

impl ColumnDistances {
    fn new(width: usize, height: usize, edge: Edge, is_site: impl Fn(usize) -> bool) -> Self {
        let pad = match edge {
            Edge::Line => 1,
            Edge::Open => 0,
        };
        let (padded_width, padded_height) = (width + 2 * pad, height + 2 * pad);
        let site = |x: usize, y: usize| {
            let inner = x >= pad && y >= pad && x < width + pad && y < height + pad;
            !inner || is_site((y - pad) * width + x - pad)
        };

        let mut vertical = vec![u32::MAX; padded_width * padded_height];
        if width == 0 || height == 0 {
            return Self {
                vertical,
                width,
                pad,
            };
        }
        for x in 0..padded_width {
            let mut last = None;
            for y in 0..padded_height {
                if site(x, y) {
                    last = Some(y);
                }
                if let Some(at) = last {
                    vertical[y * padded_width + x] = (y - at) as u32;
                }
            }
            let mut next = None;
            for y in (0..padded_height).rev() {
                if site(x, y) {
                    next = Some(y);
                }
                if let Some(at) = next {
                    let index = y * padded_width + x;
                    vertical[index] = vertical[index].min((at - y) as u32);
                }
            }
        }
        Self {
            vertical,
            width,
            pad,
        }
    }

    /// Completes distances row by row, passing `apply` the `out` row with its squared distances.
    fn finish_rows<T: Send>(&self, out: &mut [T], apply: impl Fn(&mut [T], &[f32]) + Sync) {
        let width = self.width;
        if width == 0 {
            return;
        }
        let padded_width = width + 2 * self.pad;
        out.par_chunks_mut(width).enumerate().for_each_init(
            || Envelope::with_capacity(padded_width, width),
            |envelope, (y, row)| {
                let start = (y + self.pad) * padded_width;
                let line = &self.vertical[start..start + padded_width];
                apply(row, envelope.solve(line, self.pad, width));
            },
        );
    }
}

/// Second-pass buffers shared by all rows of one Rayon task.
struct Envelope {
    squared: Vec<f64>,
    parabolas: Vec<usize>,
    starts: Vec<f64>,
    row: Vec<f32>,
}

impl Envelope {
    fn with_capacity(padded_width: usize, width: usize) -> Self {
        Self {
            squared: Vec::with_capacity(padded_width),
            parabolas: Vec::with_capacity(padded_width),
            starts: Vec::with_capacity(padded_width),
            row: Vec::with_capacity(width),
        }
    }

    /// One-dimensional Felzenszwalb-Huttenlocher step, `min_q (p − q)² + f(q)`, for pixels
    /// `pad..pad + width` of the column-distance row `line`.
    fn solve(&mut self, line: &[u32], pad: usize, width: usize) -> &[f32] {
        let Self {
            squared,
            parabolas,
            starts,
            row,
        } = self;
        squared.clear();
        squared.extend(line.iter().map(|&distance| match distance {
            u32::MAX => f64::INFINITY,
            distance => f64::from(distance) * f64::from(distance),
        }));
        parabolas.clear();
        starts.clear();
        for (q, &value) in squared.iter().enumerate() {
            if !value.is_finite() {
                continue;
            }
            let at = q as f64;
            while let (Some(&p), Some(&from)) = (parabolas.last(), starts.last()) {
                let before = p as f64;
                let crossing =
                    (value + at * at - squared[p] - before * before) / (2.0 * (at - before));
                if crossing <= from {
                    parabolas.pop();
                    starts.pop();
                } else {
                    parabolas.push(q);
                    starts.push(crossing);
                    break;
                }
            }
            if parabolas.is_empty() {
                parabolas.push(q);
                starts.push(f64::NEG_INFINITY);
            }
        }

        row.clear();
        if parabolas.is_empty() {
            row.resize(width, f32::INFINITY);
            return row;
        }
        let mut current = 0;
        row.extend((pad..pad + width).map(|p| {
            let at = p as f64;
            while starts.get(current + 1).is_some_and(|&start| start < at) {
                current += 1;
            }
            let q = parabolas[current];
            let offset = at - q as f64;
            (offset * offset + squared[q]) as f32
        }));
        row
    }
}

/// Line-art pixels darker than this are strokes.
const LINE_LEVEL: u8 = 128;

/// Hint pixels with at least this alpha count as hints; a soft brush edge is blended with
/// transparency and its color is indistinguishable from its neighbor's.
const HINT_ALPHA: u8 = 128;

/// Hint colors are numbered in two bytes.
pub const MAX_HINT_COLORS: usize = u16::MAX as usize;

/// Largest area to colorize, 64 MP: peak memory is about 28 bytes per pixel, 1.8 GiB at the limit.
/// The frontend has the same literal, `MAX_COLORIZE_PIXELS` in `src/lib/limits.ts`.
pub const MAX_COLORIZE_PIXELS: u64 = 64 * 1024 * 1024;

/// Colorize result: RGBA the size of the line art, and the hint colors in order of first
/// appearance. Everything reached by a hint is fully opaque; the rest stays transparent.
#[derive(Clone, Debug)]
pub struct Colorized {
    pub pixels: Vec<u8>,
    pub colors: Vec<[u8; 3]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColorizeError {
    /// Hints and line art differ in size.
    SizeMismatch,
    /// More hint colors than [`MAX_HINT_COLORS`].
    TooManyColors,
}

/// Darkness of a line-art pixel on white paper; transparent counts as paper.
fn darkness([red, green, blue, alpha]: [u8; 4]) -> u8 {
    let luma = (299 * u32::from(red) + 587 * u32::from(green) + 114 * u32::from(blue) + 500) / 1000;
    (((255 - luma) * u32::from(alpha) + 127) / 255) as u8
}

/// Colors the line-art areas with the hint colors by a marker-based Meyer watershed. Height is
/// darkness plus a rise near lines, highest mid-break, so colors meet there. Colors do not cross
/// breaks up to `gap` wide; the area is at most [`MAX_COLORIZE_PIXELS`].
pub fn colorize(
    lineart: Pixels<'_>,
    hints: Pixels<'_>,
    gap: usize,
) -> Result<Colorized, ColorizeError> {
    let Pixels {
        pixels,
        width,
        height,
    } = lineart;
    if hints.width != width || hints.height != height {
        return Err(ColorizeError::SizeMismatch);
    }

    let mut levels: Vec<u8> = pixels.par_iter().map(|pixel| darkness(*pixel)).collect();
    if gap > 0 {
        let columns = ColumnDistances::new(width, height, Edge::Line, |index| {
            levels[index] >= LINE_LEVEL
        });
        let half = (gap + 1) as f32 / 2.0;
        let ceiling = f32::from(LINE_LEVEL - 1);
        columns.finish_rows(&mut levels, |row, distances| {
            for (level, &squared) in row.iter_mut().zip(distances) {
                let distance = squared.sqrt();
                if distance <= half {
                    let rise = (ceiling * (1.0 - distance / (half + 1.0))).ceil() as u8;
                    *level = (*level).max(rise);
                }
            }
        });
    }

    let mut colors: Vec<[u8; 3]> = Vec::new();
    let mut numbers: HashMap<[u8; 3], u16> = HashMap::new();
    let mut labels = vec![0u16; width * height];
    let mut queues: Vec<VecDeque<u32>> = (0..=usize::from(u8::MAX))
        .map(|_| VecDeque::new())
        .collect();
    for (index, &[red, green, blue, alpha]) in hints.pixels.iter().enumerate() {
        if alpha < HINT_ALPHA {
            continue;
        }
        let color = [red, green, blue];
        let number = match numbers.get(&color) {
            Some(&number) => number,
            None => {
                if colors.len() >= MAX_HINT_COLORS {
                    return Err(ColorizeError::TooManyColors);
                }
                colors.push(color);
                let number = colors.len() as u16;
                numbers.insert(color, number);
                number
            }
        };
        labels[index] = number;
        queues[usize::from(levels[index])].push_back(index as u32);
    }

    let mut current = 0;
    loop {
        while queues.get(current).is_some_and(VecDeque::is_empty) {
            current += 1;
        }
        let Some(pixel) = queues.get_mut(current).and_then(VecDeque::pop_front) else {
            break;
        };
        let pixel = pixel as usize;
        for next in neighbours(pixel, width, height) {
            if labels[next] != 0 {
                continue;
            }
            labels[next] = labels[pixel];
            let level = usize::from(levels[next]);
            queues[level].push_back(next as u32);
            current = current.min(level);
        }
    }

    let mut out = vec![0u8; width * height * 4];
    out.par_chunks_exact_mut(4)
        .zip(labels.par_iter())
        .for_each(|(pixel, &number)| {
            let Some(&color) = usize::from(number)
                .checked_sub(1)
                .and_then(|index| colors.get(index))
            else {
                return;
            };
            pixel.copy_from_slice(&[color[0], color[1], color[2], 255]);
        });
    Ok(Colorized {
        pixels: out,
        colors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distances_match_brute_force() {
        let (width, height) = (9, 7);
        let sites = [(1usize, 1usize), (7, 2), (4, 6)];
        let is_site = |index: usize| sites.contains(&(index % width, index / width));
        let distances = squared_distances(width, height, Edge::Open, is_site);
        for (index, &actual) in distances.iter().enumerate() {
            let (x, y) = ((index % width) as f32, (index / width) as f32);
            let expected = sites
                .iter()
                .map(|&(sx, sy)| (x - sx as f32).powi(2) + (y - sy as f32).powi(2))
                .fold(f32::INFINITY, f32::min);
            assert_eq!(actual, expected, "pixel {index}");
        }
    }

    #[test]
    fn line_edge_is_one_pixel_outside() {
        let side = 5;
        let distances = squared_distances(side, side, Edge::Line, |_| false);
        for (index, &actual) in distances.iter().enumerate() {
            let (x, y) = (index % side, index / side);
            let nearest = [x + 1, y + 1, side - x, side - y]
                .into_iter()
                .min()
                .unwrap_or(0) as f32;
            assert_eq!(actual, nearest * nearest, "pixel {index}");
        }
    }
}
