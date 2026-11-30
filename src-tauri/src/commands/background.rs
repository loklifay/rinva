//! Background removal: local models through the optional ONNX plugin, and cloud APIs
//! (remove.bg, carve.photos).

use crate::commands::cancel::BatchCancelState;
use crate::commands::file_ops::{ChosenDestination, ExistingDestination};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::ContentRevision;
use crate::models::image_info::ImageData;
use crate::models::settings::{BackgroundRemovalProvider, InferenceDevice, LocalModelType};
use crate::onnx_bridge;
use crate::onnx_bridge::types::{OUTPUT_MIN_MAX, OUTPUT_SIGMOID_MIN_MAX, Preprocessing};
use crate::pixel_source::{CarriedMetadata, PixelSource};
use image::{DynamicImage, GenericImageView, ImageFormat};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Emitter;

/// The HTTP status goes into the params so the UI can tell a key rejection (401, 403) from a
/// file size rejection (413) without reading the response body.
fn api_rejected(provider: &'static str, status: reqwest::StatusCode, body: &str) -> CommandError {
    CommandError::new(
        ErrorCode::ApiRejected,
        format!("{provider} API error ({status}): {body}"),
    )
    .with("provider", provider)
    .with("status", status.as_u16().to_string())
}

/// The URL comes from a third-party service: only https on the provider's domain is allowed (SSRF).
/// The suffix match includes the dot, so `carve.photos.attacker.example` fails.
fn carve_result_url(raw: &str) -> CommandResult<reqwest::Url> {
    let parsed: reqwest::Url = raw.parse().map_err(|_| {
        CommandError::new(ErrorCode::UrlNotAllowed, "Invalid image URL in response")
    })?;

    if parsed.scheme() != "https" {
        return Err(CommandError::new(
            ErrorCode::UrlNotAllowed,
            "Image URL must use HTTPS",
        ));
    }

    match parsed.host_str() {
        Some(host) if host == "carve.photos" || host.ends_with(".carve.photos") => Ok(parsed),
        _ => Err(CommandError::new(
            ErrorCode::UrlNotAllowed,
            "Image URL host is not allowed",
        )),
    }
}

/// Cap on the pause between polls; the pause grows by a factor of 5/3 per attempt.
const MAX_POLL_DELAY_SECS: u64 = 30;

fn next_poll_delay(current: u64) -> u64 {
    (current * 5 / 3).min(MAX_POLL_DELAY_SECS)
}

/// Encoding a full-size frame as PNG takes seconds, so it runs off the Tokio workers.
async fn encode_png(img: DynamicImage) -> CommandResult<Vec<u8>> {
    tokio::task::spawn_blocking(move || {
        let mut buffer = Cursor::new(Vec::new());
        img.write_to(&mut buffer, ImageFormat::Png)
            .map_err(|e| CommandError::from(format!("Failed to encode image: {}", e)))?;
        Ok(buffer.into_inner())
    })
    .await
    .context("Task failed")?
}

/// Decoding the provider's response is as slow as encoding, so it also runs off the workers.
async fn decode_rgba(bytes: Vec<u8>) -> CommandResult<image::RgbaImage> {
    tokio::task::spawn_blocking(move || {
        crate::utils::decode_bytes(&bytes)
            .map(DynamicImage::into_rgba8)
            .map_err(|e| CommandError::from(format!("Failed to decode result: {}", e)))
    })
    .await
    .context("Task failed")?
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub size_bytes: u64,
    pub download_url: String,
    pub description: String,
    pub downloaded: bool,
    pub local_path: Option<String>,
}

/// Built-in background removal model. The stable `id` links settings, the model file name (see
/// [`model_file_name`]) and the UI.
struct BuiltinModel {
    id: &'static str,
    name: &'static str,
    /// Exact file size; also used to check download completeness without `Content-Length`.
    size_bytes: u64,
    download_url: &'static str,
    /// SHA-256 pinned in the build: response headers are as forgeable as the file.
    sha256: &'static str,
    description: &'static str,
    /// Side of the network's square input.
    input_size: u32,
    /// Input preparation and output decoding follow the model authors: rembg for its models,
    /// BRIA's `utilities.py` for RMBG 1.4.
    preprocessing: Preprocessing,
}

/// ImageNet normalisation used to train U2Net and BiRefNet.
const IMAGENET_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const IMAGENET_STD: [f32; 3] = [0.229, 0.224, 0.225];

/// rembg models are published as a single GitHub release; the project has no Hugging Face
/// repository.
const BIREFNET: BuiltinModel = BuiltinModel {
    id: "birefnet",
    name: "BiRefNet",
    size_bytes: 972_666_916,
    download_url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/BiRefNet-general-epoch_244.onnx",
    sha256: "58f621f00f5d756097615970a88a791584600dcf7c45b18a0a6267535a1ebd3c",
    description: "Best quality, slow (1024x1024)",
    input_size: 1024,
    preprocessing: Preprocessing {
        mean: IMAGENET_MEAN,
        std: IMAGENET_STD,
        output: OUTPUT_SIGMOID_MIN_MAX,
    },
};

const RMBG_14: BuiltinModel = BuiltinModel {
    id: "rmbg-1.4",
    name: "RMBG 1.4",
    size_bytes: 176_153_355,
    download_url: "https://huggingface.co/briaai/RMBG-1.4/resolve/main/onnx/model.onnx",
    sha256: "8cafcf770b06757c4eaced21b1a88e57fd2b66de01b8045f35f01535ba742e0f",
    description: "Good quality, smaller size",
    input_size: 1024,
    preprocessing: Preprocessing {
        mean: [0.5; 3],
        std: [1.0; 3],
        output: OUTPUT_MIN_MAX,
    },
};

