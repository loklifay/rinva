//! Declarations that cross the FFI boundary between the plugin and the app.
//!
//! The app includes this file through `#[path]`, so it depends on `std` only.
//!
//! Any struct layout change requires a new [`API_VERSION`].

use std::os::raw::c_char;

pub const API_VERSION: u32 = 1;

/// Error text the host matches to recognize a cancelled inference; [`OnnxResult`] carries no code.
pub const CANCELLED: &str = "Cancelled by host";

/// Buffers are allocated by the plugin and must be released through its `onnx_free_result`.
#[repr(C)]
pub struct OnnxResult {
    pub success: bool,
    pub data_ptr: *mut u8,
    pub data_len: usize,
    pub error_ptr: *mut u8,
    pub error_len: usize,
}

/// Per-model input and output handling: a channel value divided by 255 becomes
/// `(value - mean) / std`, and the output is read by one of the `OUTPUT_*` modes.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Preprocessing {
    pub mean: [f32; 3],
    pub std: [f32; 3],
    pub output: u32,
}

/// The output is clamped to 0..1.
pub const OUTPUT_CLAMP: u32 = 0;
/// The output is rescaled so its minimum becomes 0 and its maximum 1.
pub const OUTPUT_MIN_MAX: u32 = 1;
/// A sigmoid is applied, then the rescaling of [`OUTPUT_MIN_MAX`].
pub const OUTPUT_SIGMOID_MIN_MAX: u32 = 2;

impl Preprocessing {
    /// No input normalization, output clamped to 0..1; the default for unknown models.
    pub const NONE: Self = Self {
        mean: [0.0; 3],
        std: [1.0; 3],
        output: OUTPUT_CLAMP,
    };
}

#[repr(C)]
pub struct InferenceParams {
    pub image_ptr: *const u8,
    pub image_len: usize,
    pub model_path: *const c_char,
    pub input_size: u32,
    pub use_directml: bool,
}
