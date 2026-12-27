//! Optional DLL that runs ONNX Runtime inference for background removal.

use image::{ImageBuffer, ImageFormat, Rgba, RgbaImage};
use ndarray::{Array4, Axis};
use ort::{
    environment::Environment,
    ep,
    session::{RunOptions, Session, builder::GraphOptimizationLevel},
    value::Value,
};
use std::borrow::Cow;
use std::ffi::CStr;
use std::io::Cursor;
use std::ops::Deref;
use std::os::raw::c_char;
use std::path::{Path, PathBuf};
use std::ptr;
use std::slice;
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

mod abi;
pub use abi::{
    API_VERSION, CANCELLED, InferenceParams, MaskResult, OUTPUT_CLAMP, OUTPUT_MIN_MAX,
    OUTPUT_SIGMOID_MIN_MAX, OnnxResult, PixelParams, Preprocessing,
};

#[repr(C)]
pub struct ValidationResult {
    pub valid: bool,
    pub error_ptr: *mut u8,
    pub error_len: usize,
}

/// Hands a buffer to the host, which must return it only to this DLL's [`free_buffer`].
fn leak_buffer(bytes: Vec<u8>) -> (*mut u8, usize) {
    let len = bytes.len();
    (Box::into_raw(bytes.into_boxed_slice()).cast::<u8>(), len)
}

fn create_success_result(data: Vec<u8>) -> OnnxResult {
    let (data_ptr, data_len) = leak_buffer(data);
    OnnxResult {
        success: true,
        data_ptr,
        data_len,
        error_ptr: ptr::null_mut(),
        error_len: 0,
    }
}

fn create_error_result(error: String) -> OnnxResult {
    let (error_ptr, error_len) = leak_buffer(error.into_bytes());
    OnnxResult {
        success: false,
        data_ptr: ptr::null_mut(),
        data_len: 0,
        error_ptr,
        error_len,
    }
}

fn create_validation_error(error: String) -> ValidationResult {
    let (error_ptr, error_len) = leak_buffer(error.into_bytes());
    ValidationResult {
        valid: false,
        error_ptr,
        error_len,
    }
}

/// The ONNX Runtime environment lives until the DLL unloads: `ort` allows one per process.
/// Telemetry is disabled.
static ENVIRONMENT: OnceLock<Result<Environment, String>> = OnceLock::new();

fn environment() -> Result<&'static Environment, String> {
    ENVIRONMENT
        .get_or_init(|| {
            ort::init()
                .with_name("rinva")
                .with_telemetry(false)
                .build()
                .map_err(|e| format!("Failed to create ONNX Runtime environment: {}", e))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn create_onnx_session(model_path: &Path, use_directml: bool) -> Result<Session, String> {
    let mut builder = Session::builder(environment()?)
        .map_err(|e| format!("Failed to create session builder: {}", e))?;

    builder = builder
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| format!("Failed to set optimization level: {}", e))?;

    if use_directml {
        builder = builder
            .with_execution_providers([ep::DirectML::default().build(), ep::CPU::default().build()])
            .map_err(|e| format!("Failed to set execution providers: {}", e))?;
    } else {
        builder = builder
            .with_execution_providers([ep::CPU::default().build()])
            .map_err(|e| format!("Failed to set CPU provider: {}", e))?;
    }

    builder
        .commit_from_file(model_path)
        .map_err(|e| format!("Failed to load model: {}", e))
}

/// The change time moves even when a replacement keeps the length and the write time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileVersion {
    length: u64,
    modified: SystemTime,
    changed: i64,
}

impl FileVersion {
    fn of(path: &Path) -> std::io::Result<Self> {
        let file = std::fs::File::open(path)?;
        let metadata = file.metadata()?;
        Ok(Self {
            length: metadata.len(),
            modified: metadata.modified()?,
            changed: change_time(&file)?,
        })
    }
}

/// NTFS change time, zero where the file system has none.
#[cfg(windows)]
fn change_time(file: &std::fs::File) -> std::io::Result<i64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandleEx,
    };

    let mut info = FILE_BASIC_INFO::default();
    // SAFETY: the handle is open for the whole call, and `info` is a writable `FILE_BASIC_INFO`,
    // the structure `FileBasicInfo` asks for, passed with its own size.
    let read = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&raw mut info).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    if read == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(info.ChangeTime)
}

#[cfg(not(windows))]
fn change_time(_file: &std::fs::File) -> std::io::Result<i64> {
    Ok(0)
}

struct CachedSession {
    path: PathBuf,
    use_directml: bool,
    /// Read before the model, so a file replaced during the load is loaded again.
    version: FileVersion,
    session: Session,
}

