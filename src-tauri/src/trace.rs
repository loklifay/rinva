//! Cancellable raster-to-vector tracing.
//!
//! The pipeline mirrors `vtracer::convert` but builds clusters incrementally: `Runner::start()`
//! returns an [`IncrementalBuilder`] whose `tick()` processes a batch of pixels, and the cancel
//! flag is checked between batches. `vtracer::convert` offers no interruption point.
//!
//! `vtracer` itself is not a dependency: it pulls `image` 0.23 with all formats and `clap` 2 with
//! `atty` (`cargo audit` warnings), and `visioncortex` has everything needed.
//!
//! [`IncrementalBuilder`]: visioncortex::color_clusters::IncrementalBuilder

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use visioncortex::color_clusters::{HIERARCHICAL_MAX, KeyingAction, Runner, RunnerConfig};
use visioncortex::{Color, ColorImage, ColorName, CompoundPath, PathSimplifyMode, PointF64};

use crate::error::{CommandError, CommandResult, ErrorCode};

/// Fill by cluster color, or black by a brightness threshold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorMode {
    Color,
    Binary,
}

/// How regions are layered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hierarchical {
    /// Each region is drawn whole over the previous ones.
    Stacked,
    /// Nested regions are cut out of outer ones in a second pass.
    Cutout,
}

/// User-facing tracing parameters; defaults match `vtracer::Config`.
#[derive(Debug, Clone, Copy)]
pub struct TraceConfig {
    pub color_mode: ColorMode,
    pub hierarchical: Hierarchical,
    /// Side of the square whose area is the speckle size cutoff.
    pub filter_speckle: usize,
    /// Significant color bits compared when merging regions, 1..8.
    pub color_precision: i32,
    pub layer_difference: i32,
    pub mode: PathSimplifyMode,
    /// Angle in degrees from which a bend counts as a corner.
    pub corner_threshold: i32,
    pub length_threshold: f64,
    pub max_iterations: usize,
    /// Angle in degrees below which adjacent segments are spliced into one.
    pub splice_threshold: i32,
    /// Decimal places in coordinates; `None` disables rounding.
    pub path_precision: Option<u32>,
}

impl Default for TraceConfig {
    fn default() -> Self {
        Self {
            color_mode: ColorMode::Color,
            hierarchical: Hierarchical::Stacked,
            filter_speckle: 4,
            color_precision: 6,
            layer_difference: 16,
            mode: PathSimplifyMode::Spline,
            corner_threshold: 60,
            length_threshold: 4.0,
            max_iterations: 10,
            splice_threshold: 45,
            path_precision: Some(2),
        }
    }
}

/// SVG document: canvas size and colored paths.
#[derive(Debug, Clone)]
pub struct SvgFile {
    paths: Vec<SvgPath>,
    width: usize,
    height: usize,
    path_precision: Option<u32>,
}

#[derive(Debug, Clone)]
struct SvgPath {
    path: CompoundPath,
    color: Color,
}

impl SvgFile {
    fn new(width: usize, height: usize, path_precision: Option<u32>) -> Self {
        Self {
            paths: Vec::new(),
            width,
            height,
            path_precision,
        }
    }

    fn add_path(&mut self, path: CompoundPath, color: Color) {
        self.paths.push(SvgPath { path, color });
    }

    /// Number of paths; may be zero.
    #[must_use]
    pub fn path_count(&self) -> usize {
        self.paths.len()
    }

    #[must_use]
    pub const fn size(&self) -> (usize, usize) {
        (self.width, self.height)
    }
}

impl fmt::Display for SvgFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, r#"<?xml version="1.0" encoding="UTF-8"?>"#)?;
        writeln!(
            f,
            r#"<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="{}" height="{}">"#,
            self.width, self.height
        )?;

        for path in &self.paths {
            // Coordinates are relative to the path's first point, whose offset goes to `transform`.
            let (d, offset) =
                path.path
                    .to_svg_string(true, PointF64::default(), self.path_precision);
            writeln!(
                f,
                r#"<path d="{}" fill="{}" transform="translate({},{})"/>"#,
                d,
                path.color.to_hex_string(),
                offset.x,
                offset.y
            )?;
        }

        writeln!(f, "</svg>")
    }
}

/// Clusters processed between cancel checks while building paths.
const CLUSTERS_PER_CANCEL_CHECK: usize = 64;

/// Clustering batches per cancel check.
const TICKS_PER_CANCEL_CHECK: u32 = 8;

/// Clustering batch size, taken from `vtracer`; sets cancel granularity and `tick()` overhead.
const CLUSTER_BATCH_SIZE: i32 = 25_600;

