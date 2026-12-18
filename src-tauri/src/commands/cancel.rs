//! Cancellation of batch background work.
//!
//! A command registers a frontend-issued id and checks the flag between units of work.
//! One frontend counter issues all ids, so the key space is shared.

use crate::error::CommandResult;
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Registry size that triggers a warning; not a cap, since dropping live entries breaks cancel.
const TRACKED_WARN_AT: usize = 256;

/// How long a cancellation of an unregistered id waits for its command. The command and the
/// cancellation travel over IPC independently, so the cancellation can arrive first.
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(10);

/// Most cancellations also arrive after their command finished and are never claimed.
const EARLY_CANCEL_CAP: usize = 256;

#[derive(Default)]
pub struct BatchCancelState(Mutex<Registry>);

#[derive(Default)]
struct Registry {
    tracked: HashMap<u64, CancelSignal>,
    /// Cancellations of ids with no registration, oldest first.
    early: VecDeque<(u64, Instant)>,
}

impl Registry {
    fn forget_expired_early(&mut self, now: Instant) {
        while self
            .early
            .front()
            .is_some_and(|&(_, at)| now.saturating_duration_since(at) > EARLY_CANCEL_TTL)
        {
            self.early.pop_front();
        }
    }

    fn take_early(&mut self, id: u64, now: Instant) -> bool {
        self.forget_expired_early(now);
        let Some(position) = self.early.iter().position(|&(early, _)| early == id) else {
            return false;
        };
        self.early.remove(position);
        true
    }

    fn remember_early(&mut self, id: u64, now: Instant) {
        self.forget_expired_early(now);
        if self.early.len() >= EARLY_CANCEL_CAP {
            self.early.pop_front();
        }
        self.early.push_back((id, now));
    }
}

/// Cancellation of one job in two forms: blocking tasks poll the flag between units of work,
/// async tasks (network waits, semaphore queue) await the signal.
#[derive(Clone)]
pub struct CancelSignal {
    flag: Arc<AtomicBool>,
    signal: CancellationToken,
}

impl Default for CancelSignal {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelSignal {
    /// A signal outside the registry; its owner raises it, for example on a timeout.
    #[must_use]
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            signal: CancellationToken::new(),
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
        self.signal.cancel();
    }

    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }

    #[must_use]
    pub fn token(&self) -> Arc<AtomicBool> {
        self.flag.clone()
    }

    /// Completes when the job is cancelled, including a cancellation before the call.
    pub fn cancelled(&self) -> tokio_util::sync::WaitForCancellationFuture<'_> {
        self.signal.cancelled()
    }

    /// Runs `work` until it finishes or the job is cancelled. Dropping `work` aborts its network
    /// requests and timers.
    pub async fn unless_cancelled<T>(
        &self,
        work: impl Future<Output = CommandResult<T>>,
    ) -> CommandResult<T> {
        tokio::select! {
            biased;
            () = self.cancelled() => Err(cancelled_error()),
            result = work => result,
        }
    }

    pub fn interrupted(&self) -> CommandResult<()> {
        if self.is_cancelled() {
            return Err(cancelled_error());
        }
        Ok(())
    }
}

pub(crate) fn cancelled_error() -> crate::error::CommandError {
    crate::error::CommandError::new(crate::error::ErrorCode::Cancelled, "Operation cancelled")
}

impl BatchCancelState {
    /// Registers a job under the frontend id, already cancelled if its cancellation came first.
    /// The guard unregisters it, since a command can end by error or by a panic in the blocking task.
    pub fn begin(&self, id: u64) -> CancelGuard<'_> {
        self.begin_at(id, Instant::now())
    }

    fn begin_at(&self, id: u64, now: Instant) -> CancelGuard<'_> {
        let registration = CancelSignal::new();
        {
            let mut registry = self.0.lock();
            if registry.take_early(id, now) {
                registration.cancel();
            }
            let tracked = &mut registry.tracked;
            if tracked.len() >= TRACKED_WARN_AT {
                tracked.retain(|_, entry| !entry.flag.load(Ordering::Relaxed));
                if tracked.len() >= TRACKED_WARN_AT {
                    tracing::warn!(
                        "cancellation registry grew to {} live registrations; some command probably did not remove its own",
                        tracked.len()
                    );
                }
            }
            tracked.insert(id, registration.clone());
        }
        CancelGuard {
            state: self,
            id,
            registration,
        }
    }

    pub(crate) fn cancel(&self, id: u64) {
        self.cancel_at(id, Instant::now());
    }

    fn cancel_at(&self, id: u64, now: Instant) {
        let mut registry = self.0.lock();
        // The entry stays until the guard drops, so the command sees the raised flag.
        if let Some(entry) = registry.tracked.get(&id) {
            entry.cancel();
        } else {
            registry.remember_early(id, now);
        }
    }

    /// Removes only the caller's own entry. The pointer comparison is required: the frontend
    /// counter restarts after a WebView reload, so another command may hold the same id.
    fn finish(&self, id: u64, flag: &Arc<AtomicBool>) {
        let tracked = &mut self.0.lock().tracked;
        if tracked
            .get(&id)
            .is_some_and(|existing| Arc::ptr_eq(&existing.flag, flag))
        {
            tracked.remove(&id);
        }
    }
}