/// Last session keyed by (path, provider, version). Creating one optimizes the graph for seconds.
/// The host serializes calls, so the mutex is uncontended.
static SESSION_CACHE: Mutex<Option<CachedSession>> = Mutex::new(None);

fn with_session<R>(
    model_path: &Path,
    use_directml: bool,
    f: impl FnOnce(&mut Session) -> Result<R, String>,
) -> Result<R, String> {
    let version =
        FileVersion::of(model_path).map_err(|e| format!("Failed to stat model: {}", e))?;

    let mut guard = SESSION_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let reuse = matches!(
        &*guard,
        Some(c) if c.path == model_path && c.use_directml == use_directml && c.version == version
    );
    if !reuse {
        // Drop the old session first to free DirectML device memory.
        *guard = None;
        let session = create_onnx_session(model_path, use_directml)?;
        *guard = Some(CachedSession {
            path: model_path.to_path_buf(),
            use_directml,
            version,
            session,
        });
    }
    f(&mut guard.as_mut().expect("session cached above").session)
}

type Frame<'a> = ImageBuffer<Rgba<u8>, Cow<'a, [u8]>>;

fn preprocess_image<Pixels: Deref<Target = [u8]>>(
    img: &ImageBuffer<Rgba<u8>, Pixels>,
    target_size: u32,
    preprocessing: &Preprocessing,
) -> Array4<f32> {
    let resized = image::imageops::resize(
        img,
        target_size,
        target_size,
        image::imageops::FilterType::Lanczos3,
    );

    let (width, height) = resized.dimensions();
    let (w, h) = (width as usize, height as usize);
    let [mean_r, mean_g, mean_b] = preprocessing.mean;
    let [std_r, std_g, std_b] = preprocessing.std;

    let mut array = Array4::<f32>::zeros((1, 3, h, w));
    {
        let data = array
            .as_slice_mut()
            .expect("freshly created array is contiguous");
        let (rp, rest) = data.split_at_mut(h * w);
        let (gp, bp) = rest.split_at_mut(h * w);
        for (i, px) in resized.as_raw().as_chunks::<4>().0.iter().enumerate() {
            rp[i] = (px[0] as f32 / 255.0 - mean_r) / std_r;
            gp[i] = (px[1] as f32 / 255.0 - mean_g) / std_g;
            bp[i] = (px[2] as f32 / 255.0 - mean_b) / std_b;
        }
    }

    array
}

/// Rejects parameters whose normalization yields infinities or NaN, and unknown output modes.
fn validate_preprocessing(preprocessing: &Preprocessing) -> Result<(), String> {
    let finite = preprocessing
        .mean
        .iter()
        .chain(&preprocessing.std)
        .all(|value| value.is_finite());
    if !finite || preprocessing.std.contains(&0.0) {
        return Err(format!("Invalid normalization: {preprocessing:?}"));
    }
    if ![OUTPUT_CLAMP, OUTPUT_MIN_MAX, OUTPUT_SIGMOID_MIN_MAX].contains(&preprocessing.output) {
        return Err(format!("Unknown output mode: {}", preprocessing.output));
    }
    Ok(())
}

/// Converts the network output to a 0..1 mask. Only the first plane is rescaled, as it is
/// the only one [`apply_mask`] reads; a flat plane is clamped as with [`OUTPUT_CLAMP`].
fn normalize_mask(mask: &mut Array4<f32>, output: u32) {
    let plane = mask.shape()[2] * mask.shape()[3];
    let Some(values) = mask.as_slice_mut().map(|data| &mut data[..plane]) else {
        return;
    };
    if output == OUTPUT_SIGMOID_MIN_MAX {
        for value in values.iter_mut() {
            *value = 1.0 / (1.0 + (-*value).exp());
        }
    }
    if output == OUTPUT_CLAMP {
        return;
    }
    let (min, max) = values
        .iter()
        .fold((f32::INFINITY, f32::NEG_INFINITY), |(min, max), &value| {
            (min.min(value), max.max(value))
        });
    let range = max - min;
    if range > f32::EPSILON {
        for value in values.iter_mut() {
            *value = (*value - min) / range;
        }
    }
}

/// Multiplies the original alpha by the mask, so already transparent pixels stay transparent.
/// Mask values are clamped to 0..1.
fn apply_mask(mut rgba: RgbaImage, mask: &Array4<f32>) -> RgbaImage {
    let (orig_w, orig_h) = rgba.dimensions();

    let mask_h = mask.shape()[2];
    let mask_w = mask.shape()[3];
    let mask_data = mask
        .as_slice()
        .expect("mask from from_shape_vec is contiguous");

    let mask_x_lut: Vec<usize> = (0..orig_w as usize)
        .map(|x| (((x as f32) / orig_w as f32 * mask_w as f32) as usize).min(mask_w - 1))
        .collect();

    for (y, row) in rgba.chunks_exact_mut(orig_w as usize * 4).enumerate() {
        let my = (((y as f32) / orig_h as f32 * mask_h as f32) as usize).min(mask_h - 1);
        let mask_row = &mask_data[my * mask_w..(my + 1) * mask_w];
        for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            px[3] = (mask_row[mask_x_lut[x]].clamp(0.0, 1.0) * f32::from(px[3])) as u8;
        }
    }

    rgba
}

