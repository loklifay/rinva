//! Bridge to the ONNX plugin: loads its DLL dynamically and wraps the FFI functions safely.

pub mod types;

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use image::{DynamicImage, ImageFormat, RgbaImage};
use libloading::Library;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use types::*;

const MAX_RESULT_SIZE: usize = 256 * 1024 * 1024;
const MAX_ERROR_SIZE: usize = 64 * 1024;
const FFI_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// How often the wait for a result checks for cancellation and forwards it to the plugin.
const CANCEL_POLL: std::time::Duration = std::time::Duration::from_millis(100);

#[cfg(windows)]
const DLL_NAME: &str = "rinva_onnx.dll";

static ONNX_LIBRARY: OnceLock<Option<Library>> = OnceLock::new();

/// Set while a native call runs. A call that outlived its caller's timeout keeps it until the
/// plugin returns.
static FFI_BUSY: AtomicBool = AtomicBool::new(false);

/// The right to call the plugin. The worker thread owns it for the native call, so the next job
/// starts only after the plugin returns.
struct FfiSlot;

impl FfiSlot {
    /// Waits in the caller's thread, so a queued job holds no worker thread and starts only while
    /// its caller still waits for it.
    fn wait(
        cancel: &AtomicBool,
        started: std::time::Instant,
        timeout: std::time::Duration,
    ) -> CommandResult<Self> {
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(inference_cancelled());
            }
            if started.elapsed() >= timeout {
                return Err(inference_timed_out());
            }
            if FFI_BUSY
                .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
                .is_ok()
            {
                return Ok(Self);
            }
            std::thread::sleep(CANCEL_POLL);
        }
    }
}

impl Drop for FfiSlot {
    fn drop(&mut self) {
        FFI_BUSY.store(false, Ordering::Release);
    }
}

fn inference_cancelled() -> CommandError {
    CommandError::new(ErrorCode::Cancelled, "Background removal cancelled")
}

fn inference_timed_out() -> CommandError {
    CommandError::new(ErrorCode::ProcessingTimeout, "ONNX inference timed out")
}

/// The plugin is looked up only next to the executable: the current directory is the opened
/// image's folder when launched via a file association, and a planted DLL there would be loaded.
fn get_dll_path() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let dll_path = exe_dir.join(DLL_NAME);
    dll_path.exists().then_some(dll_path)
}

fn load_library() -> Option<&'static Library> {
    ONNX_LIBRARY
        .get_or_init(|| {
            let dll_path = get_dll_path()?;

            tracing::info!("Loading ONNX plugin from: {}", dll_path.display());

            // SAFETY: loads the DLL from a known path next to the executable; `get_dll_path`
            // checked that the path exists before the call.
            match unsafe { Library::new(&dll_path) } {
                Ok(lib) => {
                    // SAFETY: the library was just loaded and stays alive during the lookup; the
                    // symbol name is a NUL-terminated ASCII literal and `OnnxGetVersionFn`
                    // matches the export's signature in onnx-plugin. A wrong name yields `Err`.
                    let version_symbol =
                        unsafe { lib.get::<OnnxGetVersionFn>(b"onnx_get_version") };
                    if let Ok(get_version) = version_symbol {
                        // SAFETY: the symbol resolved, the function takes no arguments and returns
                        // `u32` by value. The plugin catches its own panics (`catch_unwind`) and
                        // the ABI is declared `C-unwind`.
                        let version = unsafe { get_version() };
                        if version != API_VERSION {
                            tracing::warn!(
                                "ONNX plugin version mismatch: expected {}, got {}",
                                API_VERSION,
                                version
                            );
                            return None;
                        }
                        tracing::info!("ONNX plugin loaded successfully (version {})", version);
                        Some(lib)
                    } else {
                        tracing::warn!("ONNX plugin missing onnx_get_version function");
                        None
                    }
                }
                Err(e) => {
                    tracing::debug!("Failed to load ONNX plugin: {}", e);
                    None
                }
            }
        })
        .as_ref()
}

pub fn is_available() -> bool {
    load_library().is_some()
}

/// Background-removal exports of the plugin. Older builds lack the optional ones and run without
/// the mask path, model preparation or cancellation.
#[derive(Clone, Copy)]
struct Exports {
    mask: Option<(OnnxComputeMaskFn, OnnxFreeMaskFn)>,
    preprocessed: Option<OnnxRemoveBackgroundPreprocessedFn>,
    cancellable: Option<OnnxRemoveBackgroundCancellableFn>,
    legacy: OnnxRemoveBackgroundFn,
    free_result: OnnxFreeResultFn,
}

