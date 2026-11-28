//! Automatic sampling area: keeps only the part of the window around a hole that resembles
//! the hole's surroundings.
//!
//! Each cell of the downscaled window is described by its mean color and local contrast. The ring
//! around the hole is reduced to a few clusters of these features, and a min cut
//! ([`crate::grid_cut`]) with a color-difference boundary cost follows object edges.

use super::{Bounds, CHAMFER_STRAIGHT, chamfer_distance, mask_bounds};
use crate::grid_cut::{CutCosts, min_cut};
use image::RgbaImage;

/// Longest side of the grid the area is searched on.
const GRID_SIDE: usize = 384;

const FEATURE_RADIUS: usize = 3;

/// Contrast weight among the features; texture tells grass from a plain wall of the same color.
const CONTRAST_WEIGHT: f32 = 2.0;

/// Ring width around the hole, in source pixels.
const RING_PIXELS: f32 = 6.0;

const CLUSTERS: usize = 6;
const CLUSTER_ROUNDS: usize = 8;

/// Similarity scale: the ring's 90th-percentile distance to its clusters times this, at least
/// `MIN_SIMILARITY`.
const SPREAD_SCALE: f32 = 1.6;
const MIN_SIMILARITY: f32 = 0.03;

/// Boundary cost between neighbors: `EDGE_WEIGHT · exp(−d² / 2σ²) + EDGE_FLOOR`, with `d` the
/// difference of their mean colors in 0..1.
const EDGE_WEIGHT: f32 = 8.0;
const EDGE_SIGMA: f32 = 0.05;
const EDGE_FLOOR: f32 = 0.05;

/// Label cost for cells the cut must keep in the area.
const FORCED: f32 = 1e9;

/// Sampling area inside `window`: one byte per frame pixel, nonzero where samples may be taken.
/// `None` if the area is smaller than two holes.
pub(super) fn auto_area(image: &RgbaImage, mask: &[u8], window: Bounds) -> Option<Vec<u8>> {
    let frame_width = image.width() as usize;
    let cell = (window.width.max(window.height) as usize)
        .div_ceil(GRID_SIDE)
        .max(1);
    let grid = Grid::sample(image, mask, window, cell);
    if !grid.hole.iter().any(|&hole| hole) {
        return None;
    }

    let features = grid.features();
    let to_hole = chamfer_distance(
        grid.width,
        grid.height,
        &grid.hole.iter().map(|&hole| !hole).collect::<Vec<_>>(),
        false,
    );
    let ring_cells = RING_PIXELS / cell as f32 + 1.0;
    let ring: Vec<usize> = (0..grid.width * grid.height)
        .filter(|&i| !grid.hole[i] && to_hole[i] as f32 <= ring_cells * CHAMFER_STRAIGHT as f32)
        .collect();
    if ring.is_empty() {
        return None;
    }

    let centres = cluster(&features, &ring);
    let nearest = |i: usize| -> f32 {
        centres
            .iter()
            .map(|centre| squared(&features[i], centre))
            .fold(f32::INFINITY, f32::min)
            .sqrt()
    };
    let mut spread: Vec<f32> = ring.iter().map(|&i| nearest(i)).collect();
    let quantile = (spread.len() * 9 / 10).min(spread.len() - 1);
    let (_, ninetieth, _) = spread.select_nth_unstable_by(quantile, f32::total_cmp);
    let similarity = (*ninetieth * SPREAD_SCALE).max(MIN_SIMILARITY);

    let keep = grid.kept_band() * CHAMFER_STRAIGHT as f32;
    let count = grid.width * grid.height;
    let mut outside_cost = vec![0.0f32; count];
    let mut inside_cost = vec![0.0f32; count];
    for i in 0..count {
        if grid.hole[i] || to_hole[i] as f32 <= keep {
            outside_cost[i] = FORCED;
            continue;
        }
        let distance = nearest(i) / similarity;
        inside_cost[i] = distance * distance;
        outside_cost[i] = 1.0;
    }
    let inside = min_cut(
        &CutCosts {
            width: grid.width,
            height: grid.height,
            sink_label: &outside_cost,
            source_label: &inside_cost,
        },
        |p, q| {
            let difference = squared(&grid.mean[p], &grid.mean[q]);
            EDGE_WEIGHT * (-difference / (2.0 * EDGE_SIGMA * EDGE_SIGMA)).exp() + EDGE_FLOOR
        },
    );

    let mut area = vec![0u8; mask.len()];
    let mut allowed = 0usize;
    for y in 0..window.height as usize {
        for x in 0..window.width as usize {
            let at = (window.y as usize + y) * frame_width + window.x as usize + x;
            if mask[at] == 0 && inside[(y / cell) * grid.width + x / cell] {
                area[at] = 255;
                allowed += 1;
            }
        }
    }
    let holes = mask.iter().filter(|&&value| value > 0).count();
    (allowed >= 2 * holes.max(64)).then_some(area)
}