/// How often the watchdog polls the host cancel flag and interrupts inference with
/// `RunOptions::terminate`.
const CANCEL_POLL: std::time::Duration = std::time::Duration::from_millis(50);

/// Host cancel flag pointer that can be sent to the watchdog thread.
#[derive(Clone, Copy)]
struct CancelFlag(*const u32);

// SAFETY: the only operation on the pointer is an atomic read of a cell that is valid for the
// whole call by contract, and the watchdog thread does not outlive the `thread::scope` inside
// that call.
unsafe impl Send for CancelFlag {}
// SAFETY: see above; the type is immutable and shared access is the same atomic read.
unsafe impl Sync for CancelFlag {}

impl CancelFlag {
    /// A null pointer means the host offers no cancellation.
    fn requested(self) -> bool {
        if self.0.is_null() {
            return false;
        }
        // SAFETY: the pointer is non-null, and by contract valid and aligned; the host writes
        // the cell atomically.
        unsafe { std::sync::atomic::AtomicU32::from_ptr(self.0.cast_mut()) }
            .load(std::sync::atomic::Ordering::Relaxed)
            != 0
    }
}

/// Runs `work` while a watchdog calls `terminate` once the host cancels. Without a host flag no
/// watchdog starts.
fn run_watched<T>(
    cancel_flag: CancelFlag,
    terminate: impl Fn() + Sync,
    work: impl FnOnce() -> T,
) -> T {
    if cancel_flag.0.is_null() {
        return work();
    }
    let terminate = &terminate;
    // Nothing is sent: dropping the sender wakes the watchdog however `work` exits.
    let (running, stopped) = std::sync::mpsc::channel::<()>();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            while !cancel_flag.requested() {
                if stopped.recv_timeout(CANCEL_POLL)
                    != Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                {
                    return;
                }
            }
            terminate();
        });
        // `thread::scope` joins the watchdog before it lets a panic of `work` continue.
        let _running = running;
        work()
    })
}

/// Runs the cached session over a prepared input and returns its first output as
/// `[batch, channel, height, width]`.
fn infer(
    model_path: &Path,
    use_directml: bool,
    cancel_flag: CancelFlag,
    input: Array4<f32>,
) -> Result<Array4<f32>, String> {
    with_session(model_path, use_directml, |session| {
        let input_tensor = Value::from_array(input)
            .map_err(|e| format!("Failed to create input tensor: {}", e))?;

        let run_options =
            RunOptions::new().map_err(|e| format!("Failed to create run options: {}", e))?;

        let outputs = run_watched(
            cancel_flag,
            || {
                let _ = run_options.terminate();
            },
            || session.run_with_options(ort::inputs![input_tensor], &run_options),
        );

        let outputs = outputs.map_err(|e| {
            if cancel_flag.requested() {
                CANCELLED.to_string()
            } else {
                format!("Inference failed: {}", e)
            }
        })?;

        let output = outputs
            .iter()
            .next()
            .map(|(_, v)| v)
            .ok_or("No output from model")?;

        let (shape, data) = output
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract output: {}", e))?;

        let shape_dims: Vec<usize> = (**shape).iter().map(|&d| d as usize).collect();

        if shape_dims.len() == 4 {
            ndarray::Array4::from_shape_vec(
                (shape_dims[0], shape_dims[1], shape_dims[2], shape_dims[3]),
                data.to_vec(),
            )
            .map_err(|e| format!("Failed to create mask array: {}", e))
        } else if shape_dims.len() == 3 {
            let arr = ndarray::Array3::from_shape_vec(
                (shape_dims[0], shape_dims[1], shape_dims[2]),
                data.to_vec(),
            )
            .map_err(|e| format!("Failed to create mask array: {}", e))?;
            Ok(arr.insert_axis(Axis(0)))
        } else {
            Err(format!("Unexpected output shape: {:?}", shape_dims))
        }
    })
}