impl Exports {
    fn resolve(lib: &'static Library) -> CommandResult<Self> {
        // SAFETY: the library lives until process exit (`OnceLock`), the symbol names are
        // NUL-terminated ASCII literals and the types match the onnx-plugin export signatures.
        // Dereferencing a `Symbol` copies the function pointer, which stays valid because the
        // library is never unloaded.
        unsafe {
            let compute_mask = lib
                .get::<OnnxComputeMaskFn>(b"onnx_compute_mask")
                .ok()
                .map(|symbol| *symbol);
            let free_mask = lib
                .get::<OnnxFreeMaskFn>(b"onnx_free_mask")
                .ok()
                .map(|symbol| *symbol);
            Ok(Self {
                mask: compute_mask.zip(free_mask),
                preprocessed: lib
                    .get::<OnnxRemoveBackgroundPreprocessedFn>(
                        b"onnx_remove_background_preprocessed",
                    )
                    .ok()
                    .map(|symbol| *symbol),
                cancellable: lib
                    .get::<OnnxRemoveBackgroundCancellableFn>(b"onnx_remove_background_cancellable")
                    .ok()
                    .map(|symbol| *symbol),
                legacy: *lib
                    .get::<OnnxRemoveBackgroundFn>(b"onnx_remove_background")
                    .context("Failed to get onnx_remove_background")?,
                free_result: *lib
                    .get::<OnnxFreeResultFn>(b"onnx_free_result")
                    .context("Failed to get onnx_free_result")?,
            })
        }
    }
}

/// What the model runs with: `input_size` is the network's input side (e.g. 320), `use_gpu`
/// enables DirectML.
#[derive(Clone)]
pub struct ModelRun<'a> {
    pub model_path: &'a Path,
    pub input_size: u32,
    pub use_gpu: bool,
    pub preprocessing: Preprocessing,
}

/// Removes the background of an RGBA frame: its alpha is multiplied by the model mask.
pub fn remove_background(
    image: RgbaImage,
    run: &ModelRun<'_>,
    cancel: Arc<AtomicBool>,
) -> CommandResult<RgbaImage> {
    let lib = load_library().ok_or_else(|| {
        CommandError::new(ErrorCode::PluginUnavailable, "ONNX plugin not available")
    })?;
    remove_background_with(Exports::resolve(lib)?, image, run, &cancel)
}

/// The mask path passes raw pixels and gets the mask back. A plugin without it gets the whole
/// frame as PNG and returns the cut-out as PNG.
fn remove_background_with(
    exports: Exports,
    image: RgbaImage,
    run: &ModelRun<'_>,
    cancel: &AtomicBool,
) -> CommandResult<RgbaImage> {
    let model_path = run
        .model_path
        .to_str()
        .ok_or("Invalid model path encoding")?;
    let model_path = CString::new(model_path).map_err(|_| "Model path contains null byte")?;
    let (input_size, use_directml, preprocessing) =
        (run.input_size, run.use_gpu, run.preprocessing);

    let Some((compute_mask, free_mask)) = exports.mask else {
        let png = encode_png(&image)?;
        let result = call_plugin(
            cancel,
            FFI_TIMEOUT,
            move |stop_flag| {
                let params = InferenceParams {
                    image_ptr: png.as_ptr(),
                    image_len: png.len(),
                    model_path: model_path.as_ptr(),
                    input_size,
                    use_directml,
                };
                // SAFETY: the pointers in `params` reference buffers owned by this closure and
                // alive for the whole call, `preprocessing` is a copy owned by it too and
                // `stop_flag` outlives the call (see `call_plugin`). The plugin only reads them
                // and catches panics on its side.
                unsafe {
                    match (exports.preprocessed, exports.cancellable) {
                        (Some(call), _) => call(&params, stop_flag, &preprocessing),
                        (None, Some(call)) => call(&params, stop_flag),
                        (None, None) => (exports.legacy)(&params),
                    }
                }
            },
            move |late| free_png_result(exports.free_result, late),
        )?;
        let png = take_png_result(result, exports.free_result)?;
        return crate::utils::decode_bytes(&png)
            .map(DynamicImage::into_rgba8)
            .map_err(|e| CommandError::from(format!("Failed to decode plugin result: {e}")));
    };

    let image = Arc::new(image);
    let pixels = Arc::clone(&image);
    let result = call_plugin(
        cancel,
        FFI_TIMEOUT,
        move |stop_flag| {
            let params = PixelParams {
                pixels_ptr: pixels.as_ptr(),
                pixels_len: pixels.len(),
                width: pixels.width(),
                height: pixels.height(),
                stride: pixels.width() as usize * 4,
                model_path: model_path.as_ptr(),
                input_size,
                use_directml,
            };
            // SAFETY: the pixel buffer and the model path are owned by this closure and alive
            // for the whole call, `preprocessing` is a copy owned by it and `stop_flag` outlives
            // the call (see `call_plugin`). The plugin only reads them and catches its panics.
            let result = unsafe { compute_mask(&params, stop_flag, &preprocessing) };
            // The caller unwraps the shared frame once the result arrives.
            drop(pixels);
            result
        },
        move |late| free_mask_result(free_mask, late),
    )?;
    let mask = take_mask_result(result, free_mask)?;
    let image = Arc::try_unwrap(image).unwrap_or_else(|shared| (*shared).clone());
    Ok(apply_mask(image, &mask))
}

