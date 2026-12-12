use tokio::task::JoinHandle;

/// [`tokio::task::spawn_blocking`] with the closure boxed: Tokio compiles its task harness once
/// per result type instead of once per closure.
pub fn spawn<R: Send + 'static>(work: impl FnOnce() -> R + Send + 'static) -> JoinHandle<R> {
    let work: Box<dyn FnOnce() -> R + Send> = Box::new(work);
    tokio::task::spawn_blocking(work)
}