fn remove_background_internal(
    image_data: &[u8],
    model_path: &Path,
    input_size: u32,
    use_directml: bool,
    cancel_flag: CancelFlag,
    preprocessing: &Preprocessing,
) -> Result<Vec<u8>, String> {
    validate_preprocessing(preprocessing)?;
    let img = image::load_from_memory_with_format(image_data, ImageFormat::Png)
        .map_err(|e| format!("Failed to decode image: {}", e))?
        .into_rgba8();

    let input = preprocess_image(&img, input_size, preprocessing);
    let mut mask = infer(model_path, use_directml, cancel_flag, input)?;
    normalize_mask(&mut mask, preprocessing.output);

    let result = apply_mask(img, &mask);

    let mut output_buffer = Cursor::new(Vec::new());
    result
        .write_to(&mut output_buffer, ImageFormat::Png)
        .map_err(|e| format!("Failed to encode result: {}", e))?;

    Ok(output_buffer.into_inner())
}

/// Largest frame side accepted from the host, the host's own decoding limit.
const MAX_FRAME_SIDE: u32 = 16384;

/// Rows start `stride` bytes apart, and the last one may end without padding.
fn frame_from_rows(
    pixels: &[u8],
    width: u32,
    height: u32,
    stride: usize,
) -> Result<Frame<'_>, String> {
    if width == 0 || height == 0 || width > MAX_FRAME_SIDE || height > MAX_FRAME_SIDE {
        return Err(format!("Invalid frame size: {width}x{height}"));
    }
    let row_len = width as usize * 4;
    let needed = stride
        .checked_mul(height as usize - 1)
        .and_then(|rows| rows.checked_add(row_len));
    if stride < row_len || needed.is_none_or(|needed| pixels.len() < needed) {
        return Err(format!(
            "Pixel buffer of {} bytes does not hold {width}x{height} at stride {stride}",
            pixels.len()
        ));
    }
    let packed_len = row_len * height as usize;
    let packed = if stride == row_len {
        Cow::Borrowed(&pixels[..packed_len])
    } else {
        let mut packed = Vec::with_capacity(packed_len);
        for row in pixels.chunks(stride).take(height as usize) {
            packed.extend_from_slice(&row[..row_len]);
        }
        Cow::Owned(packed)
    };
    Frame::from_raw(width, height, packed).ok_or_else(|| "Pixel buffer mismatch".to_string())
}

/// A 0..1 mask plane as bytes, in the network's resolution.
struct ByteMask {
    width: u32,
    height: u32,
    values: Vec<u8>,
}

/// Prepares the frame, runs `infer` and turns the first output plane into a byte mask.
fn compute_mask(
    frame: &Frame<'_>,
    input_size: u32,
    preprocessing: &Preprocessing,
    infer: impl FnOnce(Array4<f32>) -> Result<Array4<f32>, String>,
) -> Result<ByteMask, String> {
    validate_preprocessing(preprocessing)?;
    let mut mask = infer(preprocess_image(frame, input_size, preprocessing))?;
    normalize_mask(&mut mask, preprocessing.output);

    let (height, width) = (mask.shape()[2], mask.shape()[3]);
    let plane = mask
        .as_slice()
        .map(|data| &data[..width * height])
        .ok_or("Mask is not contiguous")?;
    let size =
        |side: usize| u32::try_from(side).map_err(|_| format!("Mask side {side} is too large"));
    Ok(ByteMask {
        width: size(width)?,
        height: size(height)?,
        values: plane
            .iter()
            .map(|value| (value.clamp(0.0, 1.0) * 255.0).round() as u8)
            .collect(),
    })
}

fn create_mask_result(mask: ByteMask) -> MaskResult {
    let (mask_ptr, mask_len) = leak_buffer(mask.values);
    MaskResult {
        success: true,
        mask_ptr,
        mask_len,
        width: mask.width,
        height: mask.height,
        error_ptr: ptr::null_mut(),
        error_len: 0,
    }
}

fn create_mask_error(error: String) -> MaskResult {
    let (error_ptr, error_len) = leak_buffer(error.into_bytes());
    MaskResult {
        success: false,
        mask_ptr: ptr::null_mut(),
        mask_len: 0,
        width: 0,
        height: 0,
        error_ptr,
        error_len,
    }
}

