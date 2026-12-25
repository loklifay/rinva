use super::envelope::{pack_reply_with, unpack_call, unpack_call_checked};
use crate::commands::file_ops::{ChosenDestination, ExistingDestination};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::{FileEdit, FileRevision, OwnEdits, same_file};
use crate::lineart;
use crate::models::settings::{InferenceDevice, LocalModelType};
use crate::pixel_source::{CarriedMetadata, MetadataEncoder};
use crate::utils::{
    MAX_IMAGE_DIMENSIONS, decode_bytes, ensure_max_dimensions, exceeds_max_dimensions, ext_of,
    output_format, resolve_output_path,
};
use image::{DynamicImage, ImageFormat};
use serde::{Deserialize, Serialize};
use std::io::{Cursor, Seek, Write};
use std::path::Path;
use std::sync::Arc;
use tauri::Emitter;
use tauri::ipc::{Request, Response};

/// Click fill. The envelope tail holds the sample RGBA (`width × height`): the active layer or
/// the flattened document, depending on where samples come from.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FillRegionArgs {
    width: u32,
    height: u32,
    x: u32,
    y: u32,
    tolerance: u8,
    contiguous: bool,
    /// Width of line gaps the fill does not cross.
    gap: u32,
    /// How many pixels the fill extends under the line.
    expand: u32,
}

/// Coverage bounds in the reply; the coverage itself is one byte per pixel in the tail.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CoverageReply {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
}

/// Line art colorizing. The tail holds two consecutive RGBA images (`width × height`): the line
/// art, then the hints.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ColorizeArgs {
    width: u32,
    height: u32,
    gap: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ColorizeReply {
    colors: Vec<String>,
}

/// Cap on gap closing and fill expansion; a wider gap is a passage, not a stroke break.
const MAX_LINEART_GAP: u32 = 32;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContentAwareFillArgs {
    /// Length of the image PNG in the envelope; the mask PNG follows immediately.
    image_len: usize,
    /// Length of the fill mask PNG, followed by the sampling area mask if present. Without the
    /// field the mask takes the whole remainder.
    #[serde(default)]
    mask_len: Option<usize>,
    /// Length of the sampling area PNG, followed by the flattened document if samples come from
    /// all layers. Without the field the area takes the whole remainder.
    #[serde(default)]
    region_len: Option<usize>,
    #[serde(default)]
    sampling: SamplingScope,
    /// How strongly the patch color adapts to the hole's surroundings.
    #[serde(default)]
    color_adaptation: AdaptationLevel,
    /// How strongly samples may be rotated.
    #[serde(default)]
    rotation_adaptation: RotationLevel,
    /// Whether to look for samples of another scale.
    #[serde(default)]
    scale: bool,
    /// Whether to look for horizontally mirrored samples.
    #[serde(default)]
    mirror: bool,
    /// How many pixels to expand the selection before filling.
    #[serde(default)]
    expand: u32,
    /// Request id used to cancel the fill and to tag progress events.
    request_id: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveObjectArgs {
    /// Layer PNG, then stroke PNG (`mask_len`), selection PNG (`selection_len`, 0 = none), then
    /// the flattened document if bytes remain.
    image_len: usize,
    mask_len: usize,
    selection_len: usize,
    request_id: u64,
}

/// Area the fill may take samples from.
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum SamplingScope {
    /// A window around the selection.
    #[default]
    Nearby,
    /// A window around the selection minus whatever does not resemble the hole's surroundings.
    Auto,
    /// The whole layer.
    WholeLayer,
    /// Only where the user marked: the mask travels as the third image.
    Region,
}

/// Level of patch color adaptation. Separate from [`crate::inpaint::ColorAdaptation`] so the
/// names the frontend sends belong to the command contract, not the algorithm.
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum AdaptationLevel {
    None,
    #[default]
    Default,
    High,
    VeryHigh,
}

impl From<AdaptationLevel> for crate::inpaint::ColorAdaptation {
    fn from(level: AdaptationLevel) -> Self {
        match level {
            AdaptationLevel::None => Self::None,
            AdaptationLevel::Default => Self::Default,
            AdaptationLevel::High => Self::High,
            AdaptationLevel::VeryHigh => Self::VeryHigh,
        }
    }
}

/// Level of rotation adaptation; separate from [`crate::inpaint::RotationAdaptation`] for the
/// same reason as [`AdaptationLevel`].
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum RotationLevel {
    #[default]
    None,
    Low,
    Medium,
    High,
    Full,
}

impl From<RotationLevel> for crate::inpaint::RotationAdaptation {
    fn from(level: RotationLevel) -> Self {
        match level {
            RotationLevel::None => Self::None,
            RotationLevel::Low => Self::Low,
            RotationLevel::Medium => Self::Medium,
            RotationLevel::High => Self::High,
            RotationLevel::Full => Self::Full,
        }
    }
}

/// Cap on selection expansion. Beyond it the fill stops completing the selection and starts
/// redoing surroundings nobody asked it to touch.
const MAX_FILL_EXPAND: u32 = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SelectObjectArgs {
    /// Request id used to cancel inference.
    request_id: u64,
    model_type: LocalModelType,
    custom_model_path: Option<String>,
    device: InferenceDevice,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveArgs {
    path: String,
    format: Option<String>,
    quality: Option<u8>,
    /// Source whose EXIF and XMP carry over to the result. Without it the result has no metadata.
    /// A save over this very file edits it, a save over another one puts a new document there.
    #[serde(default)]
    metadata_from: Option<String>,
    /// Version of `metadata_from` the pixels were read from. A source this app did not derive
    /// from it fails the save with [`ErrorCode::FileOutdated`].
    #[serde(default)]
    metadata_revision: Option<FileRevision>,
    /// Do not carry capture coordinates from `metadata_from`. An export hands a copy out, so the
    /// location leaves with it only if the user allowed that in settings.
    #[serde(default)]
    strip_gps: bool,
    /// Do not carry place names, for the same reason and by the same setting.
    #[serde(default)]
    strip_place_names: bool,
    /// What to do when the name is taken.
    existing: ExistingDestination,
    /// Cancellation key: a batch interrupted before this file is reached does not write it.
    #[serde(default)]
    request_id: Option<u64>,
}

struct FillImages<'a> {
    image: &'a [u8],
    mask: &'a [u8],
    /// Sampling area; empty means samples do not come from an area.
    region: &'a [u8],
    /// Flattened document; empty means samples come from the layer itself.
    source: &'a [u8],
}

/// Splits a fill envelope into the image, the fill mask, the sampling area mask and the flattened
/// document; any of the last three may be absent.
fn split_fill_payload(
    data: &[u8],
    image_len: usize,
    mask_len: Option<usize>,
    region_len: Option<usize>,
) -> CommandResult<FillImages<'_>> {
    let (image, rest) = data
        .split_at_checked(image_len)
        .ok_or("Content-aware payload is shorter than its declared image")?;
    let (mask, rest) = match mask_len {
        Some(len) => rest
            .split_at_checked(len)
            .ok_or("Content-aware payload is shorter than its declared mask")?,
        None => (rest, &[][..]),
    };
    let (region, source) = match region_len {
        Some(len) => rest
            .split_at_checked(len)
            .ok_or("Content-aware payload is shorter than its declared sampling area")?,
        None => (rest, &[][..]),
    };
    Ok(FillImages {
        image,
        mask,
        region,
        source,
    })
}

fn encode_png(img: &DynamicImage) -> CommandResult<Vec<u8>> {
    let mut buffer = Cursor::new(Vec::new());
    img.write_with_encoder(crate::pixel_source::transient_png_encoder(&mut buffer))
        .context("Failed to encode image")?;
    Ok(buffer.into_inner())
}

