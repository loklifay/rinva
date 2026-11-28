/**
 * File content revisions: a response is stale if its request-time revision differs from
 * the current one. `forget` resets all entries at once; call it when idle.
 */
export interface ContentRevisions {
    of(path: string): number;
    /** The content of `path` changed; responses to earlier requests are stale. */
    bump(path: string): void;
    /** Drops all entries; every revision taken before becomes stale. */
    forget(): void;
    readonly size: number;
}

export function createContentRevisions(): ContentRevisions {
    let generation = 0;
    let base = 0;
    const changed = new Map<string, number>();
    return {
        of: (path) => changed.get(path) ?? base,
        bump(path) {
            changed.set(path, ++generation);
        },
        forget() {
            if (changed.size === 0) return;
            base = ++generation;
            changed.clear();
        },
        get size() {
            return changed.size;
        }
    };
}