/// Computes the object mask of raw RGBA pixels. Neither side encodes or decodes the full frame,
/// and the host applies the mask itself. Free the result with [`onnx_free_mask`].
///
/// # Safety
/// - `params` is a valid pointer to a [`PixelParams`]
/// - `params.pixels_ptr` points to `params.pixels_len` readable bytes that outlive the call
/// - `params.model_path` is a valid NUL-terminated UTF-8 string
/// - `cancel_flag` is null or a valid pointer to a `u32` that outlives the call
/// - `preprocessing` is a valid pointer to a [`Preprocessing`] that outlives the call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_compute_mask(
    params: *const PixelParams,
    cancel_flag: *const u32,
    preprocessing: *const Preprocessing,
) -> MaskResult {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if params.is_null() || preprocessing.is_null() {
            return create_mask_error("Null params pointer".to_string());
        }
        // SAFETY: both pointers are non-null, and by contract valid, aligned and alive for the
        // call. `Preprocessing` holds only numbers and `validate_preprocessing` checks them.
        let (params, preprocessing) = unsafe { (&*params, &*preprocessing) };
        if params.pixels_ptr.is_null() || params.model_path.is_null() {
            return create_mask_error("Null pixel or model path pointer".to_string());
        }
        // SAFETY: the pointer is non-null and by contract addresses `pixels_len` bytes that stay
        // alive and unchanged for the call.
        let pixels = unsafe { slice::from_raw_parts(params.pixels_ptr, params.pixels_len) };
        // SAFETY: the pointer is non-null and by contract a NUL-terminated string alive for the
        // call.
        let Ok(model_path) = (unsafe { CStr::from_ptr(params.model_path) }).to_str() else {
            return create_mask_error("Invalid model path encoding".to_string());
        };
        let model_path = Path::new(model_path);
        if !model_path.exists() {
            return create_mask_error(format!("Model not found: {}", model_path.display()));
        }

        let mask =
            frame_from_rows(pixels, params.width, params.height, params.stride).and_then(|frame| {
                compute_mask(&frame, params.input_size, preprocessing, |input| {
                    infer(
                        model_path,
                        params.use_directml,
                        CancelFlag(cancel_flag),
                        input,
                    )
                })
            });
        match mask {
            Ok(mask) => create_mask_result(mask),
            Err(e) => create_mask_error(e),
        }
    }))
    .unwrap_or_else(|_| create_mask_error("Internal panic in ONNX plugin".to_string()))
}

/// # Safety
/// - `result` must have been returned by `onnx_compute_mask`
/// - This function must be called exactly once for each result
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_free_mask(result: MaskResult) {
    // SAFETY: `leak_buffer` allocated both buffers, and by contract the result is freed once.
    unsafe {
        free_buffer(result.mask_ptr, result.mask_len);
        free_buffer(result.error_ptr, result.error_len);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn onnx_get_version() -> u32 {
    API_VERSION
}

/// # Safety
/// - `params` must be a valid pointer to InferenceParams
/// - `params.image_ptr` must point to valid image data of length `params.image_len`
/// - `params.model_path` must be a valid null-terminated UTF-8 string
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_remove_background(params: *const InferenceParams) -> OnnxResult {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        onnx_remove_background_impl(params, CancelFlag(std::ptr::null()), &Preprocessing::NONE)
    }))
    .unwrap_or_else(|_| create_error_result("Internal panic in ONNX plugin".to_string()))
}

/// Same, with a host cancel flag. A separate export keeps [`InferenceParams`] and
/// [`API_VERSION`] unchanged; the host uses it when present.
///
/// # Safety
/// - the conditions of [`onnx_remove_background`] hold
/// - `cancel_flag` is null or a valid pointer to a `u32` that outlives the call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_remove_background_cancellable(
    params: *const InferenceParams,
    cancel_flag: *const u32,
) -> OnnxResult {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        onnx_remove_background_impl(params, CancelFlag(cancel_flag), &Preprocessing::NONE)
    }))
    .unwrap_or_else(|_| create_error_result("Internal panic in ONNX plugin".to_string()))
}

/// Same, with per-model input and output handling. Without this export every model is
/// prepared as [`Preprocessing::NONE`].
///
/// # Safety
/// - the conditions of [`onnx_remove_background_cancellable`] hold
/// - `preprocessing` is a valid pointer to a [`Preprocessing`] that outlives the call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_remove_background_preprocessed(
    params: *const InferenceParams,
    cancel_flag: *const u32,
    preprocessing: *const Preprocessing,
) -> OnnxResult {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        if preprocessing.is_null() {
            return create_error_result("Null preprocessing pointer".to_string());
        }
        // SAFETY: the pointer is non-null, and by contract valid, aligned and alive for the
        // call; the struct holds only numbers, so any bit pattern is valid, and
        // `validate_preprocessing` checks the values.
        let preprocessing = &*preprocessing;
        onnx_remove_background_impl(params, CancelFlag(cancel_flag), preprocessing)
    }))
    .unwrap_or_else(|_| create_error_result("Internal panic in ONNX plugin".to_string()))
}

