//! FFI types for talking to the ONNX plugin.

#[path = "../../onnx-plugin/src/abi.rs"]
mod abi;
pub use abi::{
    API_VERSION, CANCELLED, InferenceParams, MaskResult, OUTPUT_MIN_MAX, OUTPUT_SIGMOID_MIN_MAX,
    OnnxResult, PixelParams, Preprocessing,
};

// SAFETY: `OnnxResult` is only handed from the FFI thread back to the caller. The raw pointers
// reference DLL-allocated heap memory that is never accessed concurrently.
unsafe impl Send for OnnxResult {}

// SAFETY: same as `OnnxResult`: one owner at a time, moved from the FFI thread to the caller.
unsafe impl Send for MaskResult {}

/// Mask in the network's resolution for raw RGBA pixels. Optional within one ABI version: without
/// it the host sends the frame as PNG.
pub type OnnxComputeMaskFn =
    unsafe extern "C-unwind" fn(*const PixelParams, *const u32, *const Preprocessing) -> MaskResult;
pub type OnnxFreeMaskFn = unsafe extern "C-unwind" fn(MaskResult);

pub type OnnxGetVersionFn = unsafe extern "C-unwind" fn() -> u32;
pub type OnnxRemoveBackgroundFn = unsafe extern "C-unwind" fn(*const InferenceParams) -> OnnxResult;

/// Inference with a cancellation flag from the host. The export is optional within one ABI
/// version; a plugin without it runs without cancellation.
pub type OnnxRemoveBackgroundCancellableFn =
    unsafe extern "C-unwind" fn(*const InferenceParams, *const u32) -> OnnxResult;
/// Cancellable inference with model-specific input and output preparation. Also optional; without
/// it every model is prepared as [`Preprocessing::NONE`].
pub type OnnxRemoveBackgroundPreprocessedFn = unsafe extern "C-unwind" fn(
    *const InferenceParams,
    *const u32,
    *const Preprocessing,
) -> OnnxResult;
pub type OnnxFreeResultFn = unsafe extern "C-unwind" fn(OnnxResult);
