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
    /** Call when files were added to the folder. */
    resume(): void;
    /** Restarts the walk; files with known dimensions are skipped without a request. */
    rescanDimensions(): void;
    start(): void;
    stop(): void;
}

export function createFolderSweep(deps: FolderSweepDeps): FolderSweep {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let lastActivity = Date.now();

    let warmCursor = 0;
    let warmChunkStart = 0;
    let warmDone = false;
    let warmSize = 0;
    let warmBusy = false;
    /** Smaller on a disk with seek penalty, to stay out of the way of user reads. */
    let warmChunkSize = 32;
    let warmRequestId: number | null = null;

    let dimsCursor = 0;
    let dimsBusy = false;
    let dimsDone = false;
    /** Folder change and stop cancel the backend request, which shares the disk with opens. */
    let dimsRequestId: number | null = null;

    function bumpActivity(): void {
        lastActivity = Date.now();
        if (warmRequestId === null) return;
        cancelBatch(warmRequestId);
        warmRequestId = null;
        warmCursor = warmChunkStart;
    }

    /**
     * Prefetches dimensions from headers without decoding, so the layout knows ratios before
     * thumbnails arrive. Runs during scrolling: a header read is far cheaper than a decode.
     */
    function dimsTick(): void {
        if (dimsBusy || dimsDone || stopped) return;

        const images = deps.images();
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
        if (size !== warmSize) {
            warmSize = size;
            warmCursor = 0;
            warmChunkStart = 0;
            warmDone = false;
        }
        if (warmDone) return;

        const chunk = deps
            .images()
            .slice(warmCursor, warmCursor + warmChunkSize)
            .map(thumbSource);
        if (chunk.length === 0) {
            warmDone = true;
            return;
        }
        warmChunkStart = warmCursor;
        warmCursor += chunk.length;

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

        resume(): void {
            const count = deps.images().length;
            if (count === 0) return;
            if (dimsDone && dimsCursor < count) dimsDone = false;
            if (warmDone && warmCursor < count) warmDone = false;
        },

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
