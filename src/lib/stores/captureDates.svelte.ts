import { untrack } from 'svelte';
import { logError } from '#lib/services/diagnostics.js';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { getCaptureDatesBatch } from '#lib/services/tauri/index.js';

/** Paths per call, so the grid fills in chunks rather than only at the end of the pass. */
const BATCH_SIZE = 200;

/** Who needs the folder's dates: the gallery date filter or the sort by capture date. */
export type CaptureDateUser = 'filter' | 'sort';

/**
 * Capture dates of the open folder, read only while some user needs them and kept until the
 * folder changes. The map is not reactive, `revision` signals updates.
 */
function createCaptureDatesStore() {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- the update signal is `revision`, not the map
    const entries = new Map<string, number | null>();
    let revision = $state(0);
    let directory: string | null = null;
    let latestPaths: string[] = [];
    let generation = 0;
    let running = false;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal pass state, never in markup
    const users = new Set<CaptureDateUser>();
    let requestId: number | null = null;

    /** Paths whose date may be outdated; a late reply for them is discarded. */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal pass state, never in markup
    const stale = new Set<string>();
    let inFlight: readonly string[] = [];

    function bumpRevision() {
        revision = untrack(() => revision) + 1;
    }

    /** An abandoned chunk is read again later; its paths were already removed from `stale`. */
    function requeueInFlight() {
        inFlight.forEach((path) => stale.add(path));
        inFlight = [];
    }

    function halt() {
        generation += 1;
        running = false;
        requeueInFlight();
        if (requestId !== null) cancelBatch(requestId);
        requestId = null;
    }

    async function readChunk(chunk: string[], current: number) {
        chunk.forEach((path) => stale.delete(path));
        inFlight = chunk;
        const id = nextBatchId();
        requestId = id;
        let dates: (string | null)[];
        try {
            dates = await getCaptureDatesBatch(id, chunk);
        } finally {
            if (requestId === id) requestId = null;
        }
        if (current !== generation) return;
        inFlight = [];
        chunk.forEach((path, index) => {
            if (stale.has(path)) return;
            const taken = dates[index];
            const stamp = taken ? new Date(taken).getTime() : NaN;
            entries.set(path, Number.isNaN(stamp) ? null : stamp);
        });
        bumpRevision();
    }

    /** The queue is built once per pass, not per chunk, to keep the pass linear. */
    async function run(current: number) {
        running = true;
        try {
            for (;;) {
                const pending = latestPaths.filter((path) => !entries.has(path) || stale.has(path));
                if (pending.length === 0) return;
                for (let at = 0; at < pending.length; at += BATCH_SIZE) {
                    await readChunk(pending.slice(at, at + BATCH_SIZE), current);
                    if (current !== generation) return;
                }
            }
        } catch (e) {
            logError('Failed to read capture dates', e);
            if (current === generation) requeueInFlight();
        } finally {
            if (current === generation) running = false;
        }
    }

    return {
        get revision(): number {
            return revision;
        },

        /** Milliseconds; `null` when EXIF has no date; `undefined` when not read yet. */
        of(path: string): number | null | undefined {
            return entries.get(path);
        },

        /** A running pass picks up paths that arrive later from the listing. */
        load(
            user: CaptureDateUser,
            nextDirectory: string | null,
            images: readonly { path: string }[]
        ) {
            if (!nextDirectory) return;
            if (nextDirectory !== directory) {
                halt();
                entries.clear();
                stale.clear();
                directory = nextDirectory;
                bumpRevision();
            }
            users.add(user);
            latestPaths = images.map((image) => image.path);
            if (!running) void run(generation);
        },

        /**
         * Restarts the pass at once: a rewrite with the same size and mtime does not
         * trigger a new `load`.
         */
        invalidate(path: string) {
            if (!entries.has(path) && !inFlight.includes(path)) return;
            stale.add(path);
            if (users.size > 0 && !running) void run(generation);
        },

        /** Files that left the folder. A new file under one of the names is read as unknown. */
        forget(paths: Iterable<string>) {
            const reading = new Set(inFlight);
            for (const path of paths) {
                entries.delete(path);
                if (reading.has(path)) stale.add(path);
            }
        },

        /** The pass stops once no user needs it. Read dates are kept. */
        stop(user: CaptureDateUser) {
            if (!users.delete(user) || users.size > 0) return;
            halt();
        }
    };
}

export const captureDatesStore = createCaptureDatesStore();
