export interface ImageSize {
    width: number;
    height: number;
}

/**
 * Image dimensions for the masonry layout. Precise dimensions override thumbnail estimates, which
 * only fill gaps, so the result does not depend on source arrival order.
 *
 * Not reactive: `flush` moves a batch at once and the consumer bumps its own version counter.
 */
export function createDimensionRegistry() {
    const dimensions = new Map<string, ImageSize>();
    const pending = new Map<string, ImageSize>();
    const precise = new Set<string>();
    /**
     * Files changed on disk. Old dimensions hold the tile until new ones arrive, but yield to a
     * thumbnail estimate, the only source for formats with unreadable headers.
     */
    const stale = new Set<string>();
    /** Identifies header reads started before a file change, whose result may be outdated. */
    let epoch = 0;
    const invalidatedAt = new Map<string, number>();
    /** Paths flushed since the last `takeChanged`, `null` after `clear`, when any may differ. */
    let changed: Set<string> | null = new Set();

    return {
        get dimensions(): ReadonlyMap<string, ImageSize> {
            return dimensions;
        },

        get epoch(): number {
            return epoch;
        },

        get pendingCount(): number {
            return pending.size;
        },

        hasPrecise(path: string): boolean {
            return precise.has(path);
        },

        /** Thumbnail estimate; applies only while no precise size exists. */
        setProvisional(path: string, width: number, height: number) {
            if (precise.has(path)) return;
            if (!stale.delete(path) && (dimensions.has(path) || pending.has(path))) return;
            pending.set(path, { width, height });
        },

        /**
         * Header dimensions override everything. A result whose `since` epoch predates the last
         * file change is dropped. Equal dimensions keep the existing object because the layout
         * compares entries by reference.
         */
        setPrecise(path: string, width: number, height: number, since: number = epoch) {
            if ((invalidatedAt.get(path) ?? 0) > since) return;
            precise.add(path);
            stale.delete(path);

            const current = pending.get(path) ?? dimensions.get(path);
            if (current && current.width === width && current.height === height) return;

            pending.set(path, { width, height });
        },

        /**
         * Returns `false` when nothing was pending. The map is mutated in place: copying it per
         * batch is O(N) every 100 ms.
         */
        flush(): boolean {
            if (pending.size === 0) return false;

            for (const [path, size] of pending) {
                dimensions.set(path, size);
                changed?.add(path);
            }
            pending.clear();
            return true;
        },

        /**
         * Paths whose entry in `dimensions` changed since the previous call, for the layout to
         * skip comparing the unchanged prefix. `null` means unknown: compare everything.
         */
        takeChanged(): ReadonlySet<string> | null {
            const taken = changed;
            changed = new Set();
            return taken;
        },

        /**
         * Keeps the layout entry until new dimensions arrive. Returns `false` for an unknown file.
         */
        invalidate(path: string): boolean {
            const known = dimensions.has(path) || pending.has(path);
            epoch += 1;
            invalidatedAt.set(path, epoch);
            precise.delete(path);
            pending.delete(path);
            if (dimensions.has(path)) stale.add(path);
            return known;
        },

        clear() {
            dimensions.clear();
            pending.clear();
            precise.clear();
            stale.clear();
            invalidatedAt.clear();
            changed = null;
        }
    };
}

export type DimensionRegistry = ReturnType<typeof createDimensionRegistry>;