/// Raw RGBA from the envelope tail; a PNG round trip would cost more than a click fill.
fn raw_pixels(data: &[u8], width: u32, height: u32) -> CommandResult<lineart::Pixels<'_>> {
    ensure_max_dimensions(width, height)?;
    lineart::Pixels::new(data, width as usize, height as usize)
        .ok_or_else(|| "Pixel payload does not match its declared size".into())
}

/// Replies with coverage only; the frontend paints it, so samples may come from the whole document.
#[tauri::command]
pub async fn fill_region(request: Request<'_>) -> CommandResult<Response> {
    let (args, data): (FillRegionArgs, Vec<u8>) = unpack_call(&request)?;
    let reply = crate::blocking::spawn(move || {
        let FillRegionArgs {
            width,
            height,
            x,
            y,
            tolerance,
            contiguous,
            gap,
            expand,
        } = args;
        let image = raw_pixels(&data, width, height)?;
        let coverage = lineart::fill_region(
            image,
            &lineart::FillRequest {
                x: x as usize,
                y: y as usize,
                tolerance,
                contiguous,
                gap: gap.min(MAX_LINEART_GAP) as usize,
                expand: expand.min(MAX_LINEART_GAP) as usize,
            },
        )
        .ok_or_else(|| {
            CommandError::new(ErrorCode::RegionOutOfBounds, "Point outside image bounds")
        })?;
        let lineart::Rect {
            x,
            y,
            width,
            height,
        } = coverage.rect;
        pack_reply_with(
            &CoverageReply {
                x,
                y,
                width,
                height,
            },
            coverage.alpha.len(),
            |out| {
                out.extend_from_slice(&coverage.alpha);
                Ok(())
            },
        )
    })
    .await
    .context("Task error")??;
    Ok(Response::new(reply))
}

