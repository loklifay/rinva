import { streamThumbnails } from '#lib/services/tauri/index.js';
import { cancelBatch, nextBatchId } from './batch-cancel';
import { createContentRevisions } from './content-revisions';
import {
    addToThumbnailCache,
    discardThumbUrl,
    getThumbnailFromCache,
    removeFromThumbnailCache
} from './thumbnail-cache';

export interface ThumbDelivery {
    path: string;
    size: number;
    url: string;
    width?: number;
    height?: number;
}

/**
 * `fileSize` and `modified` from the listing go into the disk cache key so the backend
 * does not re-read each file's metadata.
 */
export interface ThumbRequest {
    path: string;
    fileSize: number;
    modified: number;
    /** Lower runs first. */
    priority: number;
}

interface Waiter {
    ready: (d: ThumbDelivery) => void;
    failed?: (path: string, error?: string) => void;
    owner?: string;
}

interface QueueEntry extends ThumbRequest {
    /** Width of the box the thumbnail is fitted into (not `fileSize`). */
    size: number;
    /** Box height: a mosaic tile is taller than wide, and for a portrait the width sets the scale. */
    boxHeight: number;
    /** File content revision at request time. */
    revision: number;
}

/**
 * Streams let the priority of unsent files be revised. Larger streams delay newly visible
 * tiles; smaller ones add startup overhead.
 */
const STREAM_SIZE = 12;
const MAX_STREAMS = 3;

/** A stream with no batch for this long is considered stalled, counted from the last batch. */
const STREAM_STALL_TIMEOUT = 15000;

/** Channel messages are separate IPC requests and normally arrive after the command reply. */
const CHANNEL_DRAIN_TIMEOUT = 3000;

let queue: QueueEntry[] = [];
const queuedKeys = new Map<string, QueueEntry>();
const inFlightKeys = new Set<string>();
const waiters = new Map<string, Waiter[]>();

interface ActiveStream {
    size: number;
    /** Entries whose result has not arrived yet. */
    pending: Map<string, QueueEntry>;
}
const activeStreams = new Map<number, ActiveStream>();

/**
 * The revision is part of the work key: a request after a file change does not join a
 * decode of the old content, and the result of such a decode never reaches the cache.
 */
const revisions = createContentRevisions();

function revisionOf(path: string): number {
    return revisions.of(path);
}

function isStale(entry: QueueEntry): boolean {
    return entry.revision !== revisionOf(entry.path);
}

/** Retries waiting out their pause, by work key. Their entries hold a captured revision. */
const deferred = new Map<string, { entry: QueueEntry; timer: ReturnType<typeof setTimeout> }>();

/** Revisions are forgotten when nothing is queued, in flight or paused. */
function forgetRevisionsWhenIdle() {
    if (queue.length === 0 && activeStreams.size === 0 && deferred.size === 0) {
        revisions.forget();
    }
}

/** The whole box is part of the key: tall for the mosaic, square for the strip. */
function variantOf(size: number, boxHeight: number): string {
    return `${size}x${boxHeight}`;
}

function keyOf(path: string, size: number, boxHeight: number, revision: number): string {
    return `${path}::${variantOf(size, boxHeight)}#${revision}`;
}

function entryKey(e: QueueEntry): string {
    return keyOf(e.path, e.size, e.boxHeight, e.revision);
}

/**
 * A waiter is identified by its callbacks, not by `owner`, because one `owner` covers
 * several tiles. Re-requesting for the same waiter does not produce a second delivery.
 */
function addWaiter(key: string, w: Waiter) {
    const list = waiters.get(key);
    if (!list) {
        waiters.set(key, [w]);
        return;
    }
    const known = list.some(
        (existing) =>
            existing.ready === w.ready && existing.failed === w.failed && existing.owner === w.owner
    );
    if (!known) list.push(w);
}

function settleOk(entry: QueueEntry, url: string, width?: number, height?: number) {
    if (isStale(entry)) {
        discardThumbUrl(url);
        return;
    }
    const key = entryKey(entry);
    addToThumbnailCache(entry.path, url, variantOf(entry.size, entry.boxHeight));
    const list = waiters.get(key);
    waiters.delete(key);
    if (list) {
        for (const w of list) w.ready({ path: entry.path, size: entry.size, url, width, height });
    }
}

function settleFail(entry: QueueEntry, error?: string) {
    const key = entryKey(entry);
    const list = waiters.get(key);
    waiters.delete(key);
    if (list) for (const w of list) w.failed?.(entry.path, error);
}

