/**
 * The app's own writes to user files. The watcher suppresses their echo, so writers report
 * them here. Ratings and labels are tracked by their own store.
 */
type Listener = (paths: string[], renames: Renames) => unknown;

/** New paths by old ones. The files were renamed together, so names may be exchanged. */
export type Renames = ReadonlyMap<string, string>;

const NO_RENAMES: Renames = new Map();

const listeners = new Set<Listener>();

let applied: Promise<unknown> = Promise.resolve();

export function onOwnWrites(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** `paths` includes both names of every pair in `renames`. */
export function reportOwnWrites(paths: string[], renames: Renames = NO_RENAMES): void {
    if (paths.length === 0) return;
    applied = Promise.allSettled([
        applied,
        ...[...listeners].map((listener) => listener(paths, renames))
    ]);
}

/** Settles once the listeners have applied every write reported so far. */
export async function ownWritesApplied(): Promise<void> {
    await applied;
}