fn encode_png(image: &RgbaImage) -> CommandResult<Vec<u8>> {
    let mut png = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut png, ImageFormat::Png)
        .context("Failed to encode image for the plugin")?;
    Ok(png.into_inner())
}

/// Runs `call` with the plugin's stop flag on a worker thread that holds [`FfiSlot`]. The flag
/// is raised on cancellation and on timeout. A result after the timeout goes to `release`.
fn call_plugin<R: Send + 'static>(
    cancel: &AtomicBool,
    timeout: std::time::Duration,
    call: impl FnOnce(*const u32) -> R + Send + 'static,
    release: impl FnOnce(R) + Send + 'static,
) -> CommandResult<R> {
    let started = std::time::Instant::now();
    let slot = FfiSlot::wait(cancel, started, timeout)?;

    // The plugin reads the flag from its watchdog thread throughout inference.
    let stop_flag = Arc::new(AtomicU32::new(0));
    let plugin_flag = Arc::clone(&stop_flag);

    // Without a buffer a result is either taken or handed back, so none is dropped with `rx`.
    let (tx, rx) = std::sync::mpsc::sync_channel(0);
    std::thread::spawn(move || {
        let _slot = slot;
        let result = call(plugin_flag.as_ptr());
        if let Err(std::sync::mpsc::SendError(result)) = tx.send(result) {
            release(result);
        }
    });

    loop {
        match rx.recv_timeout(CANCEL_POLL) {
            Ok(result) => return Ok(result),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(CommandError::new(
                    ErrorCode::Internal,
                    "ONNX worker thread died without a result",
                ));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let expired = started.elapsed() >= timeout;
                if expired || cancel.load(Ordering::Relaxed) {
                    stop_flag.store(1, Ordering::Relaxed);
                }
                if expired {
                    tracing::error!(
                        "ONNX inference timed out after {timeout:?}, the plugin was told to stop and stays busy until its call returns"
                    );
                    return Err(inference_timed_out());
                }
            }
        }
    }
}

fn free_png_result(free: OnnxFreeResultFn, result: OnnxResult) {
    // SAFETY: the plugin allocated the buffers inside `result`, and every result is freed once:
    // either here or after it is read.
    unsafe { free(result) }
}

fn free_mask_result(free: OnnxFreeMaskFn, result: MaskResult) {
    // SAFETY: the plugin allocated the buffers inside `result`, and every result is freed once:
    // either here or after it is read.
    unsafe { free(result) }
}

/// Copies a plugin-owned buffer after checking its bounds.
fn copy_plugin_bytes(ptr: *const u8, len: usize, limit: usize) -> CommandResult<Vec<u8>> {
    if ptr.is_null() || len == 0 {
        return Ok(Vec::new());
    }
    if len > limit || (ptr as usize).checked_add(len).is_none() {
        return Err(CommandError::new(
            ErrorCode::Internal,
            format!("DLL returned an invalid buffer of {len} bytes"),
        ));
    }
    // SAFETY: the pointer is non-null, the length is within `limit` and `ptr + len` does not
    // wrap. The plugin contract promises a readable buffer of that length until the result is
    // freed, and the copy is taken before that.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec())
}

