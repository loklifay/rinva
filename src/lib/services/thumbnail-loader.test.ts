import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { ThumbnailResult } from '#lib/types/index.js';
import type { ThumbSource } from '#lib/services/tauri/index.js';
import type { ThumbRequest } from './thumbnail-loader';

type OnResults = (results: ThumbnailResult[], done: boolean) => void;

const stream =
    vi.fn<
        (
            requestId: number,
            entries: ThumbSource[],
            w: number,
            h: number,
            onResults: OnResults
        ) => Promise<void>
    >();
const cancelBatches = vi.fn<(ids: number[]) => Promise<void>>();

vi.mock('#lib/services/tauri/index.js', () => ({
    streamThumbnails: (
        requestId: number,
        entries: ThumbSource[],
        w: number,
        h: number,
        onResults: OnResults
    ) => stream(requestId, entries, w, h, onResults),
    cancelBatches: (ids: number[]) => cancelBatches(ids)
}));

function cancelledIds(): number[] {
    return cancelBatches.mock.calls.flatMap(([ids]) => ids);
}

function hit(path: string): ThumbnailResult {
    return { path, success: true, data: `url:${path}`, width: 10, height: 10 };
}

function request(path: string, priority = 0): ThumbRequest {
    return { path, fileSize: 100, modified: 200, priority };
}

function pathsOf(entries: ThumbSource[]): string[] {
    return entries.map((e) => e.path);
}

// Queue state lives in the module, so each test gets a fresh instance.
type Loader = typeof import('./thumbnail-loader');
let loader: Loader;

beforeEach(async () => {
    vi.resetModules();
    stream.mockReset();
    stream.mockResolvedValue(undefined);
    cancelBatches.mockReset();
    cancelBatches.mockResolvedValue(undefined);
    const cache = await import('./thumbnail-cache');
    cache.clearThumbnailCache();
    loader = await import('./thumbnail-loader');
});

afterEach(() => {
    vi.useRealTimers();
});