/// Lives as long as the job and unregisters it on every exit path.
pub struct CancelGuard<'a> {
    state: &'a BatchCancelState,
    id: u64,
    registration: CancelSignal,
}

impl CancelGuard<'_> {
    #[must_use]
    pub fn token(&self) -> Arc<AtomicBool> {
        self.registration.flag.clone()
    }

    #[must_use]
    pub fn signal(&self) -> CancelSignal {
        self.registration.clone()
    }

    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.registration.is_cancelled()
    }

    /// Completes when the job is cancelled, including a cancellation before the call.
    pub fn cancelled(&self) -> tokio_util::sync::WaitForCancellationFuture<'_> {
        self.registration.cancelled()
    }
}

impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        self.state.finish(self.id, &self.registration.flag);
    }
}

/// Cancellation token in the form `webpx` expects: encoding a large WebP frame takes seconds
/// inside libwebp.
#[derive(Clone)]
pub struct StopToken(Arc<AtomicBool>);

impl StopToken {
    #[must_use]
    pub const fn new(token: Arc<AtomicBool>) -> Self {
        Self(token)
    }

    #[must_use]
    pub fn cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub fn interrupted(&self) -> CommandResult<()> {
        if self.cancelled() {
            return Err(cancelled_error());
        }
        Ok(())
    }
}

impl webpx::Stop for StopToken {
    fn check(&self) -> Result<(), webpx::StopReason> {
        if self.cancelled() {
            Err(webpx::StopReason::Cancelled)
        } else {
            Ok(())
        }
    }
}

/// Cancels the listed jobs. An unknown id is not an error: the job may have finished, or not
/// started yet, while the request was in transit over IPC.
#[tauri::command]
pub async fn cancel_batches(
    state: tauri::State<'_, BatchCancelState>,
    ids: Vec<u64>,
) -> CommandResult<()> {
    for id in ids {
        state.cancel(id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_a_registered_batch_raises_its_token() {
        let state = BatchCancelState::default();
        let guard = state.begin(7);

        assert!(!guard.is_cancelled());
        state.cancel(7);
        assert!(guard.is_cancelled());
    }

    #[tokio::test]
    async fn cancelling_wakes_a_waiting_command() {
        let state = BatchCancelState::default();
        let guard = state.begin(5);
        let limit = std::time::Duration::from_secs(5);

        let waiting = guard.cancelled();
        state.cancel(5);
        tokio::time::timeout(limit, waiting)
            .await
            .expect("the wait wakes up on cancellation");
        tokio::time::timeout(limit, guard.cancelled())
            .await
            .expect("a cancellation before the wait still counts");
    }

    #[test]
    fn cancelling_one_batch_leaves_the_others_alone() {
        let state = BatchCancelState::default();
        let first = state.begin(1);
        let second = state.begin(2);

        state.cancel(1);

        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
    }

    #[test]
    fn guard_removes_the_registration_on_drop() {
        let state = BatchCancelState::default();
        drop(state.begin(3));

        assert!(state.0.lock().tracked.is_empty());
        state.cancel(3);
    }

    #[test]
    fn a_cancellation_ahead_of_its_command_cancels_it_on_registration() {
        let state = BatchCancelState::default();
        state.cancel(9);

        let guard = state.begin(9);

        assert!(guard.is_cancelled());
        drop(guard);
        assert!(
            !state.begin(9).is_cancelled(),
            "an early cancellation is claimed only once"
        );
    }

    #[test]
    fn an_early_cancellation_expires_unclaimed() {
        let state = BatchCancelState::default();
        let now = Instant::now();
        state.cancel_at(11, now);

        let guard = state.begin_at(11, now + EARLY_CANCEL_TTL + Duration::from_secs(1));

        assert!(!guard.is_cancelled());
    }

    #[test]
    fn unclaimed_early_cancellations_stay_bounded() {
        let state = BatchCancelState::default();
        let flood = EARLY_CANCEL_CAP as u64 * 2;
        for id in 0..flood {
            state.cancel(id);
        }

        assert_eq!(state.0.lock().early.len(), EARLY_CANCEL_CAP);
        assert!(!state.begin(0).is_cancelled(), "the oldest one is dropped");
        assert!(state.begin(flood - 1).is_cancelled());
    }

    #[test]
    fn a_flood_of_registrations_keeps_every_one_cancellable() {
        let state = BatchCancelState::default();
        let live: Vec<CancelGuard<'_>> = (0..(TRACKED_WARN_AT as u64 * 2))
            .map(|id| state.begin(id))
            .collect();

        for (id, guard) in live.iter().enumerate() {
            state.cancel(id as u64);
            assert!(
                guard.is_cancelled(),
                "registration {id} stopped being cancellable"
            );
        }
    }

    #[test]
    fn a_finished_guard_does_not_unregister_a_newer_one_with_the_same_id() {
        let state = BatchCancelState::default();
        let first = state.begin(42);
        let second = state.begin(42);

        drop(first);

        state.cancel(42);
        assert!(second.is_cancelled());
    }
}