/// No error code crosses the FFI boundary, so the plugin reports cancellation as an agreed string.
fn plugin_error(ptr: *const u8, len: usize) -> CommandError {
    let text = match copy_plugin_bytes(ptr, len.min(MAX_ERROR_SIZE), MAX_ERROR_SIZE) {
        Ok(bytes) if bytes.is_empty() => "Unknown error".to_string(),
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) => return error,
    };
    if text == CANCELLED {
        return inference_cancelled();
    }
    CommandError::new(ErrorCode::Internal, text)
}

fn take_png_result(result: OnnxResult, free: OnnxFreeResultFn) -> CommandResult<Vec<u8>> {
    let outcome = if result.success {
        copy_plugin_bytes(result.data_ptr, result.data_len, MAX_RESULT_SIZE)
    } else {
        Err(plugin_error(result.error_ptr, result.error_len))
    };
    free_png_result(free, result);
    outcome
}

/// Object mask in the network's resolution, one byte per pixel, rows packed.
struct Mask {
    width: usize,
    height: usize,
    values: Vec<u8>,
}

fn take_mask_result(result: MaskResult, free: OnnxFreeMaskFn) -> CommandResult<Mask> {
    let outcome = if result.success {
        let (width, height) = (result.width as usize, result.height as usize);
        if width == 0 || height == 0 || width.checked_mul(height) != Some(result.mask_len) {
            Err(CommandError::new(
                ErrorCode::Internal,
                format!(
                    "DLL returned a mask of {} bytes for {width}x{height}",
                    result.mask_len
                ),
            ))
        } else {
            copy_plugin_bytes(result.mask_ptr, result.mask_len, MAX_RESULT_SIZE).map(|values| {
                Mask {
                    width,
                    height,
                    values,
                }
            })
        }
    } else {
        Err(plugin_error(result.error_ptr, result.error_len))
    };
    free_mask_result(free, result);
    outcome
}