struct Grid {
    width: usize,
    height: usize,
    /// Mean color premultiplied by alpha, in 0..1.
    mean: Vec<[f32; 3]>,
    /// True if any pixel of the cell is in the hole.
    hole: Vec<bool>,
}

impl Grid {
    fn sample(image: &RgbaImage, mask: &[u8], window: Bounds, cell: usize) -> Self {
        let frame_width = image.width() as usize;
        let width = (window.width as usize).div_ceil(cell);
        let height = (window.height as usize).div_ceil(cell);
        let mut sums = vec![[0.0f32; 4]; width * height];
        let mut hole = vec![false; width * height];
        for y in 0..window.height as usize {
            for x in 0..window.width as usize {
                let (gx, gy) = (window.x as usize + x, window.y as usize + y);
                let index = (y / cell) * width + x / cell;
                let pixel = image.get_pixel(gx as u32, gy as u32).0;
                let alpha = f32::from(pixel[3]) / 255.0;
                let sum = &mut sums[index];
                for channel in 0..3 {
                    sum[channel] += f32::from(pixel[channel]) / 255.0 * alpha;
                }
                sum[3] += 1.0;
                if mask[gy * frame_width + gx] > 0 {
                    hole[index] = true;
                }
            }
        }
        let mean = sums
            .iter()
            .map(|sum| {
                let count = sum[3].max(1.0);
                [sum[0] / count, sum[1] / count, sum[2] / count]
            })
            .collect();
        Self {
            width,
            height,
            mean,
            hole,
        }
    }

    /// Per-cell features: local mean of the three channels and local luma contrast, each over a
    /// [`FEATURE_RADIUS`] window.
    fn features(&self) -> Vec<[f32; 4]> {
        let plane =
            |channel: usize| -> Vec<f32> { self.mean.iter().map(|mean| mean[channel]).collect() };
        let luma: Vec<f32> = self
            .mean
            .iter()
            .map(|mean| (mean[0] + mean[1] + mean[2]) / 3.0)
            .collect();
        let luma_square: Vec<f32> = luma.iter().map(|value| value * value).collect();
        let means = [
            box_mean(self.width, self.height, &plane(0)),
            box_mean(self.width, self.height, &plane(1)),
            box_mean(self.width, self.height, &plane(2)),
        ];
        let local_luma = box_mean(self.width, self.height, &luma);
        let local_square = box_mean(self.width, self.height, &luma_square);
        (0..self.width * self.height)
            .map(|i| {
                let contrast = (local_square[i] - local_luma[i] * local_luma[i])
                    .max(0.0)
                    .sqrt();
                [
                    means[0][i],
                    means[1][i],
                    means[2][i],
                    CONTRAST_WEIGHT * contrast,
                ]
            })
            .collect()
    }

    /// Cells around the hole that always stay in the area: 1.5, or the hole's thickness for a thin
    /// hole (at most a quarter of its length), so a wire's far end still gets samples.
    fn kept_band(&self) -> f32 {
        const BASE: f32 = 1.5;
        let mask: Vec<u8> = self.hole.iter().map(|&hole| u8::from(hole)).collect();
        let Some(bounds) = mask_bounds(&mask, self.width as u32, self.height as u32) else {
            return BASE;
        };
        let deepest = chamfer_distance(self.width, self.height, &self.hole, true)
            .into_iter()
            .max()
            .unwrap_or(0);
        let thickness = 2.0 * deepest as f32 / CHAMFER_STRAIGHT as f32;
        let length = bounds.width.max(bounds.height) as f32;
        if 4.0 * thickness <= length {
            thickness.max(BASE)
        } else {
            BASE
        }
    }
}

