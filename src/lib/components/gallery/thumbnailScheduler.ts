import type { ThumbDelivery, ThumbRequest } from '#lib/services/thumbnail-loader.js';

/** First delay after a failure; it doubles on each retry. */
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60000;

export interface SchedulerItem {
    path: string;
    fileSize: number;
    modified: number;
    /** Vertical tile center in layout coordinates. */
    center: number;
}

/** Failure record for a tile; the markup reads it to draw a placeholder. */
export interface ThumbnailFailure {
    at: number;
    attempts: number;
}

export interface ThumbnailSchedulerDeps {
    delivered(path: string, size: number): boolean;
    /**
     * Owned by the folder cache so the markup and the scheduler share one map.
     */
    failures: Map<string, ThumbnailFailure>;
    request(
        entries: ThumbRequest[],
        size: number,
        box: number,
        onReady: (delivery: ThumbDelivery) => void,
        onFailed: (path: string, error?: string) => void
    ): void;
    reconcile(size: number, wanted: Set<string>): void;
    onDeliveries(batch: ThumbDelivery[]): void;
    /** Lets folder warming yield its decode slots. */
    onActivity(): void;
    visible(): { items: SchedulerItem[]; size: number; center: number };
    now?(): number;
}

export interface ThumbnailScheduler {
    /** `center` is the viewport middle in layout coordinates; the loader prioritizes by it. */
    schedule(items: SchedulerItem[], size: number, center: number): void;
    fail(path: string, error?: string): void;
    deliver(delivery: ThumbDelivery): void;
    reset(): void;
    stop(): void;
}

export function retryDelay(attempts: number): number {
    return Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
}

export function createThumbnailScheduler(deps: ThumbnailSchedulerDeps): ThumbnailScheduler {
    const now = deps.now ?? (() => Date.now());

    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAt = Infinity;
    let pending: ThumbDelivery[] = [];
    let flushQueued = false;

    function disarmRetry(): void {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = null;
        retryAt = Infinity;
    }

    /**
     * Single timer for all tiles, set to the earliest deadline, so retries do not depend on
     * scrolling. `schedule` arms the next one when it fires.
     */
    function armRetry(wait: number): void {
        if (stopped || !Number.isFinite(wait)) return;
        const deadline = now() + wait;
        if (retryTimer && retryAt <= deadline) return;
        disarmRetry();
        retryAt = deadline;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            retryAt = Infinity;
            if (stopped) return;
            const window = deps.visible();
            schedule(window.items, window.size, window.center);
        }, wait);
    }

    function schedule(items: SchedulerItem[], size: number, center: number): void {
        if (stopped || size === 0) return;

        const wanted = new Set(items.map((item) => item.path));
        deps.reconcile(size, wanted);

        const moment = now();
        let nextRetry = Infinity;
        const entries: ThumbRequest[] = [];

        for (const item of items) {
            if (deps.delivered(item.path, size)) continue;

            const failure = deps.failures.get(item.path);
            if (failure !== undefined) {
                const wait = failure.at + retryDelay(failure.attempts) - moment;
                if (wait > 0) {
                    nextRetry = Math.min(nextRetry, wait);
                    continue;
                }
                // Moved rather than deleted, to keep the attempt count.
                deps.failures.set(item.path, { at: moment, attempts: failure.attempts });
            }

            entries.push({
                path: item.path,
                fileSize: item.fileSize,
                modified: item.modified,
                priority: Math.abs(item.center - center)
            });
        }

        armRetry(nextRetry);

        if (entries.length === 0) return;
        deps.onActivity();
        deps.request(entries, size, size * BOX_RATIO, deliver, fail);
    }

    function fail(path: string, error?: string): void {
        if (error) console.error(`Thumbnail failed for ${path}: ${error}`);
        const attempts = (deps.failures.get(path)?.attempts ?? 0) + 1;
        deps.failures.set(path, { at: now(), attempts });
        armRetry(retryDelay(attempts));
    }

    /** Deliveries coalesce in a microtask: one reactive map rebuild per burst. */
    function deliver(delivery: ThumbDelivery): void {
        if (stopped) return;
        deps.failures.delete(delivery.path);
        pending.push(delivery);
        if (flushQueued) return;
        flushQueued = true;
        queueMicrotask(flush);
    }

    function flush(): void {
        flushQueued = false;
        if (stopped || pending.length === 0) return;
        const batch = pending;
        pending = [];
        deps.onDeliveries(batch);
    }

    return {
        schedule,
        fail,
        deliver,
        reset(): void {
            pending = [];
            disarmRetry();
        },
        stop(): void {
            stopped = true;
            pending = [];
            disarmRetry();
        }
    };
}

/**
 * Maximum tile height as a multiple of its width. Portraits fit the box by width; taller
 * strips are limited by height.
 */
export const BOX_RATIO = 3;