async function settle(rounds = 6) {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function respondWith(results: (path: string) => ThumbnailResult) {
    stream.mockImplementation(async (_id, entries, _w, _h, onResults) => {
        onResults(
            entries.map((e) => results(e.path)),
            true
        );
    });
}

describe('thumbnail sources', () => {
    it('a stream result is delivered to the waiter', async () => {
        respondWith(hit);
        const ready = vi.fn();

        loader.requestThumbnails([request('a.png')], 128, ready);
        await settle();

        expect(ready).toHaveBeenCalledWith(
            expect.objectContaining({ path: 'a.png', size: 128, url: 'url:a.png' })
        );
    });

    it('listing data goes to the backend together with the path', async () => {
        respondWith(hit);

        loader.requestThumbnails(
            [{ path: 'b.png', fileSize: 4096, modified: 1700000000, priority: 0 }],
            128,
            vi.fn()
        );
        await settle();

        expect(stream).toHaveBeenCalledWith(
            expect.any(Number),
            [{ path: 'b.png', fileSize: 4096, modified: 1700000000 }],
            128,
            128,
            expect.any(Function)
        );
    });

    it('a second request for the same path is served from the cache, bypassing the backend', async () => {
        respondWith(hit);
        loader.requestThumbnails([request('c.png')], 128, vi.fn());
        await settle();
        stream.mockClear();

        const ready = vi.fn();
        loader.requestThumbnails([request('c.png')], 128, ready);

        expect(ready).toHaveBeenCalledWith(
            expect.objectContaining({ path: 'c.png', url: 'url:c.png' })
        );
        expect(stream).not.toHaveBeenCalled();
    });

    it('a backend failure reaches the consumer as failed', async () => {
        respondWith((path) => ({ path, data: '', success: false, error: 'corrupt file' }));
        const ready = vi.fn();
        const failed = vi.fn();

        loader.requestThumbnails([request('d.png')], 128, ready, failed);
        await settle();

        expect(ready).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledWith('d.png', 'corrupt file');
    });

    it('a path skipped by the backend does not leave the tile loading forever', async () => {
        stream.mockImplementation(async (_id, _entries, _w, _h, onResults) => {
            onResults([], true);
        });
        const failed = vi.fn();

        loader.requestThumbnails([request('e.png')], 128, vi.fn(), failed);
        await settle();

        expect(failed).toHaveBeenCalledWith('e.png', 'Thumbnail stream ended without a result');
    });

    it('a result that arrives after the command returned is still delivered', async () => {
        let emit: OnResults = () => {};
        stream.mockImplementation(async (_id, _entries, _w, _h, onResults) => {
            emit = onResults;
        });

        const ready = vi.fn();
        const failed = vi.fn();
        loader.requestThumbnails([request('e2.png')], 128, ready, failed);
        await settle();

        expect(failed).not.toHaveBeenCalled();

        emit([hit('e2.png')], true);
        expect(ready).toHaveBeenCalledWith(expect.objectContaining({ path: 'e2.png' }));
    });

    it('a silent channel closes the stream on the short deadline, not on the idle watchdog', async () => {
        vi.useFakeTimers();
        stream.mockResolvedValue(undefined);
        const failed = vi.fn();

        loader.requestThumbnails([request('e3.png')], 128, vi.fn(), failed);
        await vi.advanceTimersByTimeAsync(0);

        expect(failed).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(3000);
        expect(failed).toHaveBeenCalledWith('e3.png', 'Thumbnail timeout');
    });

    it('a path dropped by cancellation returns to the queue, not to failure', async () => {
        let call = 0;
        stream.mockImplementation(async (_id, entries, _w, _h, onResults) => {
            call++;
            const cancelled = call === 1;
            onResults(
                entries.map((e) =>
                    cancelled
                        ? { path: e.path, data: '', success: false, cancelled: true }
                        : hit(e.path)
                ),
                true
            );
        });

        const ready = vi.fn();
        const failed = vi.fn();
        loader.requestThumbnails([request('e4.png')], 128, ready, failed);
        await settle();

        expect(failed).not.toHaveBeenCalled();
        expect(stream).toHaveBeenCalledTimes(2);
        expect(ready).toHaveBeenCalledWith(expect.objectContaining({ path: 'e4.png' }));
    });

    it('a path deferred by the backend is requested again after a pause', async () => {
        vi.useFakeTimers();
        let call = 0;
        stream.mockImplementation(async (_id, entries, _w, _h, onResults) => {
            call++;
            const deferred = call === 1;
            onResults(
                entries.map((e) =>
                    deferred
                        ? { path: e.path, data: '', success: false, deferred: true }
                        : hit(e.path)
                ),
                true
            );
        });

        const ready = vi.fn();
        const failed = vi.fn();
        loader.requestThumbnails([request('e5.png')], 128, ready, failed);
        await vi.advanceTimersByTimeAsync(1000);

        expect(stream).toHaveBeenCalledTimes(1);
        expect(ready).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(500);

        expect(failed).not.toHaveBeenCalled();
        expect(stream).toHaveBeenCalledTimes(2);
        expect(ready).toHaveBeenCalledWith(expect.objectContaining({ path: 'e5.png' }));
    });

    it.each([
        ['reconciling without it', () => loader.reconcileWanted(128, new Set(), 'grid'), 1],
        ['cancelling its size', () => loader.cancelAllThumbnails(128, 'grid'), 1],
        ['a change of the file', () => loader.invalidateThumbnails('e7.png'), 1],
        ['cancelling another consumer', () => loader.cancelAllThumbnails(128, 'strip'), 2]
    ])('after %s a deferred path gets %i stream requests', async (_way, drop, requests) => {
        vi.useFakeTimers();
        respondWith((path) => ({ path, data: '', success: false, deferred: true }));
        loader.requestThumbnails([request('e7.png')], 128, vi.fn(), vi.fn(), 'grid');
        await vi.advanceTimersByTimeAsync(1000);

        drop();
        await vi.advanceTimersByTimeAsync(1000);

        expect(stream).toHaveBeenCalledTimes(requests);
    });

    it('a result that arrives late for stream closing goes into the cache', async () => {
        vi.useFakeTimers();
        let emit: OnResults = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>(() => {
                    emit = onResults;
                })
        );

        loader.requestThumbnails([request('e6.png')], 128, vi.fn(), vi.fn());
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(15000);

        emit([hit('e6.png')], true);
        stream.mockClear();

        const ready = vi.fn();
        loader.requestThumbnails([request('e6.png')], 128, ready);

        expect(ready).toHaveBeenCalledWith(expect.objectContaining({ url: 'url:e6.png' }));
        expect(stream).not.toHaveBeenCalled();
    });

    it('after the stream closes the same path is requested again', async () => {
        vi.useFakeTimers();
        stream.mockReturnValue(new Promise<void>(() => {}));

        loader.requestThumbnails([request('e5.png')], 128, vi.fn(), vi.fn());
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(15000);
        stream.mockClear();

        loader.requestThumbnails([request('e5.png')], 128, vi.fn(), vi.fn());
        await vi.advanceTimersByTimeAsync(0);

        expect(stream).toHaveBeenCalledTimes(1);
    });

    it('batches arrive as they become ready, not in one chunk at the end', async () => {
        let emit: OnResults = () => {};
        let finish: () => void = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>((resolve) => {
                    emit = onResults;
                    finish = resolve;
                })
        );

        const ready = vi.fn();
        loader.requestThumbnails([request('f1.png'), request('f2.png')], 128, ready);
        await settle();

        emit([hit('f1.png')], false);
        expect(ready).toHaveBeenCalledTimes(1);

        emit([hit('f2.png')], true);
        expect(ready).toHaveBeenCalledTimes(2);

        finish();
        await settle();
    });
});

