use super::designer::fill_progress;
use super::envelope::unpack_call_checked;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::seam_carve::{ScaleError, ScaleOptions, content_aware_scale};
use crate::utils::ensure_max_dimensions;
use image::RgbaImage;
use serde::Deserialize;
use tauri::ipc::{Request, Response};

/// The envelope tail holds the source RGBA (`width × height`), followed by one protection byte
/// per pixel when `protect` is set.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContentAwareScaleArgs {
    width: u32,
    height: u32,
    target_width: u32,
    target_height: u32,
    /// Percentage of the size change handled by seams.
    amount: u8,
    protect: bool,
    protect_skin: bool,
    request_id: u64,
}

impl ContentAwareScaleArgs {
    fn check(&self) -> CommandResult<()> {
        ensure_max_dimensions(self.width, self.height)?;
        ensure_max_dimensions(self.target_width, self.target_height)?;
        if self.width == 0 || self.height == 0 || self.target_width == 0 || self.target_height == 0
        {
            return Err("Content-aware scale needs non-empty sizes".into());
        }
        if self.amount > 100 {
            return Err("Content-aware scale amount exceeds 100 %".into());
        }
        Ok(())
    }
}

fn split_scale_payload(
    data: Vec<u8>,
    args: &ContentAwareScaleArgs,
) -> CommandResult<(RgbaImage, Option<Vec<u8>>)> {
    let pixels = args.width as usize * args.height as usize;
    let expected = pixels * 4 + if args.protect { pixels } else { 0 };
    if data.len() != expected {
        return Err("Content-aware scale payload does not match its declared size".into());
    }
    let mut data = data;
    let protect = args.protect.then(|| data.split_off(pixels * 4));
    let image = RgbaImage::from_raw(args.width, args.height, data)
        .ok_or("Content-aware scale pixels do not match their size")?;
    Ok((image, protect))
}

/// Removes or duplicates lowest-energy seams until the size is `target_width × target_height`.
/// Progress goes out as `content-fill-progress`; cancellation yields [`ErrorCode::Cancelled`].
#[tauri::command]
pub async fn content_aware_scale_layer(
    app: tauri::AppHandle,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request: Request<'_>,
) -> CommandResult<Response> {
    let (args, data): (ContentAwareScaleArgs, Vec<u8>) =
        unpack_call_checked(&request, |args: &ContentAwareScaleArgs, _| args.check())?;
    let guard = cancel.begin(args.request_id);
    let cancelled = guard.token();

    let pixels = crate::blocking::spawn(move || {
        let (image, protect) = split_scale_payload(data, &args)?;
        let report = fill_progress(&app, args.request_id, &cancelled);
        let options = ScaleOptions {
            amount: f32::from(args.amount) / 100.0,
            protect: protect.as_deref(),
            protect_skin: args.protect_skin,
            progress: Some(&report),
        };
        content_aware_scale(&image, args.target_width, args.target_height, &options)
            .map(RgbaImage::into_raw)
            .map_err(|error| match error {
                ScaleError::Cancelled => {
                    CommandError::new(ErrorCode::Cancelled, "Content-aware scale was cancelled")
                }
                ScaleError::Resample(detail) => detail.into(),
            })
    })
    .await
    .context("Task error")??;
    Ok(Response::new(pixels))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(json: &str) -> ContentAwareScaleArgs {
        serde_json::from_str(json).expect("parse args")
    }

    const PROTECTED: &str = r#"{"width":3,"height":2,"targetWidth":2,"targetHeight":2,
        "amount":100,"protect":true,"protectSkin":false,"requestId":1}"#;

    #[test]
    fn args_carry_the_sizes_and_settings() {
        let parsed = args(
            r#"{"width":30,"height":20,"targetWidth":24,"targetHeight":21,
                "amount":80,"protect":true,"protectSkin":true,"requestId":7}"#,
        );
        assert_eq!((parsed.width, parsed.height), (30, 20));
        assert_eq!((parsed.target_width, parsed.target_height), (24, 21));
        assert_eq!(parsed.amount, 80);
        assert!(parsed.protect && parsed.protect_skin);
        assert_eq!(parsed.request_id, 7);
        assert!(parsed.check().is_ok());

        assert!(
            serde_json::from_str::<ContentAwareScaleArgs>(
                r#"{"width":3,"height":2,"targetWidth":2,"targetHeight":2,"amount":100,
                    "protect":false,"protectSkin":false,"requestId":1,"mode":"fast"}"#
            )
            .is_err()
        );
    }

    #[test]
    fn args_reject_an_amount_beyond_a_hundred_and_empty_sizes() {
        let mut over = args(PROTECTED);
        over.amount = 101;
        assert!(over.check().is_err());
        let mut empty = args(PROTECTED);
        empty.target_width = 0;
        assert!(empty.check().is_err());
    }

    #[test]
    fn payload_splits_into_pixels_and_protection() {
        let mut data: Vec<u8> = (0..24).collect();
        data.extend([0, 255, 0, 255, 0, 255]);

        let (image, protect) = split_scale_payload(data, &args(PROTECTED)).expect("split");

        assert_eq!(image.dimensions(), (3, 2));
        assert_eq!(image.get_pixel(2, 1).0, [20, 21, 22, 23]);
        assert_eq!(protect, Some(vec![0, 255, 0, 255, 0, 255]));

        assert!(split_scale_payload(vec![0; 24], &args(PROTECTED)).is_err());
    }
}
