//! Prevents the display from turning off and the system from sleeping during a slideshow.
//!
//! A `SetThreadExecutionState` request with `ES_CONTINUOUS` belongs to the thread that set it,
//! while Tauri commands arrive on different threads. A dedicated thread therefore holds the
//! request: it sets the flag, waits for the channel to close in the guard's `Drop`, then clears it.

use parking_lot::Mutex;
use std::sync::mpsc;
use std::thread::JoinHandle;

#[derive(Default)]
pub struct KeepAwakeState(Mutex<Option<KeepAwakeGuard>>);

impl KeepAwakeState {
    pub fn acquire(&self) {
        let mut slot = self.0.lock();
        if slot.is_none() {
            *slot = KeepAwakeGuard::spawn();
        }
    }

    pub fn release(&self) {
        let guard = self.0.lock().take();
        drop(guard);
    }

    #[cfg(test)]
    fn holder(&self) -> Option<std::thread::ThreadId> {
        self.0
            .lock()
            .as_ref()
            .and_then(|guard| guard.worker.as_ref())
            .map(|worker| worker.thread().id())
    }
}

struct KeepAwakeGuard {
    stop: Option<mpsc::Sender<()>>,
    worker: Option<JoinHandle<()>>,
}

impl KeepAwakeGuard {
    fn spawn() -> Option<Self> {
        let (stop, stopped) = mpsc::channel::<()>();
        let spawned = std::thread::Builder::new()
            .name("keep-awake".into())
            .spawn(move || {
                platform::hold();
                while stopped.recv().is_ok() {}
                platform::release();
            });
        match spawned {
            Ok(worker) => Some(Self {
                stop: Some(stop),
                worker: Some(worker),
            }),
            Err(error) => {
                tracing::warn!("failed to start the sleep-inhibit thread: {error}");
                None
            }
        }
    }
}

impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        self.stop.take();
        if let Some(worker) = self.worker.take()
            && worker.join().is_err()
        {
            tracing::warn!("the sleep-inhibit thread panicked");
        }
    }
}

#[cfg(windows)]
mod platform {
    use windows::Win32::System::Power::{
        ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
    };

    pub fn hold() {
        // SAFETY: the function takes the flags by value and does not access caller memory; the
        // flags are Windows header constants.
        let previous = unsafe {
            SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED)
        };
        if previous.0 == 0 {
            tracing::warn!(
                "SetThreadExecutionState failed: the screen may turn off during the slideshow"
            );
        }
    }

    pub fn release() {
        // SAFETY: the same call with only `ES_CONTINUOUS` clears the request that `hold` set on
        // this thread.
        unsafe {
            SetThreadExecutionState(ES_CONTINUOUS);
        }
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn hold() {}

    pub fn release() {}
}

#[tauri::command]
pub fn keep_awake_start(state: tauri::State<'_, KeepAwakeState>) {
    state.acquire();
}

#[tauri::command]
pub fn keep_awake_stop(state: tauri::State<'_, KeepAwakeState>) {
    state.release();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_start_keeps_a_single_holder() {
        let state = KeepAwakeState::default();
        state.acquire();
        let first = state.holder();
        state.acquire();
        let second = state.holder();
        state.release();

        assert!(first.is_some());
        assert_eq!(first, second);
    }

    #[test]
    fn release_stops_the_holder_thread() {
        let state = KeepAwakeState::default();
        state.acquire();
        state.release();

        assert_eq!(state.holder(), None);
    }

    #[test]
    fn release_without_start_is_harmless() {
        let state = KeepAwakeState::default();
        state.release();

        assert_eq!(state.holder(), None);
    }
}
