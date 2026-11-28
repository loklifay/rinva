//! Per-key work queue: concurrent requests for one key run one at a time.
//!
//! The queue does not pass results: the first requester stores its result in the cache and the
//! next one rereads the cache after its turn. Each requester handles failures and deferred files
//! itself.
//!
//! Cancellation is shared: work under a key is dropped only when everyone waiting for it has
//! cancelled, so a cancelled warm-up that took the key first does not stall a visible tile.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
pub struct KeyTurns {
    turns: Mutex<HashMap<u128, Arc<Turn>>>,
}

struct Turn {
    order: Arc<tokio::sync::Mutex<()>>,
    /// Cancellation flags of everyone holding or waiting for the key's turn.
    interest: Mutex<Vec<Arc<AtomicBool>>>,
}

impl KeyTurns {
    /// Registers interest in a key. The work stays alive until `cancelled` is set or the ticket is
    /// dropped.
    pub fn enter(&self, key: u128, cancelled: Arc<AtomicBool>) -> Ticket<'_> {
        let mut turns = self.turns.lock();
        let turn = Arc::clone(turns.entry(key).or_insert_with(|| {
            Arc::new(Turn {
                order: Arc::default(),
                interest: Mutex::default(),
            })
        }));
        turn.interest.lock().push(Arc::clone(&cancelled));
        drop(turns);
        Ticket {
            turns: self,
            key,
            turn,
            cancelled,
        }
    }

    /// Number of tickets currently on the key; tests use it to order requesters.
    #[must_use]
    pub fn interest(&self, key: u128) -> usize {
        self.turns
            .lock()
            .get(&key)
            .map_or(0, |turn| turn.interest.lock().len())
    }
}

/// Claim on a key's turn.
pub struct Ticket<'a> {
    turns: &'a KeyTurns,
    key: u128,
    turn: Arc<Turn>,
    cancelled: Arc<AtomicBool>,
}

impl<'a> Ticket<'a> {
    /// Takes the turn if it is free now, otherwise returns the ticket.
    pub fn try_take(self) -> Result<Holder<'a>, Self> {
        match Arc::clone(&self.turn.order).try_lock_owned() {
            Ok(guard) => Ok(Holder {
                ticket: self,
                _guard: guard,
            }),
            Err(_) => Err(self),
        }
    }

    /// Cancel-safe: a dropped wait releases the ticket and does not take the turn.
    pub async fn take(self) -> Holder<'a> {
        let guard = Arc::clone(&self.turn.order).lock_owned().await;
        Holder {
            ticket: self,
            _guard: guard,
        }
    }

    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let mut turns = self.turns.turns.lock();
        self.turn
            .interest
            .lock()
            .retain(|token| !Arc::ptr_eq(token, &self.cancelled));
        if Arc::strong_count(&self.turn) == 2 {
            turns.remove(&self.key);
        }
    }
}

/// Key turn held until dropped. The guard is declared before the ticket so the turn is released
/// first; a new requester cannot then create a second turn while the old one is busy.
pub struct Holder<'a> {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    ticket: Ticket<'a>,
}

impl Holder<'_> {
    /// True when nobody waits for the work: the holder and all waiters have cancelled.
    #[must_use]
    pub fn abandoned(&self) -> bool {
        self.ticket
            .turn
            .interest
            .lock()
            .iter()
            .all(|token| token.load(Ordering::Relaxed))
    }
}