/// Share of transparent pixels in the sampled rows above which the image gets a key color.
const KEYING_THRESHOLD: f32 = 0.2;

fn cancelled() -> CommandError {
    CommandError::new(ErrorCode::Cancelled, "Tracing cancelled")
}

/// [`TraceConfig`] in algorithm units: speckle area, dropped color bits, angles in radians.
struct TraceParams {
    hierarchical: Hierarchical,
    filter_speckle_area: usize,
    color_precision_loss: i32,
    layer_difference: i32,
    mode: PathSimplifyMode,
    corner_threshold: f64,
    length_threshold: f64,
    max_iterations: usize,
    splice_threshold: f64,
    path_precision: Option<u32>,
}

impl From<&TraceConfig> for TraceParams {
    fn from(config: &TraceConfig) -> Self {
        let deg2rad = |deg: i32| f64::from(deg) / 180.0 * std::f64::consts::PI;
        Self {
            hierarchical: config.hierarchical,
            filter_speckle_area: config.filter_speckle * config.filter_speckle,
            color_precision_loss: 8 - config.color_precision,
            layer_difference: config.layer_difference,
            mode: config.mode,
            corner_threshold: deg2rad(config.corner_threshold),
            length_threshold: config.length_threshold,
            max_iterations: config.max_iterations,
            splice_threshold: deg2rad(config.splice_threshold),
            path_precision: config.path_precision,
        }
    }
}

/// Traces the image, checking the cancel flag between batches.
pub fn trace(
    img: ColorImage,
    config: &TraceConfig,
    token: &Arc<AtomicBool>,
) -> CommandResult<SvgFile> {
    let params = TraceParams::from(config);
    match config.color_mode {
        ColorMode::Color => trace_color(img, &params, token),
        ColorMode::Binary => trace_binary(img, &params, token),
    }
}

fn check(token: &Arc<AtomicBool>) -> CommandResult<()> {
    if token.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    Ok(())
}

/// Whether the image has enough transparency to need a key color, judged from five rows.
fn should_key_image(img: &ColorImage) -> bool {
    if img.width == 0 || img.height == 0 {
        return false;
    }

    let threshold = ((img.width * 2) as f32 * KEYING_THRESHOLD) as usize;
    let rows = [
        0,
        img.height / 4,
        img.height / 2,
        3 * img.height / 4,
        img.height - 1,
    ];

    let mut transparent = 0;
    for y in rows {
        for x in 0..img.width {
            if img.get_pixel(x, y).a == 0 {
                transparent += 1;
            }
            if transparent >= threshold {
                return true;
            }
        }
    }
    false
}

/// Finds a color absent from the image to mark transparent pixels, so clustering does not merge
/// them into neighbouring regions. The choice is deterministic, unlike `vtracer`'s random picks.
fn find_unused_color(img: &ColorImage) -> CommandResult<Color> {
    let mut used = crate::utils::BitSet::new(1 << 24);

    for y in 0..img.height {
        for x in 0..img.width {
            let pixel = img.get_pixel(x, y);
            let key =
                (usize::from(pixel.r) << 16) | (usize::from(pixel.g) << 8) | usize::from(pixel.b);
            used.set(key);
        }
    }

    if let Some(key) = used.first_unset() {
        return Ok(Color::new(
            ((key >> 16) & 0xff) as u8,
            ((key >> 8) & 0xff) as u8,
            (key & 0xff) as u8,
        ));
    }

    Err(CommandError::from(
        "Unable to find an unused color to key the image with",
    ))
}

/// Runs clustering to completion, checking cancellation between batches.
fn run_clusters(
    runner: Runner,
    token: &Arc<AtomicBool>,
) -> CommandResult<visioncortex::color_clusters::Clusters> {
    let mut builder = runner.start();
    let mut ticks: u32 = 0;
    while !builder.tick() {
        ticks += 1;
        if ticks.is_multiple_of(TICKS_PER_CANCEL_CHECK) {
            check(token)?;
        }
    }
    Ok(builder.result())
}

fn runner_config(params: &TraceParams, area: usize, key_color: Color) -> RunnerConfig {
    RunnerConfig {
        diagonal: params.layer_difference == 0,
        hierarchical: HIERARCHICAL_MAX,
        batch_size: CLUSTER_BATCH_SIZE,
        good_min_area: params.filter_speckle_area,
        good_max_area: area,
        is_same_color_a: params.color_precision_loss,
        is_same_color_b: 1,
        deepen_diff: params.layer_difference,
        hollow_neighbours: 1,
        key_color,
        keying_action: if matches!(params.hierarchical, Hierarchical::Cutout) {
            KeyingAction::Keep
        } else {
            KeyingAction::Discard
        },
    }
}