describe('deduplication', () => {
    it('a second request for the same key does not cause a second backend call', async () => {
        let emit: OnResults = () => {};
        let finish: () => void = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>((resolve) => {
                    emit = onResults;
                    finish = resolve;
                })
        );

        const first = vi.fn();
        const second = vi.fn();
        loader.requestThumbnails([request('g.png')], 128, first);
        loader.requestThumbnails([request('g.png')], 128, second);

        expect(stream).toHaveBeenCalledTimes(1);

        emit([hit('g.png')], true);
        finish();
        await settle();

        expect(first).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledTimes(1);
    });

    it('a request for a path already delivered by an unclosed stream is served from the cache', async () => {
        let emit: OnResults = () => {};
        let finish: () => void = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>((resolve) => {
                    emit = onResults;
                    finish = resolve;
                })
        );

        loader.requestThumbnails([request('k1.png'), request('k2.png')], 128, vi.fn());
        await settle();
        emit([hit('k1.png')], false);

        const late = vi.fn();
        loader.requestThumbnails([request('k1.png')], 128, late);

        expect(late).toHaveBeenCalledWith(expect.objectContaining({ url: 'url:k1.png' }));
        expect(stream).toHaveBeenCalledTimes(1);

        emit([hit('k2.png')], true);
        finish();
        await settle();
    });

    it('a response started before the file changed does not override the new version', async () => {
        const emits: OnResults[] = [];
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>(() => {
                    emits.push(onResults);
                })
        );
        const stale = vi.fn();
        const fresh = vi.fn();

        loader.requestThumbnails([request('v.png')], 128, stale);
        await settle();
        loader.invalidateThumbnails('v.png');
        loader.requestThumbnails([request('v.png')], 128, fresh);
        await settle();

        expect(stream).toHaveBeenCalledTimes(2);

        emits[0]([{ ...hit('v.png'), data: 'url:old' }], true);
        expect(stale).not.toHaveBeenCalled();
        expect(fresh).not.toHaveBeenCalled();

        emits[1]([{ ...hit('v.png'), data: 'url:new' }], true);
        expect(fresh).toHaveBeenCalledWith(expect.objectContaining({ url: 'url:new' }));

        const cached = vi.fn();
        loader.requestThumbnails([request('v.png')], 128, cached);
        expect(cached).toHaveBeenCalledWith(expect.objectContaining({ url: 'url:new' }));
    });

    it('a response about the previous content after idling does not enter the cache', async () => {
        vi.useFakeTimers();
        let emit: OnResults = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>(() => {
                    emit = onResults;
                })
        );

        loader.requestThumbnails([request('u.png')], 128, vi.fn(), vi.fn());
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(15000);
        loader.invalidateThumbnails('u.png');
        emit([{ ...hit('u.png'), data: 'url:old' }], true);
        stream.mockClear();

        loader.requestThumbnails([request('u.png')], 128, vi.fn(), vi.fn());
        await vi.advanceTimersByTimeAsync(0);

        expect(stream).toHaveBeenCalledTimes(1);
    });

    it('a file change abandons a stream left without waiters', async () => {
        stream.mockReturnValue(new Promise<void>(() => {}));
        const ready = vi.fn();

        loader.requestThumbnails([request('w.png')], 128, ready);
        await settle();
        loader.invalidateThumbnails('w.png');

        expect(cancelledIds()).toHaveLength(1);
    });

    it('repeated requests from one recipient produce one delivery', async () => {
        let emit: OnResults = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>(() => {
                    emit = onResults;
                })
        );
        const ready = vi.fn();
        const failed = vi.fn();
        const other = vi.fn();

        for (let i = 0; i < 100; i++) {
            loader.requestThumbnails([request('x.png')], 128, ready, failed, 'grid');
        }
        loader.requestThumbnails([request('x.png')], 128, other, undefined, 'grid');
        await settle();
        emit([hit('x.png')], true);

        expect(ready).toHaveBeenCalledTimes(1);
        expect(other).toHaveBeenCalledTimes(1);
    });

    it('the same path at different sizes makes different requests', async () => {
        respondWith(hit);

        loader.requestThumbnails([request('h.png')], 128, vi.fn());
        loader.requestThumbnails([request('h.png')], 256, vi.fn());

        expect(stream).toHaveBeenCalledTimes(2);
        expect(stream.mock.calls[0][2]).toBe(128);
        expect(stream.mock.calls[1][2]).toBe(256);
    });
});