const U2NET: BuiltinModel = BuiltinModel {
    id: "u2net",
    name: "U2Net",
    size_bytes: 175_997_641,
    download_url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net.onnx",
    sha256: "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491",
    description: "Classic model, good quality",
    input_size: 320,
    preprocessing: Preprocessing {
        mean: IMAGENET_MEAN,
        std: IMAGENET_STD,
        output: OUTPUT_MIN_MAX,
    },
};

const U2NET_LITE: BuiltinModel = BuiltinModel {
    id: "u2net-lite",
    name: "U2Net Lite",
    size_bytes: 4_574_861,
    download_url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
    sha256: "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8",
    description: "Fast, smaller size, lower quality",
    input_size: 320,
    preprocessing: Preprocessing {
        mean: IMAGENET_MEAN,
        std: IMAGENET_STD,
        output: OUTPUT_MIN_MAX,
    },
};

const ISNET: BuiltinModel = BuiltinModel {
    id: "isnet",
    name: "ISNet-DIS",
    size_bytes: 178_648_008,
    download_url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
    sha256: "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a",
    description: "Balanced quality and speed",
    input_size: 1024,
    preprocessing: Preprocessing {
        mean: [0.5; 3],
        std: [1.0; 3],
        output: OUTPUT_MIN_MAX,
    },
};

/// Catalog in model list display order.
const BUILTIN_MODELS: [&BuiltinModel; 5] = [&BIREFNET, &RMBG_14, &U2NET, &U2NET_LITE, &ISNET];

/// Input side for a custom model, whose network the app knows nothing about.
const CUSTOM_MODEL_INPUT_SIZE: u32 = 320;

/// The built-in model for a settings type; a custom model has none.
fn builtin_model(model_type: &LocalModelType) -> Option<&'static BuiltinModel> {
    match model_type {
        LocalModelType::BiRefNet => Some(&BIREFNET),
        LocalModelType::Rmbg14 => Some(&RMBG_14),
        LocalModelType::U2Net => Some(&U2NET),
        LocalModelType::U2NetLite => Some(&U2NET_LITE),
        LocalModelType::ISNet => Some(&ISNET),
        LocalModelType::Custom => None,
    }
}

fn builtin_model_by_id(id: &str) -> Option<&'static BuiltinModel> {
    BUILTIN_MODELS.into_iter().find(|model| model.id == id)
}

impl From<&BuiltinModel> for ModelInfo {
    fn from(model: &BuiltinModel) -> Self {
        Self {
            id: model.id.to_string(),
            name: model.name.to_string(),
            size_bytes: model.size_bytes,
            download_url: model.download_url.to_string(),
            description: model.description.to_string(),
            downloaded: false,
            local_path: None,
        }
    }
}

pub fn get_available_models() -> Vec<ModelInfo> {
    BUILTIN_MODELS.into_iter().map(ModelInfo::from).collect()
}

pub fn get_models_directory() -> CommandResult<PathBuf> {
    let app_data = crate::app_dirs::data_dir().ok_or("Failed to get app data directory")?;
    Ok(app_data.join("models"))
}

pub async fn ensure_models_directory() -> CommandResult<PathBuf> {
    let models_dir = get_models_directory()?;
    let dir = models_dir.clone();
    tokio::task::spawn_blocking(move || {
        if !dir.exists() {
            std::fs::create_dir_all(&dir).context("Failed to create models directory")?;
        }
        Ok::<(), CommandError>(())
    })
    .await
    .context("Task failed")??;
    Ok(models_dir)
}

fn get_model_path(
    model_type: &LocalModelType,
    custom_path: Option<&str>,
) -> CommandResult<PathBuf> {
    if let LocalModelType::Custom = model_type {
        let path = custom_path.map(PathBuf::from).ok_or_else(|| {
            CommandError::new(ErrorCode::ModelInvalid, "Custom model path not specified")
        })?;

        if !path.exists() {
            return Err(CommandError::new(
                ErrorCode::ModelNotFound,
                format!("Custom model file not found: {}", path.display()),
            )
            .with("name", path.display().to_string()));
        }
        match path.extension().and_then(|e| e.to_str()) {
            Some(ext) if ext.eq_ignore_ascii_case("onnx") => {}
            _ => {
                return Err(CommandError::new(
                    ErrorCode::ModelInvalid,
                    "Custom model must be an .onnx file",
                ));
            }
        }

        return Ok(path);
    }

    let Some(model) = builtin_model(model_type) else {
        return Err(CommandError::new(
            ErrorCode::ModelInvalid,
            "Custom model path not specified",
        ));
    };

    Ok(get_models_directory()?.join(model_file_name(model.id)))
}

/// File name of a built-in model, shared by download, lookup before background removal and both
/// model lists.
fn model_file_name(model_id: &str) -> String {
    format!("{model_id}.onnx")
}