unsafe fn onnx_remove_background_impl(
    params: *const InferenceParams,
    cancel_flag: CancelFlag,
    preprocessing: &Preprocessing,
) -> OnnxResult {
    unsafe {
        if params.is_null() {
            return create_error_result("Null params pointer".to_string());
        }

        let params = &*params;

        if params.image_ptr.is_null() || params.image_len == 0 {
            return create_error_result("Invalid image data".to_string());
        }

        let image_data = slice::from_raw_parts(params.image_ptr, params.image_len);

        if params.model_path.is_null() {
            return create_error_result("Null model path".to_string());
        }

        let model_path_cstr = match CStr::from_ptr(params.model_path).to_str() {
            Ok(s) => s,
            Err(_) => return create_error_result("Invalid model path encoding".to_string()),
        };
        let model_path = Path::new(model_path_cstr);

        if !model_path.exists() {
            return create_error_result(format!("Model not found: {}", model_path.display()));
        }

        match remove_background_internal(
            image_data,
            model_path,
            params.input_size,
            params.use_directml,
            cancel_flag,
            preprocessing,
        ) {
            Ok(result) => create_success_result(result),
            Err(e) => create_error_result(e),
        }
    }
}

/// # Safety
/// - `path` must be a valid null-terminated UTF-8 string
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_validate_model(path: *const c_char) -> ValidationResult {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        onnx_validate_model_impl(path)
    }))
    .unwrap_or_else(|_| create_validation_error("Internal panic in ONNX plugin".to_string()))
}

unsafe fn onnx_validate_model_impl(path: *const c_char) -> ValidationResult {
    unsafe {
        if path.is_null() {
            return create_validation_error("Null path pointer".to_string());
        }

        let path_str = match CStr::from_ptr(path).to_str() {
            Ok(s) => s,
            Err(_) => return create_validation_error("Invalid path encoding".to_string()),
        };

        let model_path = Path::new(path_str);

        if !model_path.exists() {
            return create_validation_error(format!("File not found: {}", model_path.display()));
        }

        let session = environment().and_then(|environment| {
            Session::builder(environment)
                .and_then(|mut builder| builder.commit_from_file(model_path))
                .map_err(|e| e.to_string())
        });
        match session {
            Ok(_) => ValidationResult {
                valid: true,
                error_ptr: ptr::null_mut(),
                error_len: 0,
            },
            Err(e) => create_validation_error(format!("Invalid ONNX model: {}", e)),
        }
    }
}

/// # Safety
/// - `result` must have been returned by `onnx_remove_background`
/// - This function must be called exactly once for each result
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_free_result(result: OnnxResult) {
    // SAFETY: `leak_buffer` allocated both result buffers, and by contract the result is
    // freed once.
    unsafe {
        free_buffer(result.data_ptr, result.data_len);
        free_buffer(result.error_ptr, result.error_len);
    }
}

/// # Safety
/// - `result` must have been returned by `onnx_validate_model`
/// - This function must be called exactly once for each result
#[unsafe(no_mangle)]
pub unsafe extern "C" fn onnx_free_validation_result(result: ValidationResult) {
    // SAFETY: `leak_buffer` allocated the error buffer, and by contract the result is freed
    // once.
    unsafe { free_buffer(result.error_ptr, result.error_len) };
}