describe('cancellation and reconciling with the visible window', () => {
    it('cancelling one consumer does not remove the waiters of another', async () => {
        respondWith(hit);

        const strip = vi.fn();
        const grid = vi.fn();
        loader.requestThumbnails([request('i.png')], 128, strip, undefined, 'strip');
        loader.requestThumbnails([request('i.png')], 128, grid, undefined, 'grid');

        loader.cancelAllThumbnails(128, 'strip');
        await settle();

        expect(grid).toHaveBeenCalledWith(expect.objectContaining({ path: 'i.png' }));
    });

    it('a full reset removes the waiters of all consumers', async () => {
        let emit: OnResults = () => {};
        let finish: () => void = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>((resolve) => {
                    emit = onResults;
                    finish = resolve;
                })
        );

        const ready = vi.fn();
        loader.requestThumbnails([request('j.png')], 128, ready);
        loader.cancelAllThumbnails();

        emit([hit('j.png')], true);
        finish();
        await settle();

        expect(ready).not.toHaveBeenCalled();
    });

    it('a full reset also abandons an in-flight stream on the backend', async () => {
        stream.mockImplementation((_id) => new Promise<void>(() => {}));

        loader.requestThumbnails([request('m.png')], 128, vi.fn());
        await settle();
        const requestId = stream.mock.calls[0][0];

        loader.cancelAllThumbnails();

        expect(cancelledIds()).toEqual([requestId]);
    });

    it('reconciling abandons a stream that moved entirely off screen and spares a partly needed one', async () => {
        stream.mockImplementation((_id) => new Promise<void>(() => {}));

        const paths = Array.from({ length: 24 }, (_, i) => `n${i}.png`);
        loader.requestThumbnails(
            paths.map((path, i) => request(path, i)),
            128,
            vi.fn(),
            undefined,
            'grid'
        );
        await settle();

        expect(stream).toHaveBeenCalledTimes(2);
        const [firstId, secondId] = stream.mock.calls.map(([id]) => id);

        // One path of the second stream is visible; the first stream is entirely off screen.
        loader.reconcileWanted(128, new Set([paths[12]]), 'grid');

        expect(cancelledIds()).toEqual([firstId]);
        expect(cancelledIds()).not.toContain(secondId);
    });

    it('reconciling at a new size drops the previous size of the owner, not of other consumers', async () => {
        const emits: OnResults[] = [];
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>(() => {
                    emits.push(onResults);
                })
        );

        const grid = vi.fn();
        const strip = vi.fn();
        loader.requestThumbnails([request('s.png')], 256, grid, undefined, 'grid', 768);
        loader.requestThumbnails([request('s.png')], 256, strip, undefined, 'strip');
        loader.requestThumbnails([request('s.png')], 512, grid, undefined, 'grid', 1536);
        await settle();
        loader.reconcileWanted(512, new Set(['s.png']), 'grid');

        expect(emits).toHaveLength(3);
        emits[2]([{ ...hit('s.png'), data: 'url:512' }], true);
        emits[0]([{ ...hit('s.png'), data: 'url:256' }], true);
        emits[1]([{ ...hit('s.png'), data: 'url:strip' }], true);
        await settle();

        expect(grid.mock.calls.map(([delivery]) => delivery.url)).toEqual(['url:512']);
        expect(strip).toHaveBeenCalledWith(expect.objectContaining({ url: 'url:strip' }));
    });

    it('a stream that went silent is abandoned on the backend together with releasing tiles', async () => {
        vi.useFakeTimers();
        stream.mockImplementation((_id) => new Promise<void>(() => {}));

        const failed = vi.fn();
        loader.requestThumbnails([request('o.png')], 128, vi.fn(), failed);
        await vi.advanceTimersByTimeAsync(0);
        const requestId = stream.mock.calls[0][0];

        await vi.advanceTimersByTimeAsync(15000);

        expect(cancelledIds()).toEqual([requestId]);
        expect(failed).toHaveBeenCalledWith('o.png', 'Thumbnail timeout');
    });

    it('reconciling with the visible window drops from the queue what moved off screen', async () => {
        // Three streams of twelve start at once (MAX_STREAMS * STREAM_SIZE); the other four
        // wait in the queue and are dropped by the reconcile.
        const paths = Array.from({ length: 40 }, (_, i) => `p${i}.png`);
        const visible = paths.slice(0, 36);

        const pending: Array<() => void> = [];
        stream.mockImplementation(
            (_id, entries, _w, _h, onResults) =>
                new Promise<void>((resolve) => {
                    pending.push(() => {
                        onResults(
                            entries.map((e) => hit(e.path)),
                            true
                        );
                        resolve();
                    });
                })
        );

        const ready = vi.fn();
        const failed = vi.fn();
        loader.requestThumbnails(
            paths.map((path, i) => request(path, i)),
            128,
            ready,
            failed,
            'grid'
        );
        await settle();

        expect(stream).toHaveBeenCalledTimes(3);

        loader.reconcileWanted(128, new Set(visible), 'grid');
        while (pending.length > 0) {
            pending.shift()?.();
            await settle();
        }

        expect(stream).toHaveBeenCalledTimes(3);
        expect(ready).toHaveBeenCalledTimes(36);
        expect(failed).not.toHaveBeenCalled();
    });
});