async fn remove_background_local(
    img: DynamicImage,
    model_type: LocalModelType,
    custom_model_path: Option<String>,
    device: InferenceDevice,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<image::RgbaImage> {
    let image_data = encode_png(img).await?;
    let result =
        run_local_model_png(image_data, model_type, custom_model_path, device, cancel).await?;
    decode_rgba(result).await
}

/// Runs a local model over a PNG. The output is a PNG of the same size whose alpha is the model
/// mask multiplied by the source alpha.
pub(crate) async fn run_local_model_png(
    image_data: Vec<u8>,
    model_type: LocalModelType,
    custom_model_path: Option<String>,
    device: InferenceDevice,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<Vec<u8>> {
    if !onnx_bridge::is_available() {
        return Err(CommandError::new(
            ErrorCode::PluginUnavailable,
            "Local AI processing is not available. ONNX plugin (rinva_onnx.dll) not found.",
        ));
    }

    let (input_size, preprocessing) = builtin_model(&model_type)
        .map_or((CUSTOM_MODEL_INPUT_SIZE, Preprocessing::NONE), |model| {
            (model.input_size, model.preprocessing)
        });

    let model_path = tokio::task::spawn_blocking(move || -> CommandResult<PathBuf> {
        let model_path = get_model_path(&model_type, custom_model_path.as_deref())?;
        if !model_path.exists() {
            return Err(CommandError::new(
                ErrorCode::ModelNotFound,
                format!("Model not found: {}", model_path.display()),
            )
            .with("name", model_path.display().to_string()));
        }
        Ok(model_path)
    })
    .await
    .context("Task failed")??;

    let use_gpu = matches!(device, InferenceDevice::Auto | InferenceDevice::Gpu);

    tokio::task::spawn_blocking(move || {
        onnx_bridge::remove_background(
            image_data,
            &model_path,
            input_size,
            use_gpu,
            preprocessing,
            cancel,
        )
    })
    .await
    .context("Task failed")?
}

/// The decrypted provider key. It never crosses IPC; the frontend only knows whether one is set.
async fn provider_api_key(provider: BackgroundRemovalProvider) -> CommandResult<String> {
    let settings = crate::commands::settings::load_settings().await?;
    let stored = match provider {
        BackgroundRemovalProvider::RemoveBg => settings.background_removal.remove_bg_api_key,
        BackgroundRemovalProvider::CarvePhotos => settings.background_removal.carve_photos_api_key,
        BackgroundRemovalProvider::Local => None,
    };

    let missing = || {
        CommandError::new(
            ErrorCode::ApiKeyMissing,
            "API key is not configured for this provider",
        )
    };

    let cipher = stored
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(missing)?;
    let key = tokio::task::spawn_blocking(move || crate::commands::crypto::decrypt_secret(cipher))
        .await
        .context("Task failed")??;

    let key = key.trim().to_string();
    if key.is_empty() {
        return Err(missing());
    }
    Ok(key)
}

async fn remove_background_removebg(image_data: Vec<u8>, api_key: &str) -> CommandResult<Vec<u8>> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .context("Failed to build HTTP client")?;

    let form = reqwest::multipart::Form::new()
        .part(
            "image_file",
            reqwest::multipart::Part::bytes(image_data)
                .file_name("image.png")
                .mime_str("image/png")
                .context("Failed to create form part")?,
        )
        .text("size", "auto");

    let response = client
        .post("https://api.remove.bg/v1.0/removebg")
        .header("X-Api-Key", api_key)
        .multipart(form)
        .send()
        .await
        .context("Request failed")?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(api_rejected("remove.bg", status, &body));
    }

    response
        .bytes()
        .await
        .map(|b| b.to_vec())
        .context("Failed to read response")
}

async fn remove_background_carve(
    image_data: Vec<u8>,
    api_key: &str,
    content_type: &str,
    window: Option<&tauri::Window>,
    cancel_token: Arc<AtomicBool>,
) -> CommandResult<Vec<u8>> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .context("Failed to build HTTP client")?;

    let form = reqwest::multipart::Form::new().part(
        "image",
        reqwest::multipart::Part::bytes(image_data)
            .file_name("image.png")
            .mime_str(content_type)
            .context("Failed to create form part")?,
    );

    let response = client
        .post("https://api.carve.photos/api/v1/images/remove_bg")
        .header("X-API-Key", api_key)
        .multipart(form)
        .send()
        .await
        .context("Request failed")?;

    let status = response.status();
    if status != reqwest::StatusCode::ACCEPTED {
        let body = response.text().await.unwrap_or_default();
        return Err(api_rejected("carve.photos", status, &body));
    }

    #[derive(Deserialize)]
    struct SubmitResponse {
        image_id: String,
    }

    let submit_resp: SubmitResponse = response.json().await.context("Failed to parse response")?;

    let poll_url = format!(
        "https://api.carve.photos/api/v1/images/images/{}",
        submit_resp.image_id
    );

    let max_attempts = 20;
    let mut delay_secs: u64 = 3;
    let mut elapsed_secs: u64 = 0;
    for attempt in 0..max_attempts {
        if cancel_token.load(Ordering::Relaxed) {
            return Err(CommandError::new(ErrorCode::Cancelled, "Cancelled by user"));
        }

        tokio::time::sleep(tokio::time::Duration::from_secs(delay_secs)).await;
        elapsed_secs += delay_secs;

        if cancel_token.load(Ordering::Relaxed) {
            return Err(CommandError::new(ErrorCode::Cancelled, "Cancelled by user"));
        }

        if let Some(win) = window
            && let Err(e) = win.emit(
                "carve-polling-progress",
                serde_json::json!({
                    "attempt": attempt + 1,
                    "maxAttempts": max_attempts,
                    "elapsedSecs": elapsed_secs,
                }),
            )
        {
            tracing::warn!("Failed to emit carve polling progress: {}", e);
        }

        delay_secs = next_poll_delay(delay_secs);

        let poll_response = client
            .get(&poll_url)
            .header("X-API-Key", api_key)
            .send()
            .await
            .context("Poll request failed")?;

        let poll_status = poll_response.status();

        match poll_status.as_u16() {
            200 => {
                #[derive(Deserialize)]
                struct ResultResponse {
                    image_url: String,
                }

                let result: ResultResponse = poll_response
                    .json()
                    .await
                    .context("Failed to parse result")?;

                let parsed_url = carve_result_url(&result.image_url)?;

                let image_response = client
                    .get(parsed_url)
                    .send()
                    .await
                    .context("Failed to download result")?;

                return image_response
                    .bytes()
                    .await
                    .map(|b| b.to_vec())
                    .context("Failed to read image");
            }
            201 | 202 => {
                continue;
            }
            404 => {
                return Err(CommandError::new(
                    ErrorCode::ImageExpired,
                    "Image not found or expired",
                ));
            }
            500 => {
                return Err(CommandError::new(
                    ErrorCode::ServerError,
                    "Server error during processing",
                ));
            }
            _ => {
                let body = match poll_response.text().await {
                    Ok(text) => text,
                    Err(e) => {
                        tracing::warn!("Failed to read carve.photos error body: {}", e);
                        String::new()
                    }
                };
                return Err(api_rejected("carve.photos", poll_status, &body));
            }
        }
    }

    Err(CommandError::new(
        ErrorCode::ProcessingTimeout,
        "Processing timeout - image took too long to process",
    ))
}

