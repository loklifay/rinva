//! Bridge to the ONNX plugin: loads its DLL dynamically and wraps the FFI functions safely.

pub mod types;

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use libloading::Library;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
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
            if FFI_BUSY
                .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
                .is_ok()
            {
                return Ok(Self);
            }
            if cancel.load(Ordering::Relaxed) {
                return Err(inference_cancelled());
            }
            if started.elapsed() >= timeout {
                return Err(inference_timed_out());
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

/// Removes the image background with an ONNX model and returns a transparent PNG. `image_data`
/// must be PNG; `input_size` is the model input size (e.g. 320); `use_gpu` enables DirectML.
pub fn remove_background(
    image_data: Vec<u8>,
    model_path: &Path,
    input_size: u32,
    use_gpu: bool,
    preprocessing: Preprocessing,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> CommandResult<Vec<u8>> {
    let lib = load_library().ok_or_else(|| {
        CommandError::new(ErrorCode::PluginUnavailable, "ONNX plugin not available")
    })?;

    // SAFETY: the library lives until process exit (`OnceLock`), the symbol names are
    // NUL-terminated ASCII literals and the types match the onnx-plugin export signatures.
    // Dereferencing a `Symbol` copies the function pointer, which stays valid because the library
    // is never unloaded.
    //
    // Older plugin builds lack the newer symbols and run without model preparation or cancellation.
    let preprocessed_fn: Option<OnnxRemoveBackgroundPreprocessedFn> = unsafe {
        lib.get::<OnnxRemoveBackgroundPreprocessedFn>(b"onnx_remove_background_preprocessed")
            .ok()
            .map(|symbol| *symbol)
    };

    // SAFETY: same conditions as above for this symbol.
    let cancellable_fn: Option<OnnxRemoveBackgroundCancellableFn> = unsafe {
        lib.get::<OnnxRemoveBackgroundCancellableFn>(b"onnx_remove_background_cancellable")
            .ok()
            .map(|symbol| *symbol)
    };

    // SAFETY: same conditions as above for the fallback symbol.
    let remove_bg_fn: OnnxRemoveBackgroundFn = unsafe {
        *lib.get::<OnnxRemoveBackgroundFn>(b"onnx_remove_background")
            .context("Failed to get onnx_remove_background")?
    };

    // SAFETY: same conditions as above for this symbol.
    let free_result_fn: OnnxFreeResultFn = unsafe {
        *lib.get::<OnnxFreeResultFn>(b"onnx_free_result")
            .context("Failed to get onnx_free_result")?
    };

    /// Frees a result through the plugin, which allocated it.
    ///
    /// # Safety
    ///
    /// `result` must come from `onnx_remove_background` and must not be freed twice.
    fn free(free_result_fn: OnnxFreeResultFn, result: OnnxResult) {
        // SAFETY: the plugin filled the pointers inside `result` and owns that memory; the call
        // happens exactly once per result.
        unsafe { free_result_fn(result) }
    }

    let model_path_str = model_path.to_str().ok_or("Invalid model path encoding")?;
    let model_path_cstr =
        CString::new(model_path_str).map_err(|_| "Model path contains null byte")?;

    // The plugin reads the flag from its watchdog thread throughout inference.
    let stop_flag = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let plugin_flag = std::sync::Arc::clone(&stop_flag);

    let started = std::time::Instant::now();
    let slot = FfiSlot::wait(&cancel, started, FFI_TIMEOUT)?;

    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _slot = slot;
        let params = InferenceParams {
            image_ptr: image_data.as_ptr(),
            image_len: image_data.len(),
            model_path: model_path_cstr.as_ptr(),
            input_size,
            use_directml: use_gpu,
        };
        // SAFETY: all pointers in `params` reference buffers moved into this thread and alive
        // for the whole call; `preprocessing` is a local copy on this thread's stack. The
        // cancellation flag is held by an `Arc` clone captured by this closure, so the cell stays
        // alive for the call. The plugin only reads them and catches panics on its side.
        let r = unsafe {
            match (preprocessed_fn, cancellable_fn) {
                (Some(call), _) => call(&params, plugin_flag.as_ptr(), &preprocessing),
                (None, Some(call)) => call(&params, plugin_flag.as_ptr()),
                (None, None) => remove_bg_fn(&params),
            }
        };
        if let Err(std::sync::mpsc::SendError(r)) = tx.send(r) {
            // The receiver timed out; the plugin's memory must still be freed.
            free(free_result_fn, r);
        }
    });

    let result = loop {
        match rx.recv_timeout(CANCEL_POLL) {
            Ok(result) => break result,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(CommandError::new(
                    ErrorCode::Internal,
                    "ONNX worker thread died without a result",
                ));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if cancel.load(Ordering::Relaxed) {
                    stop_flag.store(1, Ordering::Relaxed);
                }
                if started.elapsed() >= FFI_TIMEOUT {
                    // A native call cannot be interrupted: the thread and `FFI_BUSY` stay taken.
                    tracing::error!(
                        "ONNX inference timed out after {:?}; FFI worker/slot stay busy until the native call returns",
                        FFI_TIMEOUT
                    );
                    return Err(inference_timed_out());
                }
            }
        }
    };

    if result.success {
        let data = if !result.data_ptr.is_null() && result.data_len > 0 {
            if result.data_len > MAX_RESULT_SIZE {
                let len = result.data_len;
                free(free_result_fn, result);
                return Err(CommandError::new(
                    ErrorCode::Internal,
                    format!("DLL returned suspiciously large data: {len} bytes"),
                ));
            }
            if (result.data_ptr as usize)
                .checked_add(result.data_len)
                .is_none()
            {
                free(free_result_fn, result);
                return Err(CommandError::new(
                    ErrorCode::Internal,
                    "DLL returned invalid data pointer range (overflow)",
                ));
            }
            // SAFETY: the pointer is non-null, the length is at most MAX_RESULT_SIZE and
            // `ptr + len` does not wrap, all checked above. With `success = true` the plugin
            // contract promises a valid buffer of that length, and the copy is taken before it is
            // freed.
            unsafe { std::slice::from_raw_parts(result.data_ptr, result.data_len).to_vec() }
        } else {
            Vec::new()
        };
        free(free_result_fn, result);
        Ok(data)
    } else {
        let error = if !result.error_ptr.is_null() && result.error_len > 0 {
            let len = result.error_len.min(MAX_ERROR_SIZE);
            if (result.error_ptr as usize).checked_add(len).is_none() {
                free(free_result_fn, result);
                return Err(CommandError::new(
                    ErrorCode::Internal,
                    "DLL returned invalid error pointer range",
                ));
            }
            // SAFETY: the pointer is non-null, the length is capped at MAX_ERROR_SIZE and
            // `ptr + len` does not wrap. The string is copied before the result is freed, so no
            // dangling reference remains.
            unsafe {
                String::from_utf8_lossy(std::slice::from_raw_parts(result.error_ptr, len))
                    .to_string()
            }
        } else {
            "Unknown error".to_string()
        };
        free(free_result_fn, result);
        // No error code crosses the FFI boundary, so the plugin reports cancellation as an agreed
        // string.
        if error == CANCELLED {
            return Err(inference_cancelled());
        }
        Err(CommandError::new(ErrorCode::Internal, error))
    }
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
        let result = remove_background(
            vec![1, 2, 3],
            Path::new("model.onnx"),
            320,
            false,
            Preprocessing::NONE,
            Default::default(),
        );
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert_eq!(err.code(), ErrorCode::PluginUnavailable);
    }

    /// One test drives the process-wide slot, so parallel tests cannot see each other's claim.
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
}