/// Frees a buffer from [`leak_buffer`]. A null pointer or zero length means there is no
/// buffer: an empty `Box<[u8]>` owns no memory.
///
/// # Safety
/// A non-empty buffer must come from [`leak_buffer`] with the same length and must not
/// have been freed.
unsafe fn free_buffer(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    // SAFETY: by the function contract, `ptr` and `len` describe a `Box<[u8]>` from
    // `leak_buffer` that is not yet freed.
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_api_version() {
        assert_eq!(onnx_get_version(), API_VERSION);
    }

    /// The host never cancels, so a watchdog left running would hang the call forever.
    #[test]
    fn test_panic_in_inference_stops_the_watchdog() {
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let host_flag = std::sync::atomic::AtomicU32::new(0);
            let outcome = std::panic::catch_unwind(|| {
                run_watched(
                    CancelFlag(host_flag.as_ptr()),
                    || {},
                    || panic!("inference"),
                )
            });
            let _ = sender.send(outcome.is_err());
        });

        let panicked = receiver
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the call must return after a panic in inference");
        assert!(panicked);
    }

    #[test]
    fn test_finished_work_does_not_wait_for_the_watchdog() {
        let host_flag = std::sync::atomic::AtomicU32::new(0);
        let started = std::time::Instant::now();

        for _ in 0..20 {
            run_watched(CancelFlag(host_flag.as_ptr()), || {}, || {});
        }

        let elapsed = started.elapsed();
        assert!(elapsed < CANCEL_POLL * 10, "20 calls took {elapsed:?}");
    }

    #[test]
    fn test_watchdog_terminates_on_host_cancel() {
        let host_flag = std::sync::atomic::AtomicU32::new(0);
        let terminated = std::sync::atomic::AtomicBool::new(false);

        run_watched(
            CancelFlag(host_flag.as_ptr()),
            || terminated.store(true, std::sync::atomic::Ordering::Relaxed),
            || {
                host_flag.store(1, std::sync::atomic::Ordering::Relaxed);
                while !terminated.load(std::sync::atomic::Ordering::Relaxed) {
                    std::thread::sleep(CANCEL_POLL);
                }
            },
        );
    }

    #[cfg(windows)]
    #[test]
    fn test_a_model_replaced_with_its_time_kept_is_another_version() {
        let path = std::env::temp_dir().join(format!("rinva-model-{}.onnx", std::process::id()));
        std::fs::write(&path, b"first model").expect("write model");
        let version = FileVersion::of(&path).expect("version");
        assert_eq!(std::fs::read(&path).expect("read model").len(), 11);
        let reread = FileVersion::of(&path).expect("version");

        // Writes within one tick of the system clock get the same change time.
        std::thread::sleep(std::time::Duration::from_millis(100));
        std::fs::write(&path, b"other model").expect("replace model");
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|file| file.set_modified(version.modified))
            .expect("restore the write time");
        let replaced = FileVersion::of(&path);
        std::fs::remove_file(&path).expect("remove model");

        assert_eq!(reread, version, "reading keeps the session cached");
        let replaced = replaced.expect("version");
        assert_eq!(
            (replaced.length, replaced.modified),
            (version.length, version.modified)
        );
        assert_ne!(replaced, version);
    }

    /// Rows are original alpha 0/128/255, columns are mask 0/0.5/1.
    #[test]
    fn test_mask_scales_original_alpha() {
        let alphas = [0u8, 128, 255];
        let original =
            RgbaImage::from_fn(3, 3, |_, y| image::Rgba([10, 20, 30, alphas[y as usize]]));
        let mask =
            Array4::from_shape_vec((1, 1, 3, 3), [0.0, 0.5, 1.0].repeat(3)).expect("mask shape");

        let result = apply_mask(original, &mask);

        let pixels: Vec<[u8; 4]> = result.pixels().map(|pixel| pixel.0).collect();
        assert_eq!(
            pixels,
            vec![
                [10, 20, 30, 0],
                [10, 20, 30, 0],
                [10, 20, 30, 0],
                [10, 20, 30, 0],
                [10, 20, 30, 64],
                [10, 20, 30, 128],
                [10, 20, 30, 0],
                [10, 20, 30, 127],
                [10, 20, 30, 255],
            ]
        );
    }

    #[test]
    fn test_preprocessing_normalizes_each_channel() {
        let pixel = RgbaImage::from_pixel(1, 1, Rgba([255, 0, 51, 255]));
        let preprocessing = Preprocessing {
            mean: [0.5, 0.0, 0.2],
            std: [0.5, 1.0, 0.1],
            output: OUTPUT_CLAMP,
        };

        let input = preprocess_image(&pixel, 1, &preprocessing);

        let channels: Vec<f32> = input
            .iter()
            .map(|value| (value * 1000.0).round() / 1000.0)
            .collect();
        assert_eq!(channels, vec![1.0, 0.0, 0.0]);
    }

    #[test]
    fn test_min_max_stretches_the_first_plane_only() {
        let mut mask =
            Array4::from_shape_vec((1, 2, 1, 3), vec![2.0, 3.0, 4.0, -100.0, 0.0, 100.0])
                .expect("mask shape");

        normalize_mask(&mut mask, OUTPUT_MIN_MAX);

        assert_eq!(
            mask.iter().copied().collect::<Vec<_>>(),
            vec![0.0, 0.5, 1.0, -100.0, 0.0, 100.0]
        );
    }

    #[test]
    fn test_sigmoid_runs_before_the_stretch() {
        let mut mask =
            Array4::from_shape_vec((1, 1, 1, 3), vec![-1.0, 0.0, 1.0]).expect("mask shape");

        normalize_mask(&mut mask, OUTPUT_SIGMOID_MIN_MAX);

        let values: Vec<f32> = mask
            .iter()
            .map(|value| (value * 1000.0).round() / 1000.0)
            .collect();
        assert_eq!(values, vec![0.0, 0.5, 1.0]);
    }

    #[test]
    fn test_flat_output_is_left_for_the_clamp() {
        let mut mask = Array4::from_shape_vec((1, 1, 1, 2), vec![0.7, 0.7]).expect("mask shape");

        normalize_mask(&mut mask, OUTPUT_MIN_MAX);

        assert_eq!(mask.iter().copied().collect::<Vec<_>>(), vec![0.7, 0.7]);
    }

    #[test]
    fn test_unusable_preprocessing_is_refused() {
        assert!(validate_preprocessing(&Preprocessing::NONE).is_ok());
        for refused in [
            Preprocessing {
                std: [1.0, 0.0, 1.0],
                ..Preprocessing::NONE
            },
            Preprocessing {
                mean: [f32::NAN, 0.0, 0.0],
                ..Preprocessing::NONE
            },
            Preprocessing {
                output: 7,
                ..Preprocessing::NONE
            },
        ] {
            assert!(validate_preprocessing(&refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn test_mask_out_of_range_never_raises_alpha() {
        let original = RgbaImage::from_pixel(2, 1, image::Rgba([10, 20, 30, 128]));
        let mask = Array4::from_shape_vec((1, 1, 1, 2), vec![-0.5, 1.5]).expect("mask shape");

        let result = apply_mask(original, &mask);

        let alphas: Vec<u8> = result.pixels().map(|pixel| pixel.0[3]).collect();
        assert_eq!(alphas, vec![0, 128]);
    }

    /// Two 1×2 rows, each followed by four padding bytes.
    #[test]
    fn test_frame_skips_row_padding() {
        let pixels = [
            1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0, 9, 10, 11, 12, 13, 14, 15, 16,
        ];

        let frame = frame_from_rows(&pixels, 2, 2, 12).expect("frame");

        assert_eq!(
            frame.into_raw(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
        );
    }

    #[test]
    fn test_dense_rows_are_borrowed_and_prepared_like_padded_ones() {
        let (width, height) = (37usize, 23usize);
        let dense: Vec<u8> = (0..width * height * 4)
            .map(|i| (i * 31 % 251) as u8)
            .collect();
        let padded: Vec<u8> = dense
            .chunks(width * 4)
            .flat_map(|row| row.iter().copied().chain([7; 12]))
            .collect();

        let borrowed = frame_from_rows(&dense, 37, 23, width * 4).expect("dense frame");
        let copied = frame_from_rows(&padded, 37, 23, width * 4 + 12).expect("padded frame");

        assert_eq!(borrowed.as_ptr(), dense.as_ptr());
        assert_eq!(
            preprocess_image(&borrowed, 16, &Preprocessing::NONE),
            preprocess_image(&copied, 16, &Preprocessing::NONE)
        );
    }

    #[test]
    fn test_short_or_narrow_pixel_buffer_is_refused() {
        assert!(frame_from_rows(&[0; 15], 2, 2, 8).is_err());
        assert!(frame_from_rows(&[0; 16], 2, 2, 4).is_err());
        assert!(frame_from_rows(&[], 0, 1, 0).is_err());
    }

    #[test]
    fn test_mask_comes_in_network_resolution_as_bytes() {
        let pixels = [0; 7 * 5 * 4];
        let frame = frame_from_rows(&pixels, 7, 5, 7 * 4).expect("frame");
        let preprocessing = Preprocessing {
            output: OUTPUT_MIN_MAX,
            ..Preprocessing::NONE
        };

        let mask = compute_mask(&frame, 4, &preprocessing, |input| {
            assert_eq!(input.shape(), &[1, 3, 4, 4]);
            Array4::from_shape_vec((1, 1, 1, 3), vec![2.0, 3.0, 4.0]).map_err(|e| e.to_string())
        })
        .expect("mask");

        assert_eq!((mask.width, mask.height), (3, 1));
        assert_eq!(mask.values, vec![0, 128, 255]);
    }

    #[test]
    fn test_mask_error_reaches_the_host_intact() {
        // SAFETY: null pointers are part of the contract and are refused before any read.
        let result = unsafe { onnx_compute_mask(ptr::null(), ptr::null(), ptr::null()) };

        assert!(!result.success);
        // SAFETY: the pointer and length come from one error `Box<[u8]>` that lives until it is
        // freed below.
        let message =
            unsafe { std::slice::from_raw_parts(result.error_ptr, result.error_len) }.to_vec();
        assert_eq!(
            String::from_utf8(message).as_deref(),
            Ok("Null params pointer")
        );
        // SAFETY: the result comes from `onnx_compute_mask` and is freed once.
        unsafe { onnx_free_mask(result) };
    }

    #[test]
    fn test_validation_error_reaches_the_host_intact() {
        for (path, expected) in [
            (ptr::null(), "Null path pointer"),
            (
                c"missing-model.onnx".as_ptr(),
                "File not found: missing-model.onnx",
            ),
        ] {
            // SAFETY: the pointer is null or points to a static NUL-terminated UTF-8 C string.
            let result = unsafe { onnx_validate_model(path) };

            assert!(!result.valid);
            // SAFETY: the pointer and length come from one error `Box<[u8]>` that lives until
            // it is freed below.
            let message =
                unsafe { std::slice::from_raw_parts(result.error_ptr, result.error_len) }.to_vec();
            assert_eq!(String::from_utf8(message).as_deref(), Ok(expected));
            // SAFETY: the result comes from `onnx_validate_model` and is freed once.
            unsafe { onnx_free_validation_result(result) };
        }
    }
}