#[tauri::command]
pub async fn is_local_processing_available() -> bool {
    onnx_bridge::is_available()
}

/// Provider and local model parameters, passed identically for the full result and the preview.
struct ProviderChoice {
    provider: BackgroundRemovalProvider,
    model_type: Option<LocalModelType>,
    custom_model_path: Option<String>,
    device: Option<InferenceDevice>,
}

impl ProviderChoice {
    /// Runs the chosen provider over the frame and returns the result as RGBA.
    async fn run(
        self,
        img: DynamicImage,
        window: &tauri::Window,
        cancel: Arc<AtomicBool>,
    ) -> CommandResult<image::RgbaImage> {
        match self.provider {
            BackgroundRemovalProvider::Local => {
                let model = self.model_type.unwrap_or(LocalModelType::Rmbg14);
                let dev = self.device.unwrap_or(InferenceDevice::Auto);
                remove_background_local(img, model, self.custom_model_path, dev, cancel).await
            }
            BackgroundRemovalProvider::RemoveBg => {
                let key = provider_api_key(self.provider).await?;
                let png = encode_png(img).await?;
                let result_bytes = remove_background_removebg(png, &key).await?;
                decode_rgba(result_bytes).await
            }
            BackgroundRemovalProvider::CarvePhotos => {
                let key = provider_api_key(self.provider).await?;
                let png = encode_png(img).await?;
                let result_bytes =
                    remove_background_carve(png, &key, "image/png", Some(window), cancel).await?;
                decode_rgba(result_bytes).await
            }
        }
    }
}

