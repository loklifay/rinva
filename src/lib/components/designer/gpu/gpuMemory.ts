/** A frame does not fit in video memory even after evicting everything it can do without. */
export class GpuMemoryError extends Error {}

/** Share of the settings limit that GPU compositing claims; the rest covers browser copies. */
export const COUNTED_SHARE = 0.75;

export function memoryBudget(limitMb: number): number {
    return Math.floor(limitMb * 1024 * 1024 * COUNTED_SHARE);
}

/**
 * `busy` is in use and never evicted; `idle` holds nothing and may be evicted at any time;
 * `used` is needed by the current frame and may be evicted only in later ones.
 */
type EntryState = 'busy' | 'idle' | 'used';

interface Entry {
    bytes: number;
    state: EntryState;
    /** Frame in which the entry was last needed; LRU order is by this. */
    lastUsed: number;
    evict: (() => void) | null;
}

/**
 * Video memory accounting: bytes of all textures, evicting unneeded ones least recently used
 * first. WebGL reports no memory size, so the limit comes from the user.
 */
export class GpuMemory<Key> {
    limit: number;
    used = 0;
    /** Total entries evicted; tests use it to confirm that memory pressure occurred. */
    evictions = 0;
    private entries = new Map<Key, Entry>();
    private frame = 0;

    constructor(limit: number) {
        this.limit = limit;
    }

    beginFrame(): void {
        this.frame += 1;
    }

    /**
     * Adds a busy entry, evicting what it can to make room. If there is still not enough room it
     * throws `GpuMemoryError` and evicts nothing.
     */
    allocate(key: Key, bytes: number): void {
        this.makeRoom(bytes);
        this.entries.set(key, { bytes, state: 'busy', lastUsed: this.frame, evict: null });
        this.used += bytes;
    }

    free(key: Key): void {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        this.used -= entry.bytes;
    }

    hold(key: Key): void {
        this.mark(key, 'busy', null);
    }

    idle(key: Key, evict: () => void): void {
        this.mark(key, 'idle', evict);
    }

    use(key: Key, evict: () => void): void {
        this.mark(key, 'used', evict);
    }

    /** Whether `bytes` fit without eviction. */
    fits(bytes: number): boolean {
        return this.used + bytes <= this.limit;
    }

    has(key: Key): boolean {
        return this.entries.has(key);
    }

    private mark(key: Key, state: EntryState, evict: (() => void) | null): void {
        const entry = this.entries.get(key);
        if (!entry) return;
        entry.state = state;
        entry.evict = evict;
        entry.lastUsed = this.frame;
    }

    private evictable(entry: Entry): boolean {
        if (entry.state === 'idle') return true;
        return entry.state === 'used' && entry.lastUsed < this.frame;
    }

    private makeRoom(bytes: number): void {
        let free = this.limit - this.used;
        if (bytes <= free) return;
        const candidates = [...this.entries]
            .filter(([, entry]) => this.evictable(entry))
            .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
        const victims: [Key, Entry][] = [];
        for (const candidate of candidates) {
            if (bytes <= free) break;
            victims.push(candidate);
            free += candidate[1].bytes;
        }
        if (bytes > free) {
            throw new GpuMemoryError(
                `GPU compositing needs ${bytes} more bytes, ${this.used} of ${this.limit} are taken`
            );
        }
        for (const [key, entry] of victims) {
            this.entries.delete(key);
            this.used -= entry.bytes;
            this.evictions += 1;
            entry.evict?.();
        }
    }
}
