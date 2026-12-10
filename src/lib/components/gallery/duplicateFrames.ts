import { cycleIndex } from './duplicatesViewer';

/** Backend reads at once. */
const MAX_PARALLEL_READS = 2;

interface Entry<F> {
    path: string;
    promise: Promise<F | null>;
    resolve: (frame: F | null) => void;
    /** Set once the backend read starts. */
    requestId: number | null;
    released: boolean;
}

export interface FrameSource<R, F> {
    read: (path: string, requestId: number) => Promise<R>;
    /** Runs only for a frame still wanted. */
    decode: (path: string, read: R) => Promise<F | null>;
    nextId: () => number;
    cancel: (requestId: number) => void;
    onError: (path: string, error: unknown) => void;
}

/**
 * Frames of the duplicates viewer by path. A released frame is cancelled, and a late reply is
 * discarded before the browser decodes it.
 */
export function createFrameLoader<R, F>(source: FrameSource<R, F>) {
    const entries = new Map<string, Entry<F>>();
    const queue: Entry<F>[] = [];
    let running = 0;

    function pump() {
        while (running < MAX_PARALLEL_READS && queue.length > 0) {
            const entry = queue.shift();
            if (entry) start(entry);
        }
    }

    async function start(entry: Entry<F>) {
        running++;
        const requestId = source.nextId();
        entry.requestId = requestId;
        let frame: F | null = null;
        try {
            const read = await source.read(entry.path, requestId);
            if (!entry.released) frame = await source.decode(entry.path, read);
        } catch (e) {
            if (!entry.released) source.onError(entry.path, e);
        } finally {
            entry.requestId = null;
            running--;
            entry.resolve(entry.released ? null : frame);
            pump();
        }
    }

    function release(entry: Entry<F>) {
        entry.released = true;
        entries.delete(entry.path);
        const queued = queue.indexOf(entry);
        if (queued >= 0) {
            queue.splice(queued, 1);
            entry.resolve(null);
        } else if (entry.requestId !== null) {
            source.cancel(entry.requestId);
        }
    }

    return {
        /** `urgent` puts a frame someone waits for ahead of warming. */
        request(path: string, urgent = false): Promise<F | null> {
            const existing = entries.get(path);
            if (existing) {
                const queued = queue.indexOf(existing);
                if (urgent && queued > 0) {
                    queue.splice(queued, 1);
                    queue.unshift(existing);
                }
                return existing.promise;
            }
            let resolve: (frame: F | null) => void = () => {};
            const promise = new Promise<F | null>((done) => (resolve = done));
            const entry: Entry<F> = { path, promise, resolve, requestId: null, released: false };
            entries.set(path, entry);
            if (urgent) queue.unshift(entry);
            else queue.push(entry);
            pump();
            return promise;
        },

        /** Releases every frame outside `paths`. */
        retain(paths: ReadonlySet<string>) {
            for (const entry of [...entries.values()]) {
                if (!paths.has(entry.path)) release(entry);
            }
        },

        dispose() {
            for (const entry of [...entries.values()]) release(entry);
        }
    };
}

interface GroupOf {
    images: readonly { path: string; isBest?: boolean }[];
}

/**
 * Frames worth holding, most wanted first: the shown copy, the group's best copy, the copies
 * either side of it, and the first two copies of the neighbouring groups.
 */
export function warmPaths(groups: readonly GroupOf[], groupIndex: number, imageIndex: number) {
    const paths: string[] = [];
    const add = (path: string | undefined) => {
        if (path !== undefined && !paths.includes(path)) paths.push(path);
    };
    const group = groups[groupIndex];
    if (group) {
        const count = group.images.length;
        add(group.images[imageIndex]?.path);
        add((group.images.find((img) => img.isBest) ?? group.images[0])?.path);
        add(group.images[cycleIndex(imageIndex, 1, count)]?.path);
        add(group.images[cycleIndex(imageIndex, -1, count)]?.path);
    }
    for (const offset of [1, -1]) {
        for (const img of groups[groupIndex + offset]?.images.slice(0, 2) ?? []) add(img.path);
    }
    return paths;
}