/// Encodes the result as PNG with the source's metadata, caches it and, if `output` is set,
/// writes it to disk. Returns an `asset:` marker, not a data URL.
async fn cache_result_png(
    rgba: image::RgbaImage,
    metadata: CarriedMetadata,
    output: Option<(String, ContentRevision, ExistingDestination)>,
) -> CommandResult<String> {
    tokio::task::spawn_blocking(move || -> CommandResult<String> {
        let mut png_bytes = Vec::new();
        metadata
            .encode(
                &DynamicImage::ImageRgba8(rgba),
                ImageFormat::Png,
                &mut png_bytes,
            )
            .context("Failed to encode result")?;

        if let Some((out_path, source_revision, existing)) = output {
            let dest = crate::utils::resolve_output_path(&out_path)?;
            let destination = ChosenDestination::claim(&dest.to_string_lossy(), existing)?;
            source_revision.ensure_current(destination.edit())?;
            crate::commands::file_ops::write_image_atomic(destination.edit(), |writer| {
                writer
                    .write_all(&png_bytes)
                    .map_err(|e| CommandError::from(e).context("Failed to save image"))
            })?;
            destination.commit();
        }

        crate::commands::image::save_bytes_to_cache(
            &png_bytes,
            xxhash_rust::xxh3::xxh3_64(&png_bytes),
            "png",
        )
    })
    .await
    .context("Task failed")?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn remove_background(
    window: tauri::Window,
    cancel_state: tauri::State<'_, BatchCancelState>,
    request_id: u64,
    path: String,
    provider: BackgroundRemovalProvider,
    model_type: Option<LocalModelType>,
    custom_model_path: Option<String>,
    device: Option<InferenceDevice>,
    output_path: Option<String>,
) -> CommandResult<ImageData> {
    crate::archive::ensure_ready(&path).await?;

    let cancel = cancel_state.begin(request_id);
    let choice = ProviderChoice {
        provider,
        model_type,
        custom_model_path,
        device,
    };

    remove_background_with(path, output_path, async |img| {
        choice.run(img, &window, cancel.token()).await
    })
    .await
}

/// [`remove_background`] without Tauri, with the provider injected for tests. An unclaimed
/// sidecar is rejected early to save a cloud request; the check before the write decides.
pub async fn remove_background_with(
    path: String,
    output_path: Option<String>,
    provider: impl AsyncFnOnce(DynamicImage) -> CommandResult<image::RgbaImage>,
) -> CommandResult<ImageData> {
    let writes_result = output_path.is_some();
    let early_destination = output_path.clone();
    let (source, revision, existing) = tokio::task::spawn_blocking(move || {
        let mut existing = ExistingDestination::Refuse;
        if let Some(destination) = early_destination {
            let destination = crate::utils::resolve_output_path(&destination)?;
            crate::commands::file_ops::refuse_unclaimed_sidecar(&destination)?;
            // The save dialog asked about this file; one created during the request is refused.
            if destination.exists() {
                existing = ExistingDestination::Replace;
            }
        }
        let revision = writes_result
            .then(|| ContentRevision::read(&path))
            .transpose()?;
        let source = crate::pixel_source::read(&path).context("Failed to open image")?;
        Ok::<_, CommandError>((source, revision, existing))
    })
    .await
    .context("Task failed")??;
    let PixelSource { image, metadata } = source;
    let (width, height) = image.dimensions();

    let result_rgba = provider(image).await?;

    let output = output_path
        .zip(revision)
        .map(|(out_path, revision)| (out_path, revision, existing));
    let asset_marker = cache_result_png(result_rgba, metadata, output).await?;

    Ok(ImageData {
        data: asset_marker,
        width,
        height,
        format: "png".to_string(),
        vector: false,
    })
}

/// Default and minimum preview side. The minimum keeps the cut-out boundary still visible.
const DEFAULT_PREVIEW_SIZE: u32 = 800;
const MIN_PREVIEW_SIZE: u32 = 64;

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn preview_remove_background(
    window: tauri::Window,
    cancel_state: tauri::State<'_, BatchCancelState>,
    request_id: u64,
    path: String,
    provider: BackgroundRemovalProvider,
    model_type: Option<LocalModelType>,
    custom_model_path: Option<String>,
    device: Option<InferenceDevice>,
    max_preview_size: Option<u32>,
) -> CommandResult<String> {
    crate::archive::ensure_ready(&path).await?;

    let cancel = cancel_state.begin(request_id);
    // A `Some(0)` from the frontend would produce a zero-sized frame and fail the resize.
    let max_size = max_preview_size
        .unwrap_or(DEFAULT_PREVIEW_SIZE)
        .clamp(MIN_PREVIEW_SIZE, crate::utils::MAX_IMAGE_DIMENSIONS);

    let token = cancel.token();
    let preview_img = tokio::task::spawn_blocking(move || -> CommandResult<DynamicImage> {
        let img = preview_frame(&path, max_size)?;
        if token.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(CommandError::new(
                ErrorCode::Cancelled,
                "Background preview cancelled",
            ));
        }
        let (width, height) = img.dimensions();
        Ok(match preview_size(width, height, max_size) {
            Some((new_w, new_h)) => {
                img.resize_exact(new_w, new_h, image::imageops::FilterType::Triangle)
            }
            None => img,
        })
    })
    .await
    .context("Task failed")??;

    let choice = ProviderChoice {
        provider,
        model_type,
        custom_model_path,
        device,
    };
    let result_rgba = choice.run(preview_img, &window, cancel.token()).await?;

    cache_result_png(result_rgba, CarriedMetadata::default(), None).await
}

/// On Windows, JPEG is downscaled by WIC while decoding (side >= `max_size`, then
/// [`preview_size`] fits exactly); other formats and WIC failures decode in full.
fn preview_frame(path: &str, max_size: u32) -> CommandResult<DynamicImage> {
    #[cfg(windows)]
    if matches!(crate::utils::ext_of(path).as_str(), "jpg" | "jpeg")
        && let Ok(img) = crate::windows_wic::decode_scaled_oriented(path, max_size)
    {
        return Ok(img);
    }
    crate::commands::image::decode_oriented(path).context("Failed to open image")
}

/// Fits the long side to `max_size`; `None` if the frame already fits. The short side is >= 1.
fn preview_size(width: u32, height: u32, max_size: u32) -> Option<(u32, u32)> {
    if width <= max_size && height <= max_size {
        return None;
    }
    let scale = max_size as f32 / width.max(height) as f32;
    let side = |value: u32| ((value as f32 * scale) as u32).max(1);
    Some((side(width), side(height)))
}

/// `known_size` is a catalog constant and is used only without `Content-Length`; a stale `.part`
/// may exceed it, hence the saturating subtraction.
fn resume_total_size(
    is_partial: bool,
    downloaded: u64,
    content_length: Option<u64>,
    known_size: u64,
) -> u64 {
    if is_partial {
        downloaded
            .saturating_add(content_length.unwrap_or_else(|| known_size.saturating_sub(downloaded)))
    } else {
        content_length.unwrap_or(known_size)
    }
}

/// Allowance over the declared size after which reception stops. Exact equality cannot be
/// required when resuming, but an endless stream must not be written to disk unbounded.
const DOWNLOAD_OVERRUN_PERCENT: u64 = 105;

/// Models being downloaded; a second request for one would write the same `.part` file.
#[derive(Default)]
pub struct ModelDownloadState(parking_lot::Mutex<std::collections::HashSet<String>>);

impl ModelDownloadState {
    fn claim(&self, model_id: &str) -> CommandResult<ModelDownloadGuard<'_>> {
        if !self.0.lock().insert(model_id.to_string()) {
            return Err(CommandError::new(
                ErrorCode::ModelInvalid,
                format!("Model {model_id} is already being downloaded"),
            ));
        }
        Ok(ModelDownloadGuard {
            state: self,
            model_id: model_id.to_string(),
        })
    }
}

/// Clears the "downloading" mark on every exit, including a panic.
pub struct ModelDownloadGuard<'a> {
    state: &'a ModelDownloadState,
    model_id: String,
}

