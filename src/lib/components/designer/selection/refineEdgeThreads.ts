import {
    decontaminateTile,
    refineTile,
    type RefineEdgeOptions,
    type RefineTile
} from './refineEdge';

/** Job for one tile; buffers are transferred, not copied. */
export type RefineJob =
    | {
          kind: 'refine';
          tile: RefineTile;
          options: RefineEdgeOptions;
          coverage: Uint8Array;
          guide: Uint8ClampedArray | null;
      }
    | {
          kind: 'decontaminate';
          tile: RefineTile;
          radius: number;
          amount: number;
          coverage: Uint8Array;
          pixels: Uint8ClampedArray;
      };

export type RefineRequest = { id: number; job: RefineJob };
export type RefineReply = { id: number; data: Uint8Array } | { id: number; error: string };

/** Coverage of the tile `core`, or RGBA for color decontamination. */
export function runRefineJob(job: RefineJob): Uint8Array {
    if (job.kind === 'refine') return refineTile(job.coverage, job.guide, job.tile, job.options);
    const rgba = decontaminateTile(job.pixels, job.coverage, job.tile, job.radius, job.amount);
    return new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
}

function transferables(job: RefineJob): Transferable[] {
    const buffers: ArrayBufferLike[] = [job.coverage.buffer];
    if (job.kind === 'refine' && job.guide) buffers.push(job.guide.buffer);
    if (job.kind === 'decontaminate') buffers.push(job.pixels.buffer);
    return buffers.filter((buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer);
}

export interface TilePool {
    /** Jobs are built just before dispatch to bound memory; a new call cancels the previous one. */
    run(
        tiles: readonly RefineTile[],
        prepare: (tile: RefineTile) => RefineJob,
        onResult: (tile: RefineTile, data: Uint8Array) => void
    ): Promise<boolean>;
    dispose(): void;
}

interface Run {
    queue: RefineTile[];
    remaining: number;
    prepare: (tile: RefineTile) => RefineJob;
    onResult: (tile: RefineTile, data: Uint8Array) => void;
    resolve: (done: boolean) => void;
    reject: (error: Error) => void;
}

interface Slot {
    worker: Worker;
    busy: { id: number; run: Run; tile: RefineTile } | null;
}

/** More threads barely speed up the preview; job assembly becomes the bottleneck. */
const MAX_THREADS = 12;

function threadCount(): number {
    const cores = typeof navigator === 'undefined' ? 4 : (navigator.hardwareConcurrency ?? 4);
    return Math.max(1, Math.min(MAX_THREADS, cores - 2));
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/** Worker pool for edge refinement; without `Worker` (jsdom tests) tiles run inline. */
export function createTilePool(size = threadCount()): TilePool {
    if (typeof Worker === 'undefined') return createInlinePool();

    let current: Run | null = null;
    let nextId = 0;
    let disposed = false;
    const slots: Slot[] = [];

    function finish(run: Run, done: boolean): void {
        if (current === run) current = null;
        run.resolve(done);
    }

    function pump(): void {
        for (const slot of slots) {
            const run = current;
            if (slot.busy || !run) continue;
            const tile = run.queue.shift();
            if (!tile) return;
            let job: RefineJob;
            try {
                job = run.prepare(tile);
            } catch (error) {
                current = null;
                run.reject(asError(error));
                return;
            }
            nextId += 1;
            slot.busy = { id: nextId, run, tile };
            const request: RefineRequest = { id: nextId, job };
            try {
                slot.worker.postMessage(request, transferables(job));
            } catch (error) {
                slot.busy = null;
                fail(asError(error));
                return;
            }
        }
    }

    function fail(error: Error): void {
        const run = current;
        current = null;
        run?.reject(error);
    }

    function spawn(): Worker | null {
        try {
            return new Worker(new URL('./refineEdge.worker.ts', import.meta.url), {
                type: 'module'
            });
        } catch {
            return null;
        }
    }

    /**
     * A worker that raised `error` is not trusted to reply again. One failing a job gets a
     * successor, an idle one is dropped: a script that cannot load would otherwise respawn forever.
     */
    function replace(slot: Slot): void {
        const successor = slot.busy ? spawn() : null;
        slot.worker.terminate();
        slot.busy = null;
        if (successor) {
            slot.worker = successor;
            listen(slot);
        } else {
            slots.splice(slots.indexOf(slot), 1);
        }
    }

    function listen(slot: Slot): void {
        slot.worker.onmessage = ({ data }: MessageEvent<RefineReply>) => {
            const busy = slot.busy;
            slot.busy = null;
            if (busy && busy.id === data.id && busy.run === current) {
                if ('error' in data) {
                    fail(new Error(data.error));
                } else {
                    try {
                        busy.run.onResult(busy.tile, data.data);
                        busy.run.remaining -= 1;
                        if (busy.run.remaining === 0) finish(busy.run, true);
                    } catch (error) {
                        fail(asError(error));
                    }
                }
            }
            if (!disposed) pump();
        };
        slot.worker.onerror = (event) => {
            const failed = slot.busy?.run === current;
            replace(slot);
            if (failed) fail(new Error(`Refine edge worker failed: ${event.message}`));
            if (!disposed) pump();
        };
    }

    for (let i = 0; i < size; i++) {
        const worker = spawn();
        if (!worker) break;
        const slot: Slot = { worker, busy: null };
        listen(slot);
        slots.push(slot);
    }
    if (slots.length === 0) return createInlinePool();
    const inline = createInlinePool();

    return {
        run(tiles, prepare, onResult) {
            if (current) finish(current, false);
            if (slots.length === 0) return inline.run(tiles, prepare, onResult);
            return new Promise<boolean>((resolve, reject) => {
                if (disposed) {
                    resolve(false);
                    return;
                }
                const run: Run = {
                    queue: [...tiles],
                    remaining: tiles.length,
                    prepare,
                    onResult,
                    resolve,
                    reject
                };
                if (tiles.length === 0) {
                    resolve(true);
                    return;
                }
                current = run;
                pump();
            });
        },
        dispose() {
            disposed = true;
            if (current) finish(current, false);
            for (const slot of slots) slot.worker.terminate();
        }
    };
}

function createInlinePool(): TilePool {
    return {
        run(tiles, prepare, onResult) {
            for (const tile of tiles) onResult(tile, runRefineJob(prepare(tile)));
            return Promise.resolve(true);
        },
        dispose() {}
    };
}