/**
 * Thumbnail queue: JS cache first, then the backend streaming command. The `ready` URL is
 * owned by the cache; a receiver that keeps it calls `retainThumbUrl`/`releaseThumbUrl`.
 */
export function requestThumbnails(
    entries: ThumbRequest[],
    size: number,
    ready: (d: ThumbDelivery) => void,
    failed?: (path: string, error?: string) => void,
    owner?: string,
    boxHeight: number = size
) {
    let queued = false;
    for (const e of entries) {
        const revision = revisionOf(e.path);
        const key = keyOf(e.path, size, boxHeight, revision);

        const queuedEntry = queuedKeys.get(key);
        if (queuedEntry) {
            queuedEntry.priority = Math.min(queuedEntry.priority, e.priority);
            addWaiter(key, { ready, failed, owner });
            continue;
        }
        if (inFlightKeys.has(key)) {
            addWaiter(key, { ready, failed, owner });
            continue;
        }

        const cached = getThumbnailFromCache(e.path, variantOf(size, boxHeight));
        if (cached) {
            ready({ path: e.path, size, url: cached.data });
            continue;
        }

        addWaiter(key, { ready, failed, owner });
        const entry: QueueEntry = { ...e, size, boxHeight, revision };
        queuedKeys.set(key, entry);
        queue.push(entry);
        queued = true;
    }
    if (queued) pump();
}

function pump() {
    while (activeStreams.size < MAX_STREAMS && queue.length > 0) {
        queue.sort((a, b) => a.priority - b.priority);
        const { size, boxHeight } = queue[0];
        const batch: QueueEntry[] = [];
        const rest: QueueEntry[] = [];
        for (const e of queue) {
            if (e.size === size && e.boxHeight === boxHeight && batch.length < STREAM_SIZE) {
                batch.push(e);
            } else {
                rest.push(e);
            }
        }
        queue = rest;
        for (const e of batch) {
            const key = entryKey(e);
            queuedKeys.delete(key);
            inFlightKeys.add(key);
        }
        void runStream(nextBatchId(), batch, size, boxHeight);
    }
}

/**
 * With `requeue`, work dropped by the backend returns to the queue if a waiter remains, so
 * a cancel leaves no broken tile. Returns `true` when the entry was requeued.
 */
function releaseInFlight(entry: QueueEntry, requeue: boolean): boolean {
    const key = entryKey(entry);
    inFlightKeys.delete(key);
    if (!requeue || !waiters.has(key) || queuedKeys.has(key)) return false;
    queuedKeys.set(key, entry);
    queue.push(entry);
    return true;
}

/**
 * Pause before retrying a file the backend considers still being written. The backend
 * window is two seconds from the last edit, and part of it has elapsed by the reply.
 */
const DEFERRED_RETRY_MS = 1500;

/** Not a failure: the tile stays in the loading state. */
function deferRetry(entry: QueueEntry) {
    const key = entryKey(entry);
    cancelRetry(key);
    const timer = setTimeout(() => {
        deferred.delete(key);
        if (!waiters.has(key) || queuedKeys.has(key) || inFlightKeys.has(key)) {
            forgetRevisionsWhenIdle();
            return;
        }
        queuedKeys.set(key, entry);
        queue.push(entry);
        pump();
    }, DEFERRED_RETRY_MS);
    deferred.set(key, { entry, timer });
}

function cancelRetry(key: string) {
    clearTimeout(deferred.get(key)?.timer);
    deferred.delete(key);
}

/** Drops paused retries that no consumer waits for once `owner` stops waiting. */
function dropDeferred(unwanted: (entry: QueueEntry) => boolean, owner?: string) {
    for (const [key, { entry }] of deferred) {
        if (unwanted(entry) && dropForOwner(key, owner)) cancelRetry(key);
    }
}