impl Drop for ModelDownloadGuard<'_> {
    fn drop(&mut self) {
        self.state.0.lock().remove(&self.model_id);
    }
}

/// SHA-256 of the already downloaded part, from which a resumed download continues the hash.
async fn digest_of_partial(path: PathBuf) -> CommandResult<Sha256> {
    tokio::task::spawn_blocking(move || -> CommandResult<Sha256> {
        let mut file = std::fs::File::open(&path)?;
        let mut hasher = digest_io::IoWrapper(Sha256::new());
        std::io::copy(&mut file, &mut hasher)?;
        Ok(hasher.0)
    })
    .await
    .context("Task failed")?
}

fn download_cancelled() -> CommandError {
    CommandError::new(ErrorCode::Cancelled, "Model download cancelled")
}

/// Runs `work`, aborting it on download cancellation without waiting for the server. `work` never
/// writes to the `.part` file, so an abandoned wait leaves it intact for resuming.
async fn unless_cancelled<T>(
    guard: &crate::commands::cancel::CancelGuard<'_>,
    work: impl Future<Output = CommandResult<T>>,
) -> CommandResult<T> {
    tokio::select! {
        biased;
        () = guard.cancelled() => Err(download_cancelled()),
        result = work => result,
    }
}

#[tauri::command]
pub async fn download_model(
    model_id: String,
    window: tauri::Window,
    cancel: tauri::State<'_, BatchCancelState>,
    downloads: tauri::State<'_, ModelDownloadState>,
    request_id: u64,
) -> CommandResult<String> {
    let _claim = downloads.claim(&model_id)?;
    let guard = cancel.begin(request_id);

    let model =
        builtin_model_by_id(&model_id).ok_or_else(|| format!("Unknown model: {}", model_id))?;

    let models_dir = ensure_models_directory().await?;
    let filename = model_file_name(&model_id);
    let dest_path = models_dir.join(&filename);

    let required_space = (model.size_bytes as f64 * 1.1) as u64;
    let available_space = {
        let dir = models_dir.clone();
        tokio::task::spawn_blocking(move || fs2::available_space(&dir))
            .await
            .context("Task failed")?
    };
    if let Ok(available) = available_space
        && available < required_space
    {
        return Err(CommandError::new(
            ErrorCode::NotEnoughSpace,
            format!("Not enough disk space: need {required_space} bytes, have {available} bytes"),
        )
        .with("requiredBytes", required_space.to_string())
        .with("availableBytes", available.to_string()));
    }

    let expected_digest = model.sha256;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(1800))
        .build()
        .context("Failed to create HTTP client")?;

    let mut downloaded: u64 = 0;
    let temp_path = dest_path.with_extension("onnx.part");
    let etag_path = dest_path.with_extension("onnx.part.etag");

    let mut request = client.get(model.download_url);

    // Resume only with `If-Range`, so the rest of an old version is never joined to a new one.
    if tokio::fs::try_exists(&temp_path).await.unwrap_or(false) {
        let stored_etag = tokio::fs::read_to_string(&etag_path).await.ok();
        let partial_len = tokio::fs::metadata(&temp_path)
            .await
            .map(|m| m.len())
            .unwrap_or(0);

        match stored_etag {
            Some(etag) if partial_len > 0 && !etag.trim().is_empty() => {
                downloaded = partial_len;
                request = request
                    .header("Range", format!("bytes={}-", downloaded))
                    .header("If-Range", etag.trim().to_string());
            }
            _ => {
                if partial_len > 0 {
                    tracing::info!(
                        "resuming {model_id} is impossible without an ETag, the download restarts"
                    );
                }
            }
        }
    }

    let response = unless_cancelled(&guard, async {
        request.send().await.context("Download failed")
    })
    .await?;

    // A 416 on resume means `.part` is already complete (cancelled after the last chunk).
    let already_complete =
        downloaded > 0 && response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE;
    let is_partial = already_complete || response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    if !is_partial {
        downloaded = 0;
    }

    // The version tag is written before the data so an abort on the first chunk keeps it.
    if !is_partial {
        let etag = response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        if etag.is_empty() {
            let _ = tokio::fs::remove_file(&etag_path).await;
        } else if let Err(e) = tokio::fs::write(&etag_path, &etag).await {
            tracing::warn!(
                "model version marker not saved ({e}), the download will resume from scratch"
            );
        }
    }

    let content_length = if already_complete {
        Some(0)
    } else {
        response.content_length()
    };
    let total_size = resume_total_size(is_partial, downloaded, content_length, model.size_bytes);

    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    let mut hasher = if is_partial && downloaded > 0 {
        unless_cancelled(&guard, digest_of_partial(temp_path.clone())).await?
    } else {
        Sha256::new()
    };

    let mut file = if is_partial && downloaded > 0 {
        tokio::fs::OpenOptions::new()
            .append(true)
            .open(&temp_path)
            .await
            .context("Failed to open temp file")?
    } else {
        tokio::fs::File::create(&temp_path)
            .await
            .context("Failed to create file")?
    };

    // The body of a 416 response is an error description, not model bytes.
    let mut stream = if already_complete {
        futures_util::stream::empty().boxed()
    } else {
        response.bytes_stream().boxed()
    };
    let chunk_timeout = std::time::Duration::from_secs(60);

    let mut last_progress: u32 = u32::MAX;
    let mut last_emit = std::time::Instant::now();

    loop {
        let next = unless_cancelled(&guard, async {
            Ok(tokio::time::timeout(chunk_timeout, stream.next()).await)
        })
        .await?;
        match next {
            Ok(Some(Ok(chunk))) => {
                file.write_all(&chunk).await.context("Write error")?;
                hasher.update(&chunk);

                downloaded += chunk.len() as u64;
                if total_size > 0
                    && downloaded > total_size.saturating_mul(DOWNLOAD_OVERRUN_PERCENT) / 100
                {
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    let _ = tokio::fs::remove_file(&etag_path).await;
                    return Err(CommandError::new(
                        ErrorCode::DownloadIncomplete,
                        format!("Server sent more than {total_size} bytes for {model_id}"),
                    )
                    .with("downloadedBytes", downloaded.to_string())
                    .with("totalBytes", total_size.to_string()));
                }
                let progress = if total_size > 0 {
                    (downloaded as f64 / total_size as f64 * 100.0) as u32
                } else {
                    0
                };

                if progress != last_progress
                    || last_emit.elapsed() >= std::time::Duration::from_millis(200)
                {
                    last_progress = progress;
                    last_emit = std::time::Instant::now();
                    if let Err(e) = window.emit(
                        "model-download-progress",
                        serde_json::json!({
                            "modelId": model_id,
                            "progress": progress,
                            "downloaded": downloaded,
                            "total": total_size,
                        }),
                    ) {
                        tracing::warn!("Failed to emit download progress: {}", e);
                    }
                }
            }
            Ok(Some(Err(e))) => {
                return Err(CommandError::new(
                    ErrorCode::NetworkFailed,
                    format!("Download error: {e}. Partial file saved for resume."),
                ));
            }
            Ok(None) => break,
            Err(_) => {
                return Err(CommandError::new(
                    ErrorCode::NetworkTimeout,
                    "Download stalled (no data for 60s). Partial file saved for resume.",
                ));
            }
        }
    }

    file.flush().await.context("Flush error")?;
    // Without `sync_all`, a power loss can persist the name before the contents.
    file.sync_all().await.context("Sync error")?;
    drop(file);

    if content_length.is_some() && downloaded < total_size {
        return Err(CommandError::new(
            ErrorCode::DownloadIncomplete,
            format!("Download incomplete: {downloaded} of {total_size} bytes"),
        )
        .with("downloadedBytes", downloaded.to_string())
        .with("totalBytes", total_size.to_string()));
    }

    let digest = hasher
        .finalize()
        .iter()
        .fold(String::with_capacity(64), |mut digest, byte| {
            let _ = write!(digest, "{byte:02x}");
            digest
        });
    if digest != expected_digest {
        // Resuming would append to the same bytes and reproduce the same hash.
        let _ = tokio::fs::remove_file(&temp_path).await;
        let _ = tokio::fs::remove_file(&etag_path).await;
        return Err(CommandError::new(
            ErrorCode::ModelCorrupted,
            format!("Model {model_id} hashed to {digest}, expected {expected_digest}"),
        )
        .with("name", model_id));
    }

    if guard.is_cancelled() {
        return Err(download_cancelled());
    }
    tokio::fs::rename(&temp_path, &dest_path)
        .await
        .context("Failed to finalize download")?;
    let _ = tokio::fs::remove_file(&etag_path).await;

    Ok(dest_path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn list_available_models() -> CommandResult<Vec<ModelInfo>> {
    tokio::task::spawn_blocking(list_available_models_sync)
        .await
        .context("Task failed")?
}

fn list_available_models_sync() -> CommandResult<Vec<ModelInfo>> {
    let mut models = get_available_models();
    let Ok(models_dir) = get_models_directory() else {
        return Ok(models);
    };

    for model in &mut models {
        let path = models_dir.join(model_file_name(&model.id));
        model.downloaded = path.exists();
        if model.downloaded {
            model.local_path = Some(path.to_string_lossy().to_string());
        }
    }

    Ok(models)
}

#[tauri::command]
pub async fn list_downloaded_models(custom_dir: Option<String>) -> CommandResult<Vec<ModelInfo>> {
    tokio::task::spawn_blocking(move || list_downloaded_models_sync(custom_dir))
        .await
        .context("Task failed")?
}

fn list_downloaded_models_sync(custom_dir: Option<String>) -> CommandResult<Vec<ModelInfo>> {
    let models_dir = custom_dir
        .map(PathBuf::from)
        .unwrap_or_else(|| get_models_directory().unwrap_or_default());

    if !models_dir.exists() {
        return Ok(Vec::new());
    }

    let mut downloaded = Vec::new();

    for entry in std::fs::read_dir(&models_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();

        if path.extension().map(|e| e == "onnx").unwrap_or(false) {
            let filename = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");

            if let Some(mut model) = builtin_model_by_id(filename).map(ModelInfo::from) {
                model.downloaded = true;
                model.local_path = Some(path.to_string_lossy().to_string());
                downloaded.push(model);
            } else {
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);

                downloaded.push(ModelInfo {
                    id: filename.to_string(),
                    name: filename.to_string(),
                    size_bytes: size,
                    download_url: String::new(),
                    description: "Custom model".to_string(),
                    downloaded: true,
                    local_path: Some(path.to_string_lossy().to_string()),
                });
            }
        }
    }

    Ok(downloaded)
}

