//! Per-key work queue: who waits and when work can be abandoned. Work under a key is shared,
//! so one requester's cancellation must not deprive the others, and an abandoned wait must not
//! keep the work alive.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rinva_lib::key_turns::KeyTurns;

fn token() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

#[tokio::test]
async fn a_second_order_waits_until_the_first_releases_the_key() {
    let turns = KeyTurns::default();
    let first = turns
        .enter(1, token())
        .try_take()
        .ok()
        .expect("the key is free");

    let second = turns
        .enter(1, token())
        .try_take()
        .err()
        .expect("the key is held by the first one");
    assert!(
        turns.enter(2, token()).try_take().is_ok(),
        "another key does not wait in someone else's queue"
    );

    drop(first);
    let second = second.take().await;
    drop(second);
    assert_eq!(turns.interest(1), 0, "a released key leaves the registry");
}

#[tokio::test]
async fn work_is_abandoned_only_when_every_waiter_is_cancelled() {
    let turns = KeyTurns::default();
    let warm = token();
    let visible = token();
    let holder = turns
        .enter(7, warm.clone())
        .try_take()
        .ok()
        .expect("the key is free");
    let waiter = turns.enter(7, visible.clone());

    warm.store(true, Ordering::Relaxed);
    assert!(
        !holder.abandoned(),
        "a cancelled holder keeps working while a live requester waits for it"
    );

    visible.store(true, Ordering::Relaxed);
    assert!(holder.abandoned());

    drop(waiter);
    visible.store(false, Ordering::Relaxed);
    assert!(
        holder.abandoned(),
        "a departed requester does not keep the work alive"
    );
}

/// A set whose channel closed leaves this way: the wait is dropped along with the task.
#[tokio::test]
async fn a_dropped_wait_withdraws_its_interest() {
    let turns = KeyTurns::default();
    let warm = token();
    let holder = turns
        .enter(3, warm.clone())
        .try_take()
        .ok()
        .expect("the key is free");
    warm.store(true, Ordering::Relaxed);

    let waiting = turns.enter(3, token()).take();
    let gave_up = tokio::time::timeout(std::time::Duration::from_millis(10), waiting).await;

    assert!(gave_up.is_err(), "the key is held by a holder");
    assert_eq!(turns.interest(3), 1);
    assert!(holder.abandoned());
}
