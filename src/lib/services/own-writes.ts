/**
 * The app's own writes to user files. The watcher suppresses their echo, so writers report
 * them here. Ratings and labels are tracked by their own store.
 */
type Listener = (paths: string[]) => void;

const listeners = new Set<Listener>();

export function onOwnWrites(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function reportOwnWrites(paths: string[]): void {
    if (paths.length === 0) return;
    for (const listener of listeners) listener(paths);
}