describe('streams and priority', () => {
    it('the queue is split into streams and walked by priority', async () => {
        const paths = Array.from({ length: 24 }, (_, i) => `q${i}.png`);
        respondWith(hit);

        // Priority is the reverse of path order, so streams must start from the end of the list.
        loader.requestThumbnails(
            paths.map((path, i) => request(path, paths.length - i)),
            128,
            vi.fn()
        );
        await settle(12);

        expect(stream).toHaveBeenCalledTimes(2);
        expect(pathsOf(stream.mock.calls[0][1])).toEqual(paths.slice(12).reverse());
        expect(pathsOf(stream.mock.calls[1][1])).toEqual(paths.slice(0, 12).reverse());
    });

    it('no more than three streams run at once', async () => {
        const paths = Array.from({ length: 60 }, (_, i) => `r${i}.png`);

        let running = 0;
        let peak = 0;
        const pending: Array<() => void> = [];
        stream.mockImplementation((_id, entries, _w, _h, onResults) => {
            running++;
            peak = Math.max(peak, running);
            return new Promise<void>((resolve) => {
                pending.push(() => {
                    running--;
                    onResults(
                        entries.map((e) => hit(e.path)),
                        true
                    );
                    resolve();
                });
            });
        });

        loader.requestThumbnails(
            paths.map((path, i) => request(path, i)),
            128,
            vi.fn()
        );
        await settle();

        expect(peak).toBe(3);

        while (pending.length > 0) {
            pending.shift()?.();
            await settle();
        }
        expect(stream).toHaveBeenCalledTimes(5);
    });

    it('a stream that went silent does not hold tiles longer than the idle watchdog', async () => {
        vi.useFakeTimers();
        stream.mockReturnValue(new Promise<void>(() => {}));

        const failed = vi.fn();
        loader.requestThumbnails([request('s.png')], 128, vi.fn(), failed);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(15000);

        expect(failed).toHaveBeenCalledTimes(1);
        expect(failed.mock.calls[0][0]).toBe('s.png');
    });

    it('the idle watchdog restarts on every batch', async () => {
        vi.useFakeTimers();
        let emit: OnResults = () => {};
        stream.mockImplementation(
            (_id, _entries, _w, _h, onResults) =>
                new Promise<void>(() => {
                    emit = onResults;
                })
        );

        const ready = vi.fn();
        const failed = vi.fn();
        loader.requestThumbnails([request('t1.png'), request('t2.png')], 128, ready, failed);
        await vi.advanceTimersByTimeAsync(0);

        await vi.advanceTimersByTimeAsync(10000);
        emit([hit('t1.png')], false);
        await vi.advanceTimersByTimeAsync(10000);

        expect(ready).toHaveBeenCalledTimes(1);
        expect(failed).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        expect(failed).toHaveBeenCalledWith('t2.png', 'Thumbnail timeout');
    });
});
