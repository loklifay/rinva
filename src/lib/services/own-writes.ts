/**
 * The app's own writes to user files. The watcher suppresses their echo, so writers report
 * them here. Ratings and labels are tracked by their own store.
 */
type Listener = (paths: string[]) => unknown;

const listeners = new Set<Listener>();

let applied: Promise<unknown> = Promise.resolve();

export function onOwnWrites(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function reportOwnWrites(paths: string[]): void {
    if (paths.length === 0) return;
    applied = Promise.allSettled([applied, ...[...listeners].map((listener) => listener(paths))]);
}

/** Settles once the listeners have applied every write reported so far. */
export async function ownWritesApplied(): Promise<void> {
    await applied;
}