/// Multiplies the frame's alpha by the mask stretched over the frame (nearest neighbour), so
/// already transparent pixels stay transparent.
fn apply_mask(mut image: RgbaImage, mask: &Mask) -> RgbaImage {
    let width = image.width() as usize;
    let height = image.height() as usize;
    let columns: Vec<usize> = (0..width)
        .map(|x| (x * mask.width / width).min(mask.width - 1))
        .collect();
    for (y, row) in image.rows_mut().enumerate() {
        let mask_y = (y * mask.height / height).min(mask.height - 1);
        let mask_row = &mask.values[mask_y * mask.width..][..mask.width];
        for (pixel, &column) in row.zip(&columns) {
            pixel[3] = (u16::from(mask_row[column]) * u16::from(pixel[3]) / 255) as u8;
        }
    }
    image
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_available_returns_false_without_dll() {
        assert!(!is_available());
    }

    #[test]
    fn get_dll_path_returns_none_in_test_env() {
        assert!(get_dll_path().is_none());
    }

    #[test]
    fn remove_background_fails_without_dll() {
        let run = ModelRun {
            model_path: Path::new("model.onnx"),
            input_size: 320,
            use_gpu: false,
            preprocessing: Preprocessing::NONE,
        };
        let result = remove_background(RgbaImage::new(1, 1), &run, Default::default());
        assert_eq!(
            result.err().map(|error| error.code()),
            Some(ErrorCode::PluginUnavailable)
        );
    }

    /// The slot is process-wide: a claim here waits for other tests instead of failing.
    #[test]
    fn a_queued_job_gives_up_without_reaching_the_plugin() {
        let idle = AtomicBool::new(false);
        let long = std::time::Duration::from_secs(60);
        let running = FfiSlot::wait(&idle, std::time::Instant::now(), long).expect("free slot");

        let cancelled = AtomicBool::new(true);
        let error = FfiSlot::wait(&cancelled, std::time::Instant::now(), long)
            .err()
            .expect("a cancelled job must not wait for the slot");
        assert_eq!(error.code(), ErrorCode::Cancelled);

        let error = FfiSlot::wait(&idle, std::time::Instant::now() - long, long)
            .err()
            .expect("an expired job must not wait for the slot");
        assert_eq!(error.code(), ErrorCode::ProcessingTimeout);

        drop(running);
        assert!(FfiSlot::wait(&idle, std::time::Instant::now(), long).is_ok());
    }

    #[test]
    fn a_cancelled_or_expired_job_does_not_take_a_free_slot() {
        let long = std::time::Duration::from_secs(60);
        for (cancelled, waited, expected) in [
            (true, std::time::Duration::ZERO, ErrorCode::Cancelled),
            (false, long, ErrorCode::ProcessingTimeout),
        ] {
            let error = FfiSlot::wait(
                &AtomicBool::new(cancelled),
                std::time::Instant::now() - waited,
                long,
            )
            .err()
            .expect("the job must not start");
            assert_eq!(error.code(), expected);
        }
    }

    /// The call ends at the moment the caller gives up, so either side may win.
    #[test]
    fn a_result_at_the_timeout_is_either_returned_or_released() {
        use std::sync::atomic::AtomicUsize;

        // Another test may hold the slot past the timeout, then the plugin is not called.
        let calls = Arc::new(AtomicUsize::new(0));
        let released = Arc::new(AtomicUsize::new(0));
        let mut returned = 0;
        for round in 0..20 {
            let (called, freed) = (Arc::clone(&calls), Arc::clone(&released));
            let result = call_plugin(
                &AtomicBool::new(false),
                CANCEL_POLL,
                move |_| {
                    called.fetch_add(1, Ordering::Relaxed);
                    std::thread::sleep(CANCEL_POLL + std::time::Duration::from_micros(round));
                },
                move |()| {
                    freed.fetch_add(1, Ordering::Relaxed);
                },
            );
            returned += usize::from(result.is_ok());
            // The slot is free only after the worker has finished with its result.
            let idle = AtomicBool::new(false);
            let long = std::time::Duration::from_secs(60);
            drop(FfiSlot::wait(&idle, std::time::Instant::now(), long).expect("free slot"));
            assert_eq!(
                returned + released.load(Ordering::Relaxed),
                calls.load(Ordering::Relaxed)
            );
        }
        assert!(calls.load(Ordering::Relaxed) > 0);
    }

    #[test]
    fn a_timeout_tells_the_plugin_to_stop() {
        let stopped = loop {
            let (report, reported) = std::sync::mpsc::channel();
            let result = call_plugin(
                &AtomicBool::new(false),
                CANCEL_POLL,
                move |stop_flag| {
                    // SAFETY: `call_plugin` keeps the flag alive for the whole call and accesses it
                    // only atomically.
                    let stop_flag = unsafe { AtomicU32::from_ptr(stop_flag.cast_mut()) };
                    let started = std::time::Instant::now();
                    while stop_flag.load(Ordering::Relaxed) == 0
                        && started.elapsed() < CANCEL_POLL * 50
                    {
                        std::thread::sleep(CANCEL_POLL / 10);
                    }
                    let _ = report.send(stop_flag.load(Ordering::Relaxed) == 1);
                },
                |()| {},
            );
            assert_eq!(
                result.err().map(|error| error.code()),
                Some(ErrorCode::ProcessingTimeout)
            );
            // Another test may hold the slot past the timeout, then the plugin is not called.
            if let Ok(stopped) = reported.recv() {
                break stopped;
            }
        };
        assert!(stopped, "the plugin must see the stop flag");
    }

    /// Hands a buffer out the way the plugin does.
    fn leak(bytes: Vec<u8>) -> (*mut u8, usize) {
        let len = bytes.len();
        (Box::into_raw(bytes.into_boxed_slice()).cast::<u8>(), len)
    }

    /// # Safety
    /// `ptr` and `len` come from [`leak`] and are released once.
    unsafe fn release(ptr: *mut u8, len: usize) {
        if !ptr.is_null() {
            // SAFETY: by the function contract the pair describes a leaked `Box<[u8]>`.
            drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
        }
    }

    /// A plugin without the mask export: returns a 2×1 cut-out, left half transparent.
    unsafe extern "C-unwind" fn png_plugin(
        _params: *const InferenceParams,
        _stop_flag: *const u32,
        _preprocessing: *const Preprocessing,
    ) -> OnnxResult {
        let cut_out = RgbaImage::from_vec(2, 1, vec![9, 9, 9, 0, 9, 9, 9, 255]).expect("frame");
        let (data_ptr, data_len) = leak(encode_png(&cut_out).expect("encode"));
        OnnxResult {
            success: true,
            data_ptr,
            data_len,
            error_ptr: std::ptr::null_mut(),
            error_len: 0,
        }
    }

    unsafe extern "C-unwind" fn legacy_plugin(_params: *const InferenceParams) -> OnnxResult {
        unreachable_plugin_call()
    }

    fn unreachable_plugin_call() -> OnnxResult {
        let (error_ptr, error_len) = leak(b"the host chose the wrong export".to_vec());
        OnnxResult {
            success: false,
            data_ptr: std::ptr::null_mut(),
            data_len: 0,
            error_ptr,
            error_len,
        }
    }

    unsafe extern "C-unwind" fn free_png(result: OnnxResult) {
        // SAFETY: the fake plugin leaked both buffers and the host frees each result once.
        unsafe {
            release(result.data_ptr, result.data_len);
            release(result.error_ptr, result.error_len);
        }
    }

    /// Reads the frame it is given and returns a 2×1 mask: background left, object right.
    unsafe extern "C-unwind" fn mask_plugin(
        params: *const PixelParams,
        _stop_flag: *const u32,
        _preprocessing: *const Preprocessing,
    ) -> MaskResult {
        // SAFETY: the host passes a valid `PixelParams` for the call.
        let params = unsafe { &*params };
        assert_eq!(params.stride, params.width as usize * 4);
        assert_eq!(
            params.pixels_len,
            params.stride * params.height as usize,
            "the whole frame is passed"
        );
        let (mask_ptr, mask_len) = leak(vec![0, 255]);
        MaskResult {
            success: true,
            mask_ptr,
            mask_len,
            width: 2,
            height: 1,
            error_ptr: std::ptr::null_mut(),
            error_len: 0,
        }
    }

    unsafe extern "C-unwind" fn free_mask(result: MaskResult) {
        // SAFETY: the fake plugin leaked both buffers and the host frees each result once.
        unsafe {
            release(result.mask_ptr, result.mask_len);
            release(result.error_ptr, result.error_len);
        }
    }

    fn exports(mask: bool) -> Exports {
        Exports {
            mask: mask.then_some((
                mask_plugin as OnnxComputeMaskFn,
                free_mask as OnnxFreeMaskFn,
            )),
            preprocessed: Some(png_plugin),
            cancellable: None,
            legacy: legacy_plugin,
            free_result: free_png,
        }
    }

    fn run() -> ModelRun<'static> {
        ModelRun {
            model_path: Path::new("model.onnx"),
            input_size: 320,
            use_gpu: false,
            preprocessing: Preprocessing::NONE,
        }
    }

    fn alphas(image: &RgbaImage) -> Vec<u8> {
        image.pixels().map(|pixel| pixel.0[3]).collect()
    }

    #[test]
    fn a_plugin_without_the_mask_export_gets_the_frame_as_png() {
        let frame = RgbaImage::from_pixel(2, 1, image::Rgba([9, 9, 9, 255]));

        let result = remove_background_with(exports(false), frame, &run(), &AtomicBool::new(false))
            .expect("png path");

        assert_eq!(alphas(&result), vec![0, 255]);
    }

    #[test]
    fn the_mask_from_the_plugin_is_stretched_over_the_frame() {
        let frame = RgbaImage::from_pixel(4, 2, image::Rgba([9, 9, 9, 200]));

        let result = remove_background_with(exports(true), frame, &run(), &AtomicBool::new(false))
            .expect("mask path");

        assert_eq!(alphas(&result), vec![0, 0, 200, 200, 0, 0, 200, 200]);
    }

    #[test]
    fn a_half_mask_scales_the_frame_alpha() {
        let frame = RgbaImage::from_vec(2, 1, vec![1, 2, 3, 255, 1, 2, 3, 0]).expect("frame");
        let mask = Mask {
            width: 1,
            height: 1,
            values: vec![128],
        };

        let result = apply_mask(frame, &mask);

        assert_eq!(result.into_raw(), vec![1, 2, 3, 128, 1, 2, 3, 0]);
    }

    #[test]
    fn a_mask_that_does_not_match_its_size_is_refused() {
        let (mask_ptr, mask_len) = leak(vec![0; 3]);
        let result = MaskResult {
            success: true,
            mask_ptr,
            mask_len,
            width: 2,
            height: 2,
            error_ptr: std::ptr::null_mut(),
            error_len: 0,
        };

        let error = take_mask_result(result, free_mask)
            .err()
            .expect("a short mask must be refused");

        assert_eq!(error.code(), ErrorCode::Internal);
    }
}