/// Mean over a square of radius [`FEATURE_RADIUS`], clipped at the edges.
fn box_mean(width: usize, height: usize, values: &[f32]) -> Vec<f32> {
    let stride = width + 1;
    let mut sum = vec![0.0f64; stride * (height + 1)];
    for y in 0..height {
        let mut row = 0.0f64;
        for x in 0..width {
            row += f64::from(values[y * width + x]);
            sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + row;
        }
    }
    let mut out = vec![0.0f32; width * height];
    for y in 0..height {
        let (top, bottom) = (
            y.saturating_sub(FEATURE_RADIUS),
            (y + FEATURE_RADIUS + 1).min(height),
        );
        for x in 0..width {
            let (left, right) = (
                x.saturating_sub(FEATURE_RADIUS),
                (x + FEATURE_RADIUS + 1).min(width),
            );
            let total = sum[bottom * stride + right] + sum[top * stride + left]
                - sum[top * stride + right]
                - sum[bottom * stride + left];
            out[y * width + x] = (total / ((right - left) * (bottom - top)) as f64) as f32;
        }
    }
    out
}

/// k-means with a deterministic start, so results repeat between runs.
fn cluster(features: &[[f32; 4]], ring: &[usize]) -> Vec<[f32; 4]> {
    let count = CLUSTERS.min(ring.len());
    let mut centres: Vec<[f32; 4]> = (0..count)
        .map(|j| features[ring[j * ring.len() / count]])
        .collect();
    for _ in 0..CLUSTER_ROUNDS {
        let mut sums = vec![[0.0f32; 4]; count];
        let mut members = vec![0usize; count];
        for &i in ring {
            let closest = (0..count)
                .min_by(|&a, &b| {
                    squared(&features[i], &centres[a])
                        .total_cmp(&squared(&features[i], &centres[b]))
                })
                .unwrap_or(0);
            for (sum, value) in sums[closest].iter_mut().zip(features[i]) {
                *sum += value;
            }
            members[closest] += 1;
        }
        for ((centre, sum), &size) in centres.iter_mut().zip(&sums).zip(&members) {
            if size > 0 {
                *centre = sum.map(|value| value / size as f32);
            }
        }
    }
    centres
}

fn squared<const N: usize>(a: &[f32; N], b: &[f32; N]) -> f32 {
    a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    /// Gray grain with a red band on the right and a hole in the middle of the gray.
    fn grain_with_band() -> (RgbaImage, Vec<u8>) {
        let image = RgbaImage::from_fn(200, 200, |x, y| {
            if (150..180).contains(&x) {
                Rgba([200, 40, 40, 255])
            } else {
                let grain = ((x * 7 + y * 13) % 5) as u8 * 6;
                Rgba([110 + grain, 110 + grain, 110 + grain, 255])
            }
        });
        let mut mask = vec![0u8; 200 * 200];
        for y in 80..110 {
            for x in 80..110 {
                mask[y * 200 + x] = 255;
            }
        }
        (image, mask)
    }

    #[test]
    fn a_foreign_band_is_left_out_and_the_surroundings_kept() {
        let (image, mask) = grain_with_band();
        let window = Bounds {
            x: 0,
            y: 0,
            width: 200,
            height: 200,
        };
        let area = auto_area(&image, &mask, window).expect("there is enough gray around the hole");

        let allowed = |x: usize, y: usize| area[y * 200 + x] > 0;
        let band = (0..200)
            .flat_map(|y| (155..175).map(move |x| (x, y)))
            .filter(|&(x, y)| allowed(x, y))
            .count();
        assert_eq!(band, 0, "{band} px of the red band are allowed");
        assert!(
            allowed(70, 95) && allowed(20, 20) && allowed(120, 180),
            "the gray around the hole was cut off"
        );
        assert!(!allowed(95, 95), "the hole itself ended up in the samples");
    }

    #[test]
    fn too_small_an_area_falls_back_to_the_window() {
        let image = RgbaImage::from_pixel(40, 40, Rgba([120, 120, 120, 255]));
        let mut mask = vec![255u8; 40 * 40];
        for y in 0..40 {
            mask[y * 40] = 0;
        }
        let window = Bounds {
            x: 0,
            y: 0,
            width: 40,
            height: 40,
        };
        assert!(auto_area(&image, &mask, window).is_none());
    }
}