/// Rejects colorizing an area larger than [`lineart::MAX_COLORIZE_PIXELS`].
fn colorize_area_allowed(width: u32, height: u32) -> CommandResult<()> {
    let pixels = u64::from(width) * u64::from(height);
    if pixels > lineart::MAX_COLORIZE_PIXELS {
        return Err(crate::utils::image_too_large(
            width,
            height,
            format!(
                "Colorize area {width}x{height} exceeds {} pixels",
                lineart::MAX_COLORIZE_PIXELS
            ),
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn colorize_lineart(request: Request<'_>) -> CommandResult<Response> {
    let (args, data): (ColorizeArgs, Vec<u8>) =
        unpack_call_checked(&request, |args: &ColorizeArgs, _| {
            colorize_area_allowed(args.width, args.height)
        })?;
    let reply = crate::blocking::spawn(move || {
        let ColorizeArgs { width, height, gap } = args;
        let half = data.len() / 2;
        let (lineart_bytes, hint_bytes) = data.split_at(half);
        let lineart = raw_pixels(lineart_bytes, width, height)?;
        let hints = raw_pixels(hint_bytes, width, height)?;
        let colorized = lineart::colorize(lineart, hints, gap.min(MAX_LINEART_GAP) as usize)
            .map_err(|error| match error {
                lineart::ColorizeError::SizeMismatch => "Hints do not match the line art size",
                lineart::ColorizeError::TooManyColors => "Too many hint colors",
            })?;
        let colors = colorized
            .colors
            .iter()
            .map(|[red, green, blue]| format!("#{red:02x}{green:02x}{blue:02x}"))
            .collect();
        pack_reply_with(&ColorizeReply { colors }, colorized.pixels.len(), |out| {
            out.extend_from_slice(&colorized.pixels);
            Ok(())
        })
    })
    .await
    .context("Task error")??;
    Ok(Response::new(reply))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct FillProgress {
    request_id: u64,
    /// Whole percent, to keep IPC events few.
    percent: u32,
}

/// The envelope holds up to four PNGs: image, fill mask, sampling area mask, flattened document.
/// Masks are opaque gray (white fills). Cancellation yields [`ErrorCode::Cancelled`].
#[tauri::command]
pub async fn content_aware_fill(
    app: tauri::AppHandle,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request: Request<'_>,
) -> CommandResult<Response> {
    let (args, data): (ContentAwareFillArgs, Vec<u8>) = unpack_call(&request)?;
    let guard = cancel.begin(args.request_id);
    let cancelled = guard.token();

    let png = crate::blocking::spawn(move || {
        let images = split_fill_payload(&data, args.image_len, args.mask_len, args.region_len)?;
        let rgba = decode_layer(images.image, &cancelled)?;
        let (width, height) = rgba.dimensions();
        let mask = decode_mask(images.mask, width, height, "fill mask")?;

        // In `Region` mode an empty area is not an error: the window around the selection is used.
        let region = match (args.sampling, images.region.is_empty()) {
            (SamplingScope::Region, false) => {
                Some(decode_mask(images.region, width, height, "sampling area")?)
            }
            _ => None,
        };
        let composite = flattened_source(images.source, width, height)?;

        let mask = crate::inpaint::expand_mask(
            mask.as_raw(),
            width,
            height,
            args.expand.min(MAX_FILL_EXPAND),
        );
        let report = fill_progress(&app, args.request_id, &cancelled);

        let crate::inpaint::FillOptions { max_work_side, .. } =
            crate::inpaint::FillOptions::default();
        let options = crate::inpaint::FillOptions {
            sampling: match (args.sampling, region.as_ref()) {
                (SamplingScope::WholeLayer, _) => crate::inpaint::Sampling::WholeLayer,
                (SamplingScope::Auto, _) => crate::inpaint::Sampling::Auto,
                (SamplingScope::Region, Some(area)) => {
                    crate::inpaint::Sampling::Region(area.as_raw())
                }
                _ => crate::inpaint::Sampling::Nearby,
            },
            max_work_side,
            color_adaptation: args.color_adaptation.into(),
            mirror: args.mirror,
            rotation: args.rotation_adaptation.into(),
            scale: args.scale,
            source: composite.as_ref(),
            progress: Some(&report),
        };
        let filled =
            crate::inpaint::content_aware_fill_with(&rgba, &mask, &options).ok_or_else(|| {
                CommandError::new(ErrorCode::Cancelled, "Content-aware fill was cancelled")
            })?;
        encode_png(&DynamicImage::ImageRgba8(filled))
    })
    .await
    .context("Task error")??;
    Ok(Response::new(png))
}

/// Same envelope as [`content_aware_fill`], with the selection in place of the sampling area.
/// The stroke arrives as drawn; [`crate::inpaint::remove_object`] closes it, the selection clips it.
#[tauri::command]
pub async fn remove_object(
    app: tauri::AppHandle,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request: Request<'_>,
) -> CommandResult<Response> {
    let (args, data): (RemoveObjectArgs, Vec<u8>) = unpack_call(&request)?;
    let guard = cancel.begin(args.request_id);
    let cancelled = guard.token();

    let png = crate::blocking::spawn(move || {
        let images = split_fill_payload(
            &data,
            args.image_len,
            Some(args.mask_len),
            Some(args.selection_len),
        )?;
        let layer = decode_layer(images.image, &cancelled)?;
        let (width, height) = layer.dimensions();
        let stroke = decode_mask(images.mask, width, height, "stroke mask")?;
        let selection = if images.region.is_empty() {
            None
        } else {
            Some(decode_mask(images.region, width, height, "selection mask")?)
        };
        let composite = flattened_source(images.source, width, height)?;

        let report = fill_progress(&app, args.request_id, &cancelled);
        let options = crate::inpaint::RemoveOptions {
            source: composite.as_ref(),
            limit: selection.as_ref().map(|mask| mask.as_raw().as_slice()),
            progress: Some(&report),
        };
        let removed = crate::inpaint::remove_object(&layer, stroke.as_raw(), &options)
            .ok_or_else(|| CommandError::new(ErrorCode::Cancelled, "Removal was cancelled"))?;
        encode_png(&DynamicImage::ImageRgba8(removed))
    })
    .await
    .context("Task error")??;
    Ok(Response::new(png))
}

fn decode_layer(
    bytes: &[u8],
    cancelled: &Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<image::RgbaImage> {
    crate::commands::cancel::StopToken::new(Arc::clone(cancelled)).interrupted()?;
    let decoded = decode_bytes(bytes).context("Failed to load image")?;
    ensure_max_dimensions(decoded.width(), decoded.height())?;
    Ok(decoded.into_rgba8())
}

/// A mask of the layer size, one byte per pixel.
fn decode_mask(
    bytes: &[u8],
    width: u32,
    height: u32,
    what: &str,
) -> CommandResult<image::GrayImage> {
    Ok(decode_matching(bytes, width, height, what)?.into_luma8())
}

/// An envelope image that must match the layer size.
fn decode_matching(
    bytes: &[u8],
    width: u32,
    height: u32,
    what: &str,
) -> CommandResult<DynamicImage> {
    let decoded = decode_bytes(bytes).context(format!("Failed to load {what}"))?;
    if decoded.width() != width || decoded.height() != height {
        return Err(CommandError::new(
            ErrorCode::RegionOutOfBounds,
            format!("The {what} does not match the image size"),
        ));
    }
    Ok(decoded)
}

/// The flattened document is only a source of samples; the result is still written to the sent
/// layer. Empty means samples come from the layer itself.
fn flattened_source(
    bytes: &[u8],
    width: u32,
    height: u32,
) -> CommandResult<Option<image::RgbaImage>> {
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some(
        decode_matching(bytes, width, height, "flattened document")?.into_rgba8(),
    ))
}

/// Emits `content-fill-progress` on each whole-percent change; returns false once cancelled.
pub(super) fn fill_progress<'a>(
    app: &'a tauri::AppHandle,
    request_id: u64,
    cancelled: &'a std::sync::atomic::AtomicBool,
) -> impl Fn(f32) -> bool + Send + Sync + 'a {
    let reported = std::sync::atomic::AtomicU32::new(u32::MAX);
    move |share: f32| {
        if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            return false;
        }
        let percent = (share * 100.0).round() as u32;
        if reported.swap(percent, std::sync::atomic::Ordering::Relaxed) != percent
            && let Err(e) = app.emit(
                "content-fill-progress",
                FillProgress {
                    request_id,
                    percent,
                },
            )
        {
            tracing::warn!("Failed to emit content-fill-progress: {}", e);
        }
        true
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContentAwareMoveArgs {
    /// Length of the layer PNG in the envelope; the selection mask PNG takes the rest.
    image_len: usize,
    /// Where the selection moves, as a [`crate::content_move::Placement`] `[a, b, c, d, e, f]`.
    matrix: [f64; 6],
    mode: MoveModeArg,
    structure: u8,
    color: u8,
    /// Request id used to cancel the move and to tag progress events.
    request_id: u64,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum MoveModeArg {
    Move,
    Extend,
}

impl From<MoveModeArg> for crate::content_move::MoveMode {
    fn from(mode: MoveModeArg) -> Self {
        match mode {
            MoveModeArg::Move => Self::Move,
            MoveModeArg::Extend => Self::Extend,
        }
    }
}

/// Moves the selection by `matrix` and fills its new edge band and, in `move` mode, the old place
/// ([`crate::content_move`]). One command, since the second fill reads the first's result.
#[tauri::command]
pub async fn content_aware_move(
    app: tauri::AppHandle,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request: Request<'_>,
) -> CommandResult<Response> {
    let (args, data): (ContentAwareMoveArgs, Vec<u8>) =
        unpack_call_checked(&request, |args: &ContentAwareMoveArgs, _| {
            if !crate::content_move::STRUCTURE_RANGE.contains(&args.structure) {
                return Err("Structure must be within 1..=7".into());
            }
            if !crate::content_move::COLOR_RANGE.contains(&args.color) {
                return Err("Color must be within 0..=10".into());
            }
            Ok(())
        })?;
    let placement = crate::content_move::Placement::new(args.matrix)
        .ok_or("Matrix must be finite and invertible")?;
    let guard = cancel.begin(args.request_id);
    let cancelled = guard.token();

    let png = crate::blocking::spawn(move || {
        let images = split_fill_payload(&data, args.image_len, None, None)?;
        let layer = decode_layer(images.image, &cancelled)?;
        let (width, height) = layer.dimensions();
        let selection = decode_mask(images.mask, width, height, "selection mask")?;
        let report = fill_progress(&app, args.request_id, &cancelled);
        let moved = crate::content_move::content_aware_move(
            &layer,
            selection.as_raw(),
            &crate::content_move::MoveOptions {
                placement,
                mode: args.mode.into(),
                structure: args.structure,
                color: args.color,
                progress: Some(&report),
            },
        )
        .ok_or_else(|| {
            CommandError::new(ErrorCode::Cancelled, "Content-aware move was cancelled")
        })?;
        encode_png(&DynamicImage::ImageRgba8(moved))
    })
    .await
    .context("Task error")??;
    Ok(Response::new(png))
}

/// Runs the local background model on the user's box; the model segments the main object. The
/// reply is a same-size PNG with the mask in alpha. Cloud providers are never used.
#[tauri::command]
pub async fn select_object(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request: Request<'_>,
) -> CommandResult<Response> {
    let (args, png): (SelectObjectArgs, Vec<u8>) = unpack_call(&request)?;
    let guard = cancel.begin(args.request_id);
    let mask = crate::commands::background::run_local_model_png(
        png,
        args.model_type,
        args.custom_model_path,
        args.device,
        guard.token(),
    )
    .await?;
    Ok(Response::new(mask))
}

/// Returns the version written, `None` if the file is saved but its version could not be read.
#[tauri::command]
pub async fn save_designer_image(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request: Request<'_>,
) -> CommandResult<Option<FileRevision>> {
    let (args, data): (SaveArgs, Vec<u8>) = unpack_call(&request)?;
    let guard = args.request_id.map(|id| cancel.begin(id));
    let stop = guard
        .as_ref()
        .map(|guard| crate::commands::cancel::StopToken::new(guard.token()));
    crate::read_only::deny_write(&args.path)?;
    args.metadata().prepare().await?;

    crate::blocking::spawn(move || save_designer_sync(&data, &args, stop.as_ref()))
        .await
        .context("Task error")?
}

/// Metadata of the file being replaced is read under its edit, so that no rating slips in between.
/// Another source is read first, as one save never holds two edits.
fn save_designer_sync(
    data: &[u8],
    args: &SaveArgs,
    stop: Option<&crate::commands::cancel::StopToken>,
) -> CommandResult<Option<FileRevision>> {
    let image_format = output_format(&args.format.clone().unwrap_or_else(|| ext_of(&args.path)))?;

    let safe_path = resolve_output_path(&args.path)?;
    let carry = args.metadata();
    let read_apart = if carry.is_from(&safe_path) {
        refuse_detail_loss(&safe_path)?;
        None
    } else {
        let _edit = carry.source.map(FileEdit::begin);
        Some(carry.read()?)
    };
    let destination =
        ChosenDestination::claim(&safe_path.to_string_lossy(), args.existing, carry.source)?;
    // The document is one frame: it does not replace an animation or the pages it came from.
    if let Some(source) = &args.metadata_from {
        crate::commands::file_ops::refuse_frame_loss(source, destination.edit())?;
    }
    let metadata = match read_apart {
        Some(metadata) => metadata,
        None => carry.read()?,
    };
    metadata.refuse_xmp_loss(destination.edit())?;

    let img = decode_bytes(data).context("Failed to load image")?;

    ensure_max_dimensions(img.width(), img.height())?;

    if let Some(stop) = stop {
        stop.interrupted()?;
    }

    crate::commands::file_ops::write_image_atomic(destination.edit(), stop, |writer| {
        encode_designer_image(&img, image_format, args.quality, &metadata, stop, writer)
    })?;
    let written = destination.edit().published();
    destination.commit();
    Ok(written)
}

/// Refuses the document over a source above the side limit: its pixels came from a downscaled
/// frame. Precedes the version check, whose answer would send the original to the trash.
fn refuse_detail_loss(source: &Path) -> CommandResult<()> {
    let oversized = crate::frame_geometry::header_dimensions(&source.to_string_lossy())
        .filter(|&(width, height)| exceeds_max_dimensions(width, height));
    let Some((width, height)) = oversized else {
        return Ok(());
    };
    let name = source.file_name().unwrap_or_default().to_string_lossy();
    Err(CommandError::new(
        ErrorCode::DetailWouldBeLost,
        format!("{name} is {width}x{height} and was opened downscaled"),
    )
    .with("name", name)
    .with("max", MAX_IMAGE_DIMENSIONS.to_string()))
}

/// Shared by save and measure so the size estimate counts the metadata the save writes. IPC
/// fields stay flat per command: `deny_unknown_fields` does not work with `#[serde(flatten)]`.
struct MetadataCarry<'a> {
    source: Option<&'a str>,
    revision: Option<FileRevision>,
    strip_gps: bool,
    strip_place_names: bool,
}

impl MetadataCarry<'_> {
    async fn prepare(&self) -> CommandResult<()> {
        if let Some(source) = self.source {
            crate::archive::ensure_ready(source).await?;
        }
        Ok(())
    }

    fn is_from(&self, path: &Path) -> bool {
        self.source
            .is_some_and(|source| same_file(Path::new(source), path))
    }

    /// Neither the ICC profile nor the density is carried: the canvas converts to sRGB and may be
    /// turned or framed unlike the source. Fails when the source is outdated or gone.
    fn read(&self) -> CommandResult<CarriedMetadata> {
        let Some(source) = self.source else {
            return Ok(CarriedMetadata::default());
        };
        let mut metadata = crate::pixel_source::read_metadata(source)
            .without_profile()
            .without_resolution();
        // After the read, so a replacement that lands during it is refused too.
        self.ensure_source_current(source)?;
        if self.strip_gps {
            metadata = metadata.without_gps();
        }
        if self.strip_place_names {
            metadata = metadata.without_place_names();
        }
        Ok(metadata)
    }

    fn ensure_source_current(&self, source: &str) -> CommandResult<()> {
        let Some(revision) = self.revision else {
            return Ok(());
        };
        let path = Path::new(source);
        if FileRevision::of_existing(path)?.is_some() {
            return revision.ensure_current(path, OwnEdits::Accept);
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        Err(
            CommandError::new(ErrorCode::FileOutdated, format!("{source} is gone"))
                .with("name", name.into_owned()),
        )
    }
}

impl SaveArgs {
    fn metadata(&self) -> MetadataCarry<'_> {
        MetadataCarry {
            source: self.metadata_from.as_deref(),
            revision: self.metadata_revision,
            strip_gps: self.strip_gps,
            strip_place_names: self.strip_place_names,
        }
    }
}

impl MeasureArgs {
    fn metadata(&self) -> MetadataCarry<'_> {
        MetadataCarry {
            source: self.metadata_from.as_deref(),
            revision: self.metadata_revision,
            strip_gps: self.strip_gps,
            strip_place_names: self.strip_place_names,
        }
    }

    /// An outdated source leaves the export without metadata.
    fn carried(&self) -> CommandResult<CarriedMetadata> {
        match self.metadata().read() {
            Err(error) if error.code() == ErrorCode::FileOutdated => Ok(CarriedMetadata::default()),
            result => result,
        }
    }
}

/// Shared by save and the size estimate, so both match byte for byte. `quality` is JPEG quality
/// (default 90); for WebP it selects lossy, and WebP is lossless without it.
fn encode_designer_image<W: Write + Seek>(
    img: &DynamicImage,
    format: ImageFormat,
    quality: Option<u8>,
    metadata: &CarriedMetadata,
    stop: impl webpx::Stop,
    writer: &mut W,
) -> CommandResult<()> {
    match (format, quality) {
        (ImageFormat::Jpeg, _) => metadata.encode_with(
            img,
            MetadataEncoder::Jpeg {
                quality: Some(quality.unwrap_or(90)),
            },
            writer,
        ),
        (ImageFormat::WebP, Some(quality)) => {
            let encoded = crate::pixel_source::encode_lossy_webp(img, quality, stop)?;
            let encoded = metadata.embed_in_webp(encoded, (img.width(), img.height()))?;
            writer
                .write_all(&encoded)
                .map_err(|e| CommandError::from(e).context("Failed to save image"))
        }
        // TIFF goes through `metadata` even without any, for the compression it writes with.
        _ if metadata.is_empty() && format != ImageFormat::Tiff => img
            .write_to(writer, format)
            .map_err(|e| CommandError::from(e).context("Failed to save image")),
        _ => metadata.encode(img, format, writer),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MeasureArgs {
    /// Key of the image in the tail. An empty tail measures the kept image with this key.
    source: String,
    /// Format extension without a dot, chosen the same way as in a save.
    format: String,
    quality: Option<u8>,
    /// As in a save: metadata counts toward the file size.
    #[serde(default)]
    metadata_from: Option<String>,
    #[serde(default)]
    metadata_revision: Option<FileRevision>,
    #[serde(default)]
    strip_gps: bool,
    #[serde(default)]
    strip_place_names: bool,
}

/// The last decoded image the export dialog measured, so a new format or quality does not
/// resend and decode it. One image at most, dropped when the dialog closes.
#[derive(Default)]
pub struct MeasureSourceState(parking_lot::Mutex<Option<(String, Arc<DynamicImage>)>>);

impl MeasureSourceState {
    fn get(&self, key: &str) -> Option<Arc<DynamicImage>> {
        let kept = self.0.lock();
        kept.as_ref()
            .filter(|(kept_key, _)| kept_key == key)
            .map(|(_, image)| Arc::clone(image))
    }

    fn keep(&self, key: String, image: Arc<DynamicImage>) {
        *self.0.lock() = Some((key, image));
    }

    fn release(&self) {
        *self.0.lock() = None;
    }
}

/// Encodes in memory with the save encoder and returns the byte size. `None` asks for the
/// image: the tail is empty and the kept image has another key.
#[tauri::command]
pub async fn measure_designer_image(
    request: Request<'_>,
    kept: tauri::State<'_, MeasureSourceState>,
) -> CommandResult<Option<u64>> {
    let (mut args, data): (MeasureArgs, Vec<u8>) = unpack_call(&request)?;
    let source = std::mem::take(&mut args.source);
    let reused = if data.is_empty() {
        let Some(image) = kept.get(&source) else {
            return Ok(None);
        };
        Some(image)
    } else {
        None
    };
    args.metadata().prepare().await?;
    let (image, length) = crate::blocking::spawn(move || {
        let image = match reused {
            Some(image) => image,
            None => Arc::new(decode_measure_source(&data)?),
        };
        let metadata = args.carried()?;
        let length = measure_designer_sync(&image, &args.format, args.quality, &metadata)?;
        Ok::<_, CommandError>((image, length))
    })
    .await
    .context("Task error")??;
    kept.keep(source, image);
    Ok(Some(length))
}

/// Drops the image kept for measuring. The export dialog calls it on close.
#[tauri::command]
pub fn release_designer_measure(kept: tauri::State<'_, MeasureSourceState>) {
    kept.release();
}

fn decode_measure_source(data: &[u8]) -> CommandResult<DynamicImage> {
    let img = decode_bytes(data).context("Failed to load image")?;
    ensure_max_dimensions(img.width(), img.height())?;
    Ok(img)
}

fn measure_designer_sync(
    img: &DynamicImage,
    format: &str,
    quality: Option<u8>,
    metadata: &CarriedMetadata,
) -> CommandResult<u64> {
    let image_format = output_format(format)?;
    let mut counter = LengthCounter::default();
    encode_designer_image(
        img,
        image_format,
        quality,
        metadata,
        webpx::Unstoppable,
        &mut counter,
    )?;
    Ok(counter.length)
}

/// A writer that stores nothing and only tracks how far it was written to. The length is the
/// furthest position, since encoders seek back to write a header after the data.
#[derive(Default)]
struct LengthCounter {
    position: u64,
    length: u64,
}

impl Write for LengthCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.position = self
            .position
            .checked_add(buf.len() as u64)
            .ok_or_else(|| std::io::Error::other("measured length overflows"))?;
        self.length = self.length.max(self.position);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Seek for LengthCounter {
    fn seek(&mut self, target: std::io::SeekFrom) -> std::io::Result<u64> {
        let position = match target {
            std::io::SeekFrom::Start(offset) => Some(offset),
            std::io::SeekFrom::Current(delta) => self.position.checked_add_signed(delta),
            std::io::SeekFrom::End(delta) => self.length.checked_add_signed(delta),
        };
        self.position = position.ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before the start")
        })?;
        Ok(self.position)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::envelope::split_payload;
    use image::Rgba;

    fn save_plain(
        data: &[u8],
        path: &str,
        format: Option<String>,
        quality: Option<u8>,
    ) -> CommandResult<Option<FileRevision>> {
        let args = SaveArgs {
            path: path.to_string(),
            format,
            quality,
            metadata_from: None,
            metadata_revision: None,
            strip_gps: false,
            strip_place_names: false,
            existing: ExistingDestination::Overwrite,
            request_id: None,
        };
        save_designer_sync(data, &args, None)
    }

    fn batch_args(path: &std::path::Path, source: &std::path::Path) -> SaveArgs {
        SaveArgs {
            path: path.to_string_lossy().into_owned(),
            format: None,
            quality: Some(90),
            metadata_from: Some(source.to_string_lossy().into_owned()),
            metadata_revision: None,
            strip_gps: false,
            strip_place_names: false,
            existing: ExistingDestination::Refuse,
            request_id: None,
        }
    }

    /// Arguments of Save and Export, which may replace a file under the name.
    fn document_args(
        path: &std::path::Path,
        source: &std::path::Path,
        strip_gps: bool,
    ) -> SaveArgs {
        SaveArgs {
            existing: ExistingDestination::Overwrite,
            strip_gps,
            ..batch_args(path, source)
        }
    }

    const XMP_GPS_LATITUDE: crate::xmp::Property = crate::xmp::Property {
        qname: "exif:GPSLatitude",
        namespace: "http://ns.adobe.com/exif/1.0/",
    };

    const XMP_CITY: crate::xmp::Property = crate::xmp::Property {
        qname: "photoshop:City",
        namespace: "http://ns.adobe.com/photoshop/1.0/",
    };

    fn taken_at() -> time::PrimitiveDateTime {
        crate::date_taken::parse_exif("2024:05:06 07:08:09").expect("date")
    }

    /// A 20×40 JPEG with coordinates in EXIF and XMP, a city in XMP, a capture date, a rating
    /// and a title.
    fn described_jpeg(path: &std::path::Path) {
        use little_exif::exif_tag::ExifTag;
        use little_exif::rational::uR64;

        image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(20, 40, image::Rgb([9, 8, 7])))
            .save(path)
            .expect("write jpeg");
        let degrees = |value: u32| {
            [value, 0, 0]
                .map(|nominator| uR64 {
                    nominator,
                    denominator: 1,
                })
                .to_vec()
        };
        let mut tags = little_exif::metadata::Metadata::new();
        tags.set_tag(ExifTag::GPSLatitude(degrees(31)));
        tags.set_tag(ExifTag::GPSLatitudeRef("N".to_string()));
        tags.set_tag(ExifTag::GPSLongitude(degrees(35)));
        tags.set_tag(ExifTag::GPSLongitudeRef("E".to_string()));
        tags.write_to_file(path).expect("write gps exif");

        let path_text = path.to_string_lossy();
        crate::date_taken::write(&path_text, taken_at()).expect("write date");
        crate::marks::write(&path_text, &rated()).expect("write marks");
        let captions = crate::metadata::Metadata {
            title: "Sunset over the sea".to_string(),
            ..Default::default()
        };
        crate::metadata::write(&path_text, &captions).expect("write captions");
        crate::xmp::update(
            &crate::file_edit::FileEdit::begin(&path_text),
            &[
                (
                    XMP_GPS_LATITUDE,
                    Some(crate::xmp::Value::Simple("31,0.0N".to_string())),
                ),
                (
                    XMP_CITY,
                    Some(crate::xmp::Value::Simple("Haifa".to_string())),
                ),
            ],
        )
        .expect("write xmp gps");
    }

    fn rated() -> crate::marks::Marks {
        crate::marks::Marks {
            rating: 4,
            label: Some("Green".to_string()),
        }
    }

    const SAMPLE_ICC: &[u8] = b"rinva test icc profile";

    /// A 40×20 JPEG with orientation 6 (displayed as 20×40), an ICC profile and a rating.
    fn oriented_jpeg(path: &std::path::Path) {
        use image::ImageEncoder;

        let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        exif.extend_from_slice(&1u16.to_le_bytes());
        exif.extend_from_slice(&0x0112u16.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&6u16.to_le_bytes());
        exif.extend_from_slice(&[0, 0]);
        exif.extend_from_slice(&0u32.to_le_bytes());

        let file = std::fs::File::create(path).expect("create source");
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(file, 95);
        encoder
            .set_icc_profile(SAMPLE_ICC.to_vec())
            .expect("set icc");
        encoder.set_exif_metadata(exif).expect("set exif");
        let frame = image::RgbImage::from_fn(40, 20, |x, _| image::Rgb([(x * 6) as u8, 0, 0]));
        encoder
            .write_image(frame.as_raw(), 40, 20, image::ExtendedColorType::Rgb8)
            .expect("encode source");
    }

    fn visible_frame_png() -> Vec<u8> {
        encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            20,
            40,
            Rgba([10, 20, 30, 255]),
        )))
        .expect("encode result png")
    }

    /// Orientation and profile are not carried: the pixels come from the canvas already rotated
    /// and converted to sRGB.
    #[test]
    fn batch_save_carries_the_source_metadata_without_orientation_and_profile() {
        use crate::marks::{self, Marks};
        use image::ImageDecoder;

        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        oriented_jpeg(&source);
        let rated = Marks {
            rating: 4,
            label: Some("Green".to_string()),
        };
        marks::write(&source.to_string_lossy(), &rated).expect("write marks");
        let dest = dir.path().join("photo_edited.jpg");

        save_designer_sync(&visible_frame_png(), &batch_args(&dest, &source), None).expect("save");

        let mut decoder = image::ImageReader::open(&dest)
            .expect("open result")
            .with_guessed_format()
            .expect("guess format")
            .into_decoder()
            .expect("decoder");
        assert_eq!(decoder.dimensions(), (20, 40));
        assert_eq!(
            decoder.orientation().expect("orientation"),
            image::metadata::Orientation::NoTransforms
        );
        assert!(decoder.exif_metadata().expect("exif").is_some());
        assert_eq!(decoder.icc_profile().expect("icc"), None);
        assert_eq!(marks::read(&dest.to_string_lossy()), rated);
    }

    #[test]
    fn batch_save_refuses_a_taken_name() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        oriented_jpeg(&source);
        let dest = dir.path().join("taken.jpg");
        std::fs::write(&dest, b"someone else").expect("write occupant");

        let error = save_designer_sync(&visible_frame_png(), &batch_args(&dest, &source), None)
            .expect_err("a taken name must be refused");

        assert_eq!(error.code(), ErrorCode::FileExists);
        assert_eq!(
            std::fs::read(&dest).expect("re-read occupant"),
            b"someone else"
        );
    }

    #[test]
    fn save_over_an_animated_source_is_refused() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("animated.gif");
        let frames = [[200, 0, 0, 255], [0, 0, 200, 255]]
            .map(|color| image::Frame::new(image::RgbaImage::from_pixel(20, 40, Rgba(color))));
        image::codecs::gif::GifEncoder::new(std::fs::File::create(&source).expect("create gif"))
            .encode_frames(frames)
            .expect("write gif");
        let before = std::fs::read(&source).expect("read source");

        let error = save_designer_sync(
            &visible_frame_png(),
            &document_args(&source, &source, false),
            None,
        )
        .expect_err("a one-frame document must not replace an animation");

        assert_eq!(error.code(), ErrorCode::FramesWouldBeLost);
        assert_eq!(std::fs::read(&source).expect("re-read source"), before);
    }

    #[test]
    fn save_over_a_source_opened_downscaled_is_refused() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("panorama.jpg");
        image::RgbImage::from_pixel(MAX_IMAGE_DIMENSIONS + 16, 8, image::Rgb([9, 8, 7]))
            .save(&source)
            .expect("write jpeg");
        let before = std::fs::read(&source).expect("read source");

        for args in [
            document_args(&source, &source, false),
            batch_args(&source, &source),
        ] {
            let error = save_designer_sync(&visible_frame_png(), &args, None)
                .expect_err("a downscaled document must not replace the original");
            assert_eq!(error.code(), ErrorCode::DetailWouldBeLost);
        }
        assert_eq!(std::fs::read(&source).expect("re-read source"), before);

        let copy = dir.path().join("panorama_edited.jpg");
        save_designer_sync(&visible_frame_png(), &batch_args(&copy, &source), None)
            .expect("save a copy");
    }

    #[test]
    fn cancelled_batch_save_leaves_no_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        oriented_jpeg(&source);
        let dest = dir.path().join("photo_edited.jpg");
        let token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stop = crate::commands::cancel::StopToken::new(token);

        let error = save_designer_sync(
            &visible_frame_png(),
            &batch_args(&dest, &source),
            Some(&stop),
        )
        .expect_err("a cancelled write must be refused");

        assert_eq!(error.code(), ErrorCode::Cancelled);
        assert!(!dest.exists());
    }

    #[test]
    fn saving_over_the_source_keeps_its_rating_captions_date_and_location() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);

        save_designer_sync(
            &visible_frame_png(),
            &document_args(&source, &source, false),
            None,
        )
        .expect("save");

        let path = source.to_string_lossy();
        assert_eq!(crate::marks::read(&path), rated());
        assert_eq!(crate::metadata::read(&path).title, "Sunset over the sea");
        assert_eq!(crate::date_taken::read(&path), Some(taken_at()));
        assert!(
            crate::commands::exif::read_sync(&path)
                .and_then(|exif| exif.gps)
                .is_some()
        );
        let packet = crate::xmp::read_packet(&path).expect("xmp packet");
        assert!(packet.contains("exif:GPSLatitude"), "{packet}");
        assert!(packet.contains("Haifa"), "{packet}");
    }

    #[test]
    fn saving_the_document_refuses_a_file_changed_after_it_was_opened() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);
        let opened = FileRevision::of(&source).expect("revision");
        std::fs::write(&source, b"edited in another program").expect("edit outside");

        let error = save_designer_sync(
            &visible_frame_png(),
            &SaveArgs {
                existing: ExistingDestination::Replace(opened),
                ..document_args(&source, &source, false)
            },
            None,
        )
        .expect_err("an outside edit must not be overwritten");

        assert_eq!(error.code(), ErrorCode::FileExists);
        assert_eq!(
            std::fs::read(&source).expect("re-read source"),
            b"edited in another program"
        );
    }

    #[test]
    fn saving_the_document_accepts_the_apps_own_edit_after_it_was_opened() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);
        let opened = FileRevision::of(&source).expect("revision");
        let path = source.to_string_lossy();
        let rerated = crate::marks::Marks {
            rating: 2,
            label: None,
        };
        crate::marks::write(&path, &rerated).expect("rate in the app");

        let written = save_designer_sync(
            &visible_frame_png(),
            &SaveArgs {
                existing: ExistingDestination::Replace(opened),
                ..document_args(&source, &source, false)
            },
            None,
        )
        .expect("save over the app's own edit");

        assert_eq!(written, Some(FileRevision::of(&source).expect("revision")));
        assert_eq!(crate::marks::read(&path), rerated);
    }

    #[test]
    fn saving_the_document_refuses_another_document_saved_over_its_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        let other = dir.path().join("other.jpg");
        for path in [&source, &other] {
            described_jpeg(path);
        }
        let opened = FileRevision::of(&source).expect("revision");
        let save = |from: &std::path::Path, existing| {
            save_designer_sync(
                &visible_frame_png(),
                &SaveArgs {
                    existing,
                    ..document_args(&source, from, false)
                },
                None,
            )
        };
        save(&other, ExistingDestination::Overwrite).expect("save the other document");

        let error = save(&source, ExistingDestination::Replace(opened))
            .expect_err("the other document must not be overwritten unasked");

        assert_eq!(error.code(), ErrorCode::FileExists);
    }

    #[test]
    fn a_copy_takes_metadata_only_from_the_version_the_document_was_opened_from() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);
        let opened = FileRevision::of(&source).expect("revision");
        let rerated = crate::marks::Marks {
            rating: 2,
            label: None,
        };
        crate::marks::write(&source.to_string_lossy(), &rerated).expect("rate in the app");
        let args = |name: &str| SaveArgs {
            metadata_revision: Some(opened),
            ..batch_args(&dir.path().join(name), &source)
        };

        save_designer_sync(&visible_frame_png(), &args("rated.jpg"), None).expect("save a copy");
        let copy = dir.path().join("rated.jpg");
        assert_eq!(crate::marks::read(&copy.to_string_lossy()), rerated);

        let other = dir.path().join("other.jpg");
        described_jpeg(&other);
        std::fs::rename(&other, &source).expect("replace outside");
        let refuse = || {
            let error = save_designer_sync(&visible_frame_png(), &args("copy.jpg"), None)
                .expect_err("metadata of another photo must not be carried");
            assert_eq!(error.code(), ErrorCode::FileOutdated);
            assert!(!dir.path().join("copy.jpg").exists());
        };
        refuse();
        std::fs::remove_file(&source).expect("remove the source");
        refuse();
    }

    #[test]
    fn export_without_location_drops_the_coordinates_and_keeps_the_rest() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);
        let dest = dir.path().join("photo_export.jpg");

        save_designer_sync(
            &visible_frame_png(),
            &document_args(&dest, &source, true),
            None,
        )
        .expect("export");

        let path = dest.to_string_lossy();
        assert!(
            crate::commands::exif::read_sync(&path)
                .and_then(|exif| exif.gps)
                .is_none()
        );
        let packet = crate::xmp::read_packet(&path).expect("xmp packet");
        assert!(!packet.contains("GPS"), "{packet}");
        assert!(packet.contains("Haifa"), "{packet}");
        assert_eq!(crate::marks::read(&path), rated());
        assert_eq!(crate::metadata::read(&path).title, "Sunset over the sea");
        assert_eq!(crate::date_taken::read(&path), Some(taken_at()));
    }

    #[test]
    fn export_without_place_names_drops_the_city_and_keeps_the_coordinates() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);
        let dest = dir.path().join("photo_export.jpg");

        save_designer_sync(
            &visible_frame_png(),
            &SaveArgs {
                strip_place_names: true,
                ..document_args(&dest, &source, false)
            },
            None,
        )
        .expect("export");

        let path = dest.to_string_lossy();
        let packet = crate::xmp::read_packet(&path).expect("xmp packet");
        assert!(!packet.contains("Haifa"), "{packet}");
        assert!(packet.contains("exif:GPSLatitude"), "{packet}");
        assert!(
            crate::commands::exif::read_sync(&path)
                .and_then(|exif| exif.gps)
                .is_some()
        );
        assert_eq!(crate::metadata::read(&path).title, "Sunset over the sea");
    }

    #[test]
    fn envelope_round_trips_typed_params() {
        let json = br#"{"width":8,"height":6,"x":4,"y":5,"tolerance":12,"contiguous":true,"gap":3,"expand":1}"#;
        let mut payload = (json.len() as u32).to_le_bytes().to_vec();
        payload.extend_from_slice(json);
        payload.extend_from_slice(b"rgba-bytes");

        let (raw_json, image) = split_payload(&payload).expect("split");
        let args: FillRegionArgs = serde_json::from_slice(raw_json).expect("parse args");
        assert_eq!((args.width, args.height, args.x, args.y), (8, 6, 4, 5));
        assert!(args.contiguous);
        assert_eq!((args.gap, args.expand), (3, 1));
        assert_eq!(image, b"rgba-bytes");
    }

    #[test]
    fn raw_pixels_reject_a_payload_of_another_size() {
        assert!(raw_pixels(&[0; 2 * 3 * 4], 2, 3).is_ok());
        assert!(raw_pixels(&[0; 2 * 3 * 4 - 1], 2, 3).is_err());
        assert!(raw_pixels(&[], MAX_IMAGE_DIMENSIONS + 1, 1).is_err());
    }

    #[test]
    fn colorize_refuses_an_area_beyond_its_budget() {
        assert!(colorize_area_allowed(8192, 8192).is_ok());
        let error = colorize_area_allowed(8192, 8193).expect_err("the area exceeds the limit");
        assert_eq!(error.code(), ErrorCode::ImageTooLarge);
        assert!(colorize_area_allowed(MAX_IMAGE_DIMENSIONS, MAX_IMAGE_DIMENSIONS).is_err());
    }

    #[test]
    fn content_aware_args_carry_the_fill_settings() {
        let args: ContentAwareFillArgs = serde_json::from_str(
            r#"{"requestId":11,"imageLen":7,"maskLen":3,"regionLen":2,
                "sampling":"wholeLayer","colorAdaptation":"veryHigh",
                "rotationAdaptation":"full","scale":true,
                "mirror":true,"expand":8}"#,
        )
        .expect("parse args");
        assert_eq!(args.request_id, 11);
        assert_eq!(args.image_len, 7);
        assert_eq!(args.mask_len, Some(3));
        assert_eq!(args.region_len, Some(2));
        assert!(matches!(args.sampling, SamplingScope::WholeLayer));
        assert!(matches!(args.color_adaptation, AdaptationLevel::VeryHigh));
        assert!(matches!(args.rotation_adaptation, RotationLevel::Full));
        assert!(args.scale);
        assert!(args.mirror);
        assert_eq!(args.expand, 8);

        for (sent, expected) in [
            ("none", RotationLevel::None),
            ("low", RotationLevel::Low),
            ("medium", RotationLevel::Medium),
            ("high", RotationLevel::High),
        ] {
            let json = format!(r#"{{"requestId":1,"imageLen":7,"rotationAdaptation":"{sent}"}}"#);
            let args: ContentAwareFillArgs =
                serde_json::from_str(&json).expect("parse rotation level");
            assert_eq!(
                std::mem::discriminant(&args.rotation_adaptation),
                std::mem::discriminant(&expected),
                "rotation step {sent} was not parsed"
            );
        }

        for (sent, expected) in [
            ("none", AdaptationLevel::None),
            ("default", AdaptationLevel::Default),
            ("high", AdaptationLevel::High),
        ] {
            let json = format!(r#"{{"requestId":1,"imageLen":7,"colorAdaptation":"{sent}"}}"#);
            let args: ContentAwareFillArgs =
                serde_json::from_str(&json).expect("parse adaptation level");
            assert_eq!(
                std::mem::discriminant(&args.color_adaptation),
                std::mem::discriminant(&expected),
                "step {sent} was not parsed"
            );
        }

        for (sent, expected) in [
            ("auto", SamplingScope::Auto),
            ("nearby", SamplingScope::Nearby),
            ("region", SamplingScope::Region),
        ] {
            let json = format!(r#"{{"requestId":1,"imageLen":7,"sampling":"{sent}"}}"#);
            let args: ContentAwareFillArgs =
                serde_json::from_str(&json).expect("parse sampling scope");
            assert_eq!(
                std::mem::discriminant(&args.sampling),
                std::mem::discriminant(&expected),
                "area {sent} was not parsed"
            );
        }

        let args: ContentAwareFillArgs =
            serde_json::from_str(r#"{"requestId":1,"imageLen":7}"#).expect("parse args");
        assert!(matches!(args.sampling, SamplingScope::Nearby));
        assert!(matches!(args.color_adaptation, AdaptationLevel::Default));
        assert!(matches!(args.rotation_adaptation, RotationLevel::None));
        assert!(!args.scale);
        assert_eq!(args.mask_len, None);
        assert_eq!(args.region_len, None);
        assert!(!args.mirror);
        assert_eq!(args.expand, 0);
    }

    #[test]
    fn remove_args_carry_only_the_lengths_and_the_request() {
        let args: RemoveObjectArgs =
            serde_json::from_str(r#"{"requestId":5,"imageLen":7,"maskLen":3,"selectionLen":2}"#)
                .expect("parse args");
        assert_eq!(args.request_id, 5);
        assert_eq!(args.image_len, 7);
        assert_eq!(args.mask_len, 3);
        assert_eq!(args.selection_len, 2);

        assert!(
            serde_json::from_str::<RemoveObjectArgs>(
                r#"{"requestId":5,"imageLen":7,"maskLen":3,"selectionLen":0,"sampling":"auto"}"#
            )
            .is_err()
        );
    }

    #[test]
    fn content_aware_move_args_carry_the_move_settings() {
        let args: ContentAwareMoveArgs = serde_json::from_str(
            r#"{"requestId":4,"imageLen":7,"matrix":[1,0,0,1,-12,30],"mode":"extend",
                "structure":5,"color":8}"#,
        )
        .expect("parse args");
        assert_eq!(args.request_id, 4);
        assert_eq!(args.image_len, 7);
        assert_eq!(args.matrix, [1.0, 0.0, 0.0, 1.0, -12.0, 30.0]);
        assert!(matches!(args.mode, MoveModeArg::Extend));
        assert_eq!((args.structure, args.color), (5, 8));

        let missing_mode = serde_json::from_str::<ContentAwareMoveArgs>(
            r#"{"requestId":4,"imageLen":7,"matrix":[1,0,0,1,1,0],"structure":4,"color":0}"#,
        );
        assert!(missing_mode.is_err(), "the mode must be sent explicitly");
    }

    #[test]
    fn fill_payload_splits_into_four_images() {
        let data = b"IMAGEMASKREGIONFLAT";
        let images = split_fill_payload(data, 5, Some(4), Some(6)).expect("split");
        assert_eq!(images.image, b"IMAGE");
        assert_eq!(images.mask, b"MASK");
        assert_eq!(images.region, b"REGION");
        assert_eq!(images.source, b"FLAT");

        // Without a region length there is no flattened document: samples come from the layer.
        let images = split_fill_payload(data, 5, Some(4), None).expect("split");
        assert_eq!(images.image, b"IMAGE");
        assert_eq!(images.mask, b"MASK");
        assert_eq!(images.region, b"REGIONFLAT");
        assert!(images.source.is_empty());

        // Without a mask length there is no sampling area.
        let images = split_fill_payload(data, 5, None, None).expect("split");
        assert_eq!(images.image, b"IMAGE");
        assert_eq!(images.mask, b"MASKREGIONFLAT");
        assert!(images.region.is_empty());
        assert!(images.source.is_empty());

        assert!(
            split_fill_payload(data, 99, None, None).is_err(),
            "the image is longer than the envelope"
        );
        assert!(
            split_fill_payload(data, 5, Some(99), None).is_err(),
            "the mask is longer than the remainder"
        );
        assert!(
            split_fill_payload(data, 5, Some(4), Some(99)).is_err(),
            "the sampling area is longer than the remainder"
        );
    }

    #[test]
    fn a_cancelled_request_does_not_decode_its_layer() {
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(true));

        let error = decode_layer(b"not a png", &cancelled).expect_err("cancelled");

        assert_eq!(error.code(), ErrorCode::Cancelled);
    }

    #[test]
    fn args_reject_unknown_fields() {
        let err =
            serde_json::from_slice::<ContentAwareFillArgs>(br#"{"imageLen":12,"quality":"high"}"#);
        assert!(err.is_err(), "an unknown field must be rejected");
    }

    #[test]
    fn select_object_args_name_the_model_from_settings() {
        let args: SelectObjectArgs = serde_json::from_str(
            r#"{"requestId":4,"modelType":"isnet","customModelPath":null,"device":"cpu"}"#,
        )
        .expect("parse args");
        assert_eq!(args.request_id, 4);
        assert!(matches!(args.model_type, LocalModelType::ISNet));
        assert!(matches!(args.device, InferenceDevice::Cpu));
        assert!(args.custom_model_path.is_none());
    }

    #[test]
    fn save_keeps_the_original_when_encoding_fails() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("photo.jpg");
        std::fs::write(&dest, b"original bytes").expect("write original");

        // The image is wider than the JPEG limit (65535), so the encoder fails during the write.
        let png = encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::new(70000, 1)))
            .expect("encode source png");

        let result = save_plain(&png, dest.to_str().expect("dest"), None, Some(90));

        assert!(result.is_err(), "expected a JPEG encoding error");
        assert_eq!(
            std::fs::read(&dest).expect("re-read destination"),
            b"original bytes",
            "the original must stay untouched"
        );
    }

    #[test]
    fn save_writes_the_requested_format() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("out.jpg");
        let png = encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            4,
            4,
            Rgba([1, 2, 3, 255]),
        )))
        .expect("encode source png");

        save_plain(&png, dest.to_str().expect("dest"), None, Some(90)).expect("save");

        let written = image::ImageReader::open(&dest)
            .expect("open written")
            .with_guessed_format()
            .expect("guess format");
        assert_eq!(written.format(), Some(ImageFormat::Jpeg));
    }

    #[test]
    fn measured_size_matches_the_written_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let png = encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::from_fn(
            32,
            32,
            |x, y| Rgba([(x * 8) as u8, (y * 8) as u8, 128, 255]),
        )))
        .expect("encode source png");
        let image = decode_measure_source(&png).expect("decode source png");

        for (name, format, quality) in [
            ("out.jpg", "jpg", Some(40)),
            ("out.webp", "webp", Some(60)),
            ("lossless.webp", "webp", None),
            ("out.png", "png", None),
            // The TIFF encoder seeks back to write the directory.
            ("out.tiff", "tiff", None),
        ] {
            let dest = dir.path().join(name);
            save_plain(&png, dest.to_str().expect("dest"), None, quality).expect("save");

            let measured =
                measure_designer_sync(&image, format, quality, &CarriedMetadata::default())
                    .expect("measure");
            let written = std::fs::metadata(&dest).expect("written metadata").len();
            assert_eq!(measured, written, "{name}");
        }
    }

    #[test]
    fn measured_size_counts_the_carried_metadata() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.jpg");
        described_jpeg(&source);

        for strip in [false, true] {
            let dest = dir.path().join(format!("photo_export_{strip}.jpg"));
            save_designer_sync(
                &visible_frame_png(),
                &SaveArgs {
                    strip_place_names: strip,
                    ..document_args(&dest, &source, strip)
                },
                None,
            )
            .expect("export");

            let measure = MeasureArgs {
                source: "frame".to_string(),
                format: "jpg".to_string(),
                quality: Some(90),
                metadata_from: Some(source.to_string_lossy().into_owned()),
                metadata_revision: None,
                strip_gps: strip,
                strip_place_names: strip,
            };
            let measured = measure_designer_sync(
                &decode_measure_source(&visible_frame_png()).expect("decode frame"),
                &measure.format,
                measure.quality,
                &measure.carried().expect("read metadata"),
            )
            .expect("measure");

            assert_eq!(
                measured,
                std::fs::metadata(&dest).expect("written metadata").len(),
                "strip = {strip}"
            );
        }
    }

    #[test]
    fn webp_quality_switches_to_lossy_compression() {
        let png = encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::from_fn(
            64,
            64,
            |x, y| Rgba([(x * 4) as u8, (y * 4) as u8, ((x ^ y) * 4) as u8, 255]),
        )))
        .expect("encode source png");
        let image = decode_measure_source(&png).expect("decode source png");

        let none = CarriedMetadata::default();
        let lossless = measure_designer_sync(&image, "webp", None, &none).expect("lossless");
        let lossy = measure_designer_sync(&image, "webp", Some(10), &none).expect("lossy");

        assert!(lossy < lossless, "{lossy} >= {lossless}");
    }

    #[test]
    fn measuring_reuses_only_the_image_kept_under_its_key() {
        let kept = MeasureSourceState::default();
        let image = Arc::new(DynamicImage::new_rgba8(2, 2));
        kept.keep("first".to_string(), Arc::clone(&image));

        assert!(
            kept.get("first")
                .is_some_and(|found| Arc::ptr_eq(&found, &image))
        );
        assert!(kept.get("second").is_none());

        kept.release();
        assert!(kept.get("first").is_none());
    }

    #[test]
    fn save_refuses_formats_it_cannot_encode() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let png = encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            4,
            4,
            Rgba([1, 2, 3, 255]),
        )))
        .expect("encode source png");

        for name in [
            "photo.cr2",
            "photo.heic",
            "photo.jxl",
            "photo.svg",
            "photo.avif",
        ] {
            let dest = dir.path().join(name);
            std::fs::write(&dest, b"original bytes").expect("write original");

            let error = save_plain(&png, dest.to_str().expect("dest"), None, Some(90))
                .expect_err("a format that cannot be written must be refused");

            assert_eq!(error.code(), ErrorCode::UnsupportedFormat, "{name}");
            assert_eq!(
                std::fs::read(&dest).expect("re-read destination"),
                b"original bytes",
                "{name}: the original must stay untouched"
            );
        }
    }

    #[test]
    fn save_writes_an_icon_as_ico() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let dest = dir.path().join("favicon.ico");
        let png = encode_png(&DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            16,
            16,
            Rgba([1, 2, 3, 255]),
        )))
        .expect("encode source png");

        save_plain(&png, dest.to_str().expect("dest"), None, Some(90)).expect("save");

        let written = image::ImageReader::open(&dest)
            .expect("open written")
            .with_guessed_format()
            .expect("guess format");
        assert_eq!(written.format(), Some(ImageFormat::Ico));
    }
}
