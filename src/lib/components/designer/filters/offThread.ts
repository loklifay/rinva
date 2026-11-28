import type { DocumentSize } from '../gradientGeometry';
import type { FilterFrame } from './apply';
import type { Filter } from './types';

export interface FilterJob {
    id: number;
    width: number;
    height: number;
    buffer: ArrayBuffer;
    filter: Filter;
    frame: FilterFrame;
    document: DocumentSize;
}

export type FilterReply = { id: number; buffer: ArrayBuffer } | { id: number; error: string };

let worker: Worker | null = null;
/** Set when the worker cannot be created or has crashed; filters then run on the UI thread. */
let broken = typeof Worker === 'undefined';
let nextId = 0;
const pending = new Map<
    number,
    { resolve(buffer: ArrayBuffer): void; reject(error: Error): void }
>();

function filterWorker(): Worker | null {
    if (broken) return null;
    if (worker) return worker;
    try {
        worker = new Worker(new URL('./filter.worker.ts', import.meta.url), { type: 'module' });
    } catch {
        broken = true;
        return null;
    }
    worker.onmessage = ({ data }: MessageEvent<FilterReply>) => {
        const job = pending.get(data.id);
        pending.delete(data.id);
        if (!job) return;
        if ('buffer' in data) job.resolve(data.buffer);
        else job.reject(new Error(data.error));
    };
    worker.onerror = (event) => {
        broken = true;
        worker?.terminate();
        worker = null;
        const error = new Error(`Filter worker failed: ${event.message}`);
        for (const job of pending.values()) job.reject(error);
        pending.clear();
    };
    return worker;
}

/** Whether a filter worker is available; if not, the caller filters in place. */
export function canFilterOffThread(): boolean {
    return filterWorker() !== null;
}

/** Runs a spatial filter in a worker; the buffer of `image` is transferred and left empty. */
export function filterOffThread(
    image: ImageData,
    filter: Filter,
    frame: FilterFrame,
    document: DocumentSize
): Promise<ImageData> {
    const thread = filterWorker();
    if (!thread) return Promise.reject(new Error('Filter worker is unavailable'));
    const { width, height } = image;
    const buffer = image.data.buffer;
    nextId += 1;
    const id = nextId;
    return new Promise<ArrayBuffer>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        // Svelte proxies from dialog state fail structured cloning.
        const plain = JSON.parse(JSON.stringify(filter)) as Filter;
        const job: FilterJob = {
            id,
            width,
            height,
            buffer,
            filter: plain,
            frame: { x: frame.x, y: frame.y, scale: frame.scale },
            document: { width: document.width, height: document.height }
        };
        thread.postMessage(job, [buffer]);
    }).then((result) => new ImageData(new Uint8ClampedArray(result), width, height));
}