fn trace_color(
    mut img: ColorImage,
    params: &TraceParams,
    token: &Arc<AtomicBool>,
) -> CommandResult<SvgFile> {
    let (width, height) = (img.width, img.height);

    let key_color = if should_key_image(&img) {
        let key_color = find_unused_color(&img)?;
        for y in 0..height {
            for x in 0..width {
                if img.get_pixel(x, y).a == 0 {
                    img.set_pixel(x, y, &key_color);
                }
            }
        }
        key_color
    } else {
        // visioncortex treats the all-zero color as "no key color".
        Color::default()
    };
    check(token)?;

    let mut clusters = run_clusters(
        Runner::new(runner_config(params, width * height, key_color), img),
        token,
    )?;

    if matches!(params.hierarchical, Hierarchical::Cutout) {
        let image = clusters.view().to_color_image();
        let area = image.width * image.height;
        clusters = run_clusters(
            Runner::new(
                RunnerConfig {
                    diagonal: false,
                    hierarchical: 64,
                    batch_size: CLUSTER_BATCH_SIZE,
                    good_min_area: 0,
                    good_max_area: area,
                    is_same_color_a: 0,
                    is_same_color_b: 1,
                    deepen_diff: 0,
                    hollow_neighbours: 0,
                    key_color,
                    keying_action: KeyingAction::Discard,
                },
                image,
            ),
            token,
        )?;
    }

    let view = clusters.view();
    let mut svg = SvgFile::new(width, height, params.path_precision);
    for (processed, &index) in view.clusters_output.iter().rev().enumerate() {
        if processed.is_multiple_of(CLUSTERS_PER_CANCEL_CHECK) {
            check(token)?;
        }
        let cluster = view.get_cluster(index);
        let paths = cluster.to_compound_path(
            &view,
            false,
            params.mode,
            params.corner_threshold,
            params.length_threshold,
            params.max_iterations,
            params.splice_threshold,
        );
        svg.add_path(paths, cluster.residue_color());
    }

    Ok(svg)
}

fn trace_binary(
    img: ColorImage,
    params: &TraceParams,
    token: &Arc<AtomicBool>,
) -> CommandResult<SvgFile> {
    let img = img.to_binary_image(|pixel| pixel.r < 128);
    let (width, height) = (img.width, img.height);

    let clusters = img.to_clusters(false);
    check(token)?;

    let mut svg = SvgFile::new(width, height, params.path_precision);
    for i in 0..clusters.len() {
        if i.is_multiple_of(CLUSTERS_PER_CANCEL_CHECK) {
            check(token)?;
        }
        let cluster = clusters.get_cluster(i);
        if cluster.size() >= params.filter_speckle_area {
            let paths = cluster.to_compound_path(
                params.mode,
                params.corner_threshold,
                params.length_threshold,
                params.max_iterations,
                params.splice_threshold,
            );
            svg.add_path(paths, Color::color(&ColorName::Black));
        }
    }

    Ok(svg)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(width: usize, height: usize) -> ColorImage {
        let mut img = ColorImage::new_w_h(width, height);
        for y in 0..height {
            for x in 0..width {
                let dark = x < width / 2;
                img.set_pixel(x, y, &Color::new(if dark { 0 } else { 255 }, 0, 0));
            }
        }
        img
    }

    #[test]
    fn tracing_a_two_tone_image_produces_paths() {
        let token = Arc::new(AtomicBool::new(false));
        let svg = trace(solid(32, 32), &TraceConfig::default(), &token).expect("trace");

        assert!(svg.path_count() > 0, "no contours were built");
        assert_eq!(svg.size(), (32, 32));
    }

    #[test]
    fn the_document_is_well_formed_svg() {
        let token = Arc::new(AtomicBool::new(false));
        let svg = trace(solid(32, 32), &TraceConfig::default(), &token)
            .expect("trace")
            .to_string();

        assert!(svg.starts_with("<?xml"), "no XML prolog: {svg:.40}");
        assert!(svg.contains(r#"<svg version="1.1""#));
        assert!(svg.contains(r#"width="32" height="32""#));
        assert!(svg.contains("<path d=\""));
        assert!(svg.contains("fill=\"#"), "a contour without a fill");
        assert!(svg.trim_end().ends_with("</svg>"));
    }

    #[test]
    fn a_raised_token_stops_the_pipeline() {
        let token = Arc::new(AtomicBool::new(true));

        for mode in [ColorMode::Color, ColorMode::Binary] {
            let config = TraceConfig {
                color_mode: mode,
                ..TraceConfig::default()
            };
            let err = trace(solid(64, 64), &config, &token).expect_err("cancellation was expected");
            assert_eq!(err.code(), ErrorCode::Cancelled);
        }
    }
}
