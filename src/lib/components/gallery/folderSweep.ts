import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import {
    probeImageDimensions,
    volumeHasSeekPenalty,
    warmThumbnails,
    type ThumbSource
} from '#lib/services/tauri/index.js';
import type { ImageEntry } from '#lib/types/index.js';

function thumbSource(image: ImageEntry): ThumbSource {
    return { path: image.path, fileSize: image.size, modified: image.modified };
}

/** Idle time in milliseconds after which warming assumes the user is not competing for the disk. */
const IDLE_DELAY = 3000;
const TICK_INTERVAL = 1000;
/** Pause between dimension chunks so header reads are not continuous. */
const DIMS_CHUNK_PAUSE = 50;

export interface FolderSweepDeps {
    /** Folder files in the current order and filter. */
    images(): ImageEntry[];
    /** Thumbnail side; 0 means unknown, so there is nothing to warm. */
    thumbnailSize(): number;
    /** Maximum tile height as a multiple of its width. */
    boxRatio: number;
    hasPreciseDimensions(path: string): boolean;
    /** Registry epoch, captured before a request and returned with its result. */
    dimensionsEpoch(): number;
    setPreciseDimensions(path: string, width: number, height: number, since: number): void;
    onDimensionsReady(): void;
}

/**
 * Folder-wide thumbnail warming and dimension prefetch; the grid only displays the results.
 */
export interface FolderSweep {
    reset(directory: string): void;
    /**
     * Warming shares decode slots with visible tiles, so user activity aborts it and rewinds the
     * cursor to the chunk start.
     */
    bumpActivity(): void;
    /** Restarts the walk; files with known dimensions are skipped without a request. */
    rescanDimensions(): void;
    start(): void;
    stop(): void;
}

export function createFolderSweep(deps: FolderSweepDeps): FolderSweep {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let lastActivity = Date.now();

    /**
     * List the cursors index. Search, filters and sorting replace it, so a different list restarts
     * both walks from the top: an old cursor would skip files that moved above it.
     */
    let walked: ImageEntry[] | null = null;

    let warmCursor = 0;
    let warmChunkStart = 0;
    let warmChunk: string[] = [];
    let warmDone = false;
    let warmSize = 0;
    let warmBusy = false;
    /** Sent for warming at `warmSize`. A restarted walk skips them without a request. */
    const warmed = new Set<string>();
    /** Smaller on a disk with seek penalty, to stay out of the way of user reads. */
    let warmChunkSize = 32;
    let warmRequestId: number | null = null;

    let dimsCursor = 0;
    let dimsBusy = false;
    let dimsDone = false;
    /** Folder change and stop cancel the backend request, which shares the disk with opens. */
    let dimsRequestId: number | null = null;

    function currentImages(): ImageEntry[] {
        const images = deps.images();
        if (images !== walked) {
            walked = images;
            dimsCursor = 0;
            dimsDone = false;
            warmCursor = 0;
            warmChunkStart = 0;
            warmDone = false;
        }
        return images;
    }

    function bumpActivity(): void {
        lastActivity = Date.now();
        if (warmRequestId === null) return;
        cancelBatch(warmRequestId);
        warmRequestId = null;
        for (const path of warmChunk) warmed.delete(path);
        warmCursor = warmChunkStart;
    }

    /**
     * Prefetches dimensions from headers without decoding, so the layout knows ratios before
     * thumbnails arrive. Runs during scrolling: a header read is far cheaper than a decode.
     */
    function dimsTick(): void {
        if (dimsBusy || stopped) return;
        const images = currentImages();
        if (dimsDone) return;
        const chunkSize = warmChunkSize * 4;
        const chunk: ThumbSource[] = [];
        while (dimsCursor < images.length && chunk.length < chunkSize) {
            const image = images[dimsCursor];
            dimsCursor++;
            if (!deps.hasPreciseDimensions(image.path)) chunk.push(thumbSource(image));
        }
        if (chunk.length === 0) {
            if (dimsCursor >= images.length) dimsDone = true;
            return;
        }

        dimsBusy = true;
        dimsRequestId = nextBatchId();
        const since = deps.dimensionsEpoch();
        probeImageDimensions(dimsRequestId, chunk)
            .then((results) => {
                if (stopped) return;
                for (const result of results) {
                    if (result.width > 0 && result.height > 0) {
                        deps.setPreciseDimensions(result.path, result.width, result.height, since);
                    }
                }
                deps.onDimensionsReady();
            })
            .catch(() => {})
            .finally(() => {
                dimsBusy = false;
                dimsRequestId = null;
                if (!dimsDone && !stopped) setTimeout(dimsTick, DIMS_CHUNK_PAUSE);
            });
    }

    /** Warming stays in the backend: thumbnail bytes go to the cache, not through IPC. */
    function warmTick(): void {
        if (warmBusy || stopped) return;
        if (Date.now() - lastActivity < IDLE_DELAY) return;

        const size = deps.thumbnailSize();
        if (size === 0) return;
        const images = currentImages();
        if (size !== warmSize) {
            warmSize = size;
            warmed.clear();
            warmCursor = 0;
            warmChunkStart = 0;
            warmDone = false;
        }
        if (warmDone) return;

        warmChunkStart = warmCursor;
        const chunk: ThumbSource[] = [];
        while (warmCursor < images.length && chunk.length < warmChunkSize) {
            const image = images[warmCursor];
            warmCursor++;
            if (!warmed.has(image.path)) chunk.push(thumbSource(image));
        }
        if (chunk.length === 0) {
            warmDone = true;
            return;
        }
        warmChunk = chunk.map((source) => source.path);
        for (const path of warmChunk) warmed.add(path);

        warmBusy = true;
        const requestId = nextBatchId();
        warmRequestId = requestId;
        warmThumbnails(requestId, chunk, size, size * deps.boxRatio)
            .catch(() => {})
            .finally(() => {
                warmBusy = false;
                if (warmRequestId === requestId) warmRequestId = null;
            });
    }

    function cancelInFlight(): void {
        if (dimsRequestId !== null) cancelBatch(dimsRequestId);
        if (warmRequestId !== null) cancelBatch(warmRequestId);
        dimsRequestId = null;
        warmRequestId = null;
    }

    return {
        reset(directory: string): void {
            cancelInFlight();
            lastActivity = Date.now();
            walked = null;
            warmed.clear();
            warmCursor = 0;
            warmChunkStart = 0;
            warmDone = false;
            dimsCursor = 0;
            dimsDone = false;
            volumeHasSeekPenalty(directory)
                .then((hasPenalty) => {
                    warmChunkSize = hasPenalty ? 8 : 32;
                })
                .catch(() => {});
        },

        bumpActivity,

        rescanDimensions(): void {
            dimsCursor = 0;
            dimsDone = false;
        },

        start(): void {
            if (timer) return;
            stopped = false;
            timer = setInterval(() => {
                dimsTick();
                warmTick();
            }, TICK_INTERVAL);
        },

        stop(): void {
            stopped = true;
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
            cancelInFlight();
        }
    };
}