#[tauri::command]
pub async fn delete_model(model_path: String) -> CommandResult<()> {
    tokio::task::spawn_blocking(move || delete_model_sync(&model_path))
        .await
        .context("Task failed")?
}

fn delete_model_sync(model_path: &str) -> CommandResult<()> {
    let path = Path::new(model_path);

    if !path.exists() {
        return Err(CommandError::new(
            ErrorCode::ModelNotFound,
            "Model file not found",
        ));
    }

    match path.extension().and_then(|e| e.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("onnx") || ext.eq_ignore_ascii_case("part") => {}
        _ => {
            return Err(CommandError::new(
                ErrorCode::ModelInvalid,
                "Can only delete .onnx and .part model files",
            ));
        }
    }

    let models_dir = get_models_directory()?;
    let canonical_models = models_dir
        .canonicalize()
        .context("Failed to resolve models directory")?;
    let canonical_path = path
        .canonicalize()
        .context("Failed to resolve model path")?;

    if !canonical_path.starts_with(&canonical_models) {
        return Err(CommandError::new(
            ErrorCode::PathNotAllowed,
            "Model path must be inside the models directory",
        ));
    }

    std::fs::remove_file(path).context("Failed to delete model")
}

#[tauri::command]
pub async fn get_models_dir() -> CommandResult<String> {
    ensure_models_directory()
        .await
        .map(|p| p.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        BUILTIN_MODELS, MAX_POLL_DELAY_SECS, carve_result_url, get_available_models,
        get_model_path, get_models_directory, model_file_name, next_poll_delay, preview_size,
        resume_total_size, run_local_model_png,
    };
    use crate::error::ErrorCode;
    use crate::models::settings::{InferenceDevice, LocalModelType};

    #[test]
    fn only_https_urls_of_the_provider_are_followed() {
        assert!(carve_result_url("https://carve.photos/out/1.png").is_ok());
        assert!(carve_result_url("https://cdn.carve.photos/out/1.png").is_ok());

        for refused in [
            // Wrong scheme, including file: and local machine data.
            "http://carve.photos/out/1.png",
            "file:///C:/Windows/win.ini",
            // Foreign host with a similar suffix.
            "https://carve.photos.attacker.example/out/1.png",
            "https://notcarve.photos/out/1.png",
            // Internal network.
            "https://127.0.0.1/out/1.png",
            "https://localhost/out/1.png",
            "not an address",
        ] {
            let error = carve_result_url(refused)
                .err()
                .unwrap_or_else(|| panic!("{refused} must be rejected"));
            assert_eq!(error.code(), ErrorCode::UrlNotAllowed, "{refused}");
        }
    }

    #[test]
    fn poll_delay_grows_up_to_the_ceiling() {
        let mut delay = 3;
        let mut seen = vec![delay];
        for _ in 0..12 {
            let next = next_poll_delay(delay);
            assert!(next >= delay, "the delay must not shrink");
            assert!(next <= MAX_POLL_DELAY_SECS);
            delay = next;
            seen.push(delay);
        }

        assert!(seen[1] > seen[0], "the very first delay must grow");
        assert_eq!(delay, MAX_POLL_DELAY_SECS, "growth must reach the ceiling");
    }

    #[test]
    fn resume_uses_content_length_when_the_server_sends_it() {
        assert_eq!(resume_total_size(true, 1_000, Some(9_000), 10_000), 10_000);
        assert_eq!(resume_total_size(false, 1_000, Some(10_000), 42), 10_000);
    }

    #[test]
    fn resume_falls_back_to_the_catalogue_size_without_content_length() {
        assert_eq!(resume_total_size(true, 1_000, None, 10_000), 10_000);
        assert_eq!(resume_total_size(false, 1_000, None, 10_000), 10_000);
    }

    #[test]
    fn stale_part_larger_than_the_catalogue_size_does_not_overflow() {
        let total = resume_total_size(true, 20_000, None, 10_000);
        assert_eq!(total, 20_000);
        assert!(
            total >= 20_000,
            "the total cannot be smaller than what is already downloaded"
        );
    }

    #[test]
    fn absurd_content_length_saturates_instead_of_wrapping() {
        assert_eq!(resume_total_size(true, u64::MAX, Some(1), 10_000), u64::MAX);
    }

    #[test]
    fn preview_keeps_a_narrow_frame_at_least_one_pixel_thick() {
        assert_eq!(preview_size(400, 300, 512), None);
        assert_eq!(preview_size(2048, 1000, 512), Some((512, 250)));
        assert_eq!(preview_size(20_000, 3, 512), Some((512, 1)));
        assert_eq!(preview_size(1, 16_384, 512), Some((1, 512)));
    }

    #[test]
    fn every_catalogue_model_is_looked_up_where_the_download_puts_it() {
        let models_dir = get_models_directory().expect("models directory");
        for model in get_available_models() {
            let model_type: LocalModelType =
                serde_json::from_value(serde_json::Value::String(model.id.clone()))
                    .expect("model type");
            assert_eq!(
                get_model_path(&model_type, None).expect("model path"),
                models_dir.join(model_file_name(&model.id)),
                "{}",
                model.id
            );
        }
    }

    #[test]
    fn every_catalogue_digest_is_lowercase_sha256_hex() {
        for model in BUILTIN_MODELS {
            assert_eq!(model.sha256.len(), 64, "{}", model.id);
            assert!(
                model
                    .sha256
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
                "{}",
                model.id
            );
        }
    }

    #[tokio::test]
    async fn local_model_without_the_plugin_reports_it_unavailable() {
        let result = run_local_model_png(
            vec![1, 2, 3],
            LocalModelType::ISNet,
            None,
            InferenceDevice::Cpu,
            Default::default(),
        )
        .await;
        assert!(matches!(
            result.map_err(|error| error.code()),
            Err(ErrorCode::PluginUnavailable)
        ));
    }
}