async function runStream(requestId: number, batch: QueueEntry[], size: number, boxHeight: number) {
    const byPath = new Map(batch.map((e) => [e.path, e]));
    const pending = new Map(byPath);
    activeStreams.set(requestId, { size, pending });

    let stall: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const close = (error?: string) => {
        if (closed) return;
        closed = true;
        if (stall) clearTimeout(stall);
        for (const entry of pending.values()) {
            releaseInFlight(entry, false);
            settleFail(entry, error);
        }
        pending.clear();
        activeStreams.delete(requestId);
        pump();
        forgetRevisionsWhenIdle();
    };

    const armStall = (ms: number) => {
        if (stall) clearTimeout(stall);
        stall = setTimeout(() => {
            cancelBatch(requestId);
            close('Thumbnail timeout');
        }, ms);
    };

    try {
        armStall(STREAM_STALL_TIMEOUT);
        await streamThumbnails(
            requestId,
            batch.map(({ path, fileSize, modified }) => ({ path, fileSize, modified })),
            size,
            boxHeight,
            (results, done) => {
                if (!closed) armStall(STREAM_STALL_TIMEOUT);
                let requeued = false;
                for (const r of results) {
                    const entry = byPath.get(r.path);
                    if (!entry) continue;
                    const live = pending.delete(r.path);
                    // Released per result, not at stream end, so a new request does not hang on a delivered entry.
                    if (live) {
                        requeued = releaseInFlight(entry, r.cancelled === true) || requeued;
                    }
                    if (r.cancelled) continue;
                    if (r.deferred) {
                        if (live) deferRetry(entry);
                        continue;
                    }
                    // A late result is still cached; otherwise its blob URL would leak.
                    if (r.success) settleOk(entry, r.data, r.width, r.height);
                    else if (live) settleFail(entry, r.error);
                }
                if (closed) return;
                if (done) close('Thumbnail stream ended without a result');
                else if (requeued) pump();
            }
        );
        if (!closed) armStall(CHANNEL_DRAIN_TIMEOUT);
    } catch (err) {
        close(String(err));
    }
}

/** Removes only waiters of `owner`; the entry stays while other consumers wait for it. */
function dropForOwner(key: string, owner?: string): boolean {
    if (owner !== undefined) {
        const remaining = (waiters.get(key) ?? []).filter((w) => w.owner !== owner);
        if (remaining.length > 0) {
            waiters.set(key, remaining);
            return false;
        }
    }
    waiters.delete(key);
    queuedKeys.delete(key);
    return true;
}

/**
 * Cancels streams with no path that has a live waiter, since a stream cannot be cancelled
 * partially. Cancelled paths that gain a waiter again are requeued.
 */
function cancelIdleStreams() {
    const idle: number[] = [];
    for (const [requestId, stream] of activeStreams) {
        let awaited = false;
        for (const entry of stream.pending.values()) {
            if (waiters.has(entryKey(entry))) {
                awaited = true;
                break;
            }
        }
        if (!awaited) idle.push(requestId);
    }
    cancelBatch(...idle);
}

/**
 * `owner` now wants exactly `wanted` at `size` and drops its requests for other sizes. Without
 * `owner` other sizes are kept for other consumers.
 */
export function reconcileWanted(size: number, wanted: ReadonlySet<string>, owner?: string) {
    const unwanted = (entry: QueueEntry) =>
        entry.size === size ? !wanted.has(entry.path) : owner !== undefined;

    queue = queue.filter((e) => !unwanted(e) || !dropForOwner(entryKey(e), owner));
    for (const stream of activeStreams.values()) {
        for (const entry of stream.pending.values()) {
            if (unwanted(entry)) dropForOwner(entryKey(entry), owner);
        }
    }
    dropDeferred(unwanted, owner);
    cancelIdleStreams();
    forgetRevisionsWhenIdle();
}

/**
 * The file changed on disk. Waiters of the old work are dropped silently, with neither
 * `ready` nor `failed`; the consumer re-requests the file under the new revision.
 */
export function invalidateThumbnails(path: string) {
    revisions.bump(path);
    removeFromThumbnailCache(path);

    queue = queue.filter((e) => {
        if (e.path !== path) return true;
        const key = entryKey(e);
        queuedKeys.delete(key);
        waiters.delete(key);
        return false;
    });
    for (const stream of activeStreams.values()) {
        const entry = stream.pending.get(path);
        if (entry) waiters.delete(entryKey(entry));
    }
    dropDeferred((entry) => entry.path === path);
    cancelIdleStreams();
    forgetRevisionsWhenIdle();
}

/** Without `size` everything is reset; with `size` only entries of that size. */
export function cancelAllThumbnails(size?: number, owner?: string) {
    if (size === undefined) {
        queue = [];
        queuedKeys.clear();
        waiters.clear();
        dropDeferred(() => true);
        cancelIdleStreams();
        forgetRevisionsWhenIdle();
        return;
    }
    queue = queue.filter((e) => {
        if (e.size !== size) return true;
        return !dropForOwner(entryKey(e), owner);
    });
    for (const stream of activeStreams.values()) {
        if (stream.size !== size) continue;
        for (const entry of stream.pending.values()) dropForOwner(entryKey(entry), owner);
    }
    dropDeferred((entry) => entry.size === size, owner);
    cancelIdleStreams();
    forgetRevisionsWhenIdle();
}
