import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushSync } from 'svelte';

vi.mock('#lib/services/tauri/index.js', () => ({
    getMarks: vi.fn().mockResolvedValue({ rating: 0, label: null }),
    getMarksBatch: vi.fn().mockResolvedValue([]),
    setMark: vi.fn().mockResolvedValue(undefined),
    NO_MARKS: { rating: 0, label: null }
}));

vi.mock('#lib/services/batch-cancel.js', () => ({
    cancelBatch: vi.fn(),
    nextBatchId: vi.fn(() => 1)
}));

vi.mock('./toast.svelte', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: vi.fn((cb: (v: unknown) => void) => {
            cb((k: string) => k);
            return () => {};
        })
    }
}));

// Static import: `vi.resetModules()` would load a second Svelte runtime, and the test's
// `$effect` would silently miss store writes.
import { marksStore } from './marks.svelte';
import { getMarks, getMarksBatch, setMark, type Marks } from '#lib/services/tauri/index.js';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';

/** An IPC reply the test settles manually. */
function pending<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

describe('marksStore', () => {
    beforeEach(() => {
        // Background chunk signals are coalesced per frame, and Node has no frames.
        vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
        vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) =>
            clearTimeout(id)
        );
        marksStore.reset();
        vi.mocked(getMarksBatch).mockReset().mockResolvedValue([]);
        vi.mocked(setMark).mockReset().mockResolvedValue(undefined);
    });

    describe('rating change counter', () => {
        it('increments on reset', () => {
            const before = marksStore.ratingRevision;

            marksStore.reset();

            expect(marksStore.ratingRevision).toBe(before + 1);
        });

        it('does not increment on labels or read empty ratings', async () => {
            vi.mocked(getMarksBatch).mockResolvedValue([
                { rating: 0, label: 'Red' },
                { rating: 0, label: null }
            ]);
            const before = marksStore.ratingRevision;

            await marksStore.loadDirectory('C:\\dir', [
                { path: 'C:\\dir\\a.jpg' },
                { path: 'C:\\dir\\b.jpg' }
            ]);
            await marksStore.setLabel('C:\\dir\\b.jpg', 'Blue');
            await new Promise((settled) => setTimeout(settled, 0));

            expect(marksStore.of('C:\\dir\\b.jpg').label).toBe('Blue');
            expect(marksStore.ratingRevision).toBe(before);
        });

        it('a manual rating increments it immediately, read chunks once per frame', async () => {
            const paths = Array.from({ length: 450 }, (_, i) => ({ path: `C:\\dir\\${i}.jpg` }));
            vi.mocked(getMarksBatch).mockImplementation(async (_id, chunk) =>
                chunk.map(() => ({ rating: 2, label: null }))
            );
            const before = marksStore.ratingRevision;

            await marksStore.loadDirectory('C:\\dir', paths);
            expect(marksStore.ratingRevision).toBe(before);
            await new Promise((settled) => setTimeout(settled, 0));
            expect(marksStore.ratingRevision).toBe(before + 1);

            void marksStore.setRating('C:\\dir\\0.jpg', 5);
            expect(marksStore.ratingRevision).toBe(before + 2);
        });

        it('does not subscribe the calling effect to its own write', () => {
            let directory = $state<string | null>(null);
            let runs = 0;

            const stop = $effect.root(() => {
                $effect(() => {
                    void directory;
                    runs += 1;
                    marksStore.reset();
                });
            });

            flushSync();
            expect(runs).toBe(1);

            directory = 'C:\\other';
            flushSync();
            expect(runs).toBe(2);

            stop();
        });
    });

    describe('loadDirectory', () => {
        it('reads the remaining paths that streamed in after a folder change', async () => {
            vi.mocked(getMarksBatch).mockResolvedValue([{ rating: 3, label: null }]);

            await marksStore.loadDirectory('C:\\dir', []);
            await marksStore.loadDirectory('C:\\dir', [{ path: 'C:\\dir\\a.jpg' }]);

            expect(getMarksBatch).toHaveBeenCalledWith(expect.any(Number), ['C:\\dir\\a.jpg']);
            expect(marksStore.of('C:\\dir\\a.jpg').rating).toBe(3);
        });

        it('does not re-read paths that were already read', async () => {
            vi.mocked(getMarksBatch).mockResolvedValue([{ rating: 1, label: null }]);

            await marksStore.loadDirectory('C:\\dir', [{ path: 'C:\\dir\\a.jpg' }]);
            vi.mocked(getMarksBatch).mockClear();
            await marksStore.loadDirectory('C:\\dir', [{ path: 'C:\\dir\\a.jpg' }]);

            expect(getMarksBatch).not.toHaveBeenCalled();
        });

        it('does not store a response that arrived after a reset', async () => {
            const read = pending<Marks[]>();
            vi.mocked(getMarksBatch).mockReturnValueOnce(read.promise);

            const loading = marksStore.loadDirectory('C:\\a', [{ path: 'C:\\a\\1.jpg' }]);
            marksStore.reset();
            read.resolve([{ rating: 5, label: null }]);
            await loading;

            expect(marksStore.of('C:\\a\\1.jpg').rating).toBe(0);
        });

        it('reads forgotten marks again, also when a pass is reading them', async () => {
            const paths = ['C:\\a\\1.jpg', 'C:\\a\\2.jpg'];
            const read = pending<Marks[]>();
            vi.mocked(getMarksBatch)
                .mockReturnValueOnce(read.promise)
                .mockResolvedValueOnce([{ rating: 5, label: null }]);

            const loading = marksStore.loadDirectory(
                'C:\\a',
                paths.map((path) => ({ path }))
            );
            marksStore.forget([paths[0]]);
            read.resolve([
                { rating: 1, label: null },
                { rating: 2, label: null }
            ]);
            await loading;

            expect(vi.mocked(getMarksBatch).mock.lastCall?.[1]).toEqual([paths[0]]);
            expect(paths.map((path) => marksStore.of(path).rating)).toEqual([5, 2]);
        });

        it('the previous walk does not read further chunks after a folder change', async () => {
            const paths = Array.from({ length: 201 }, (_, index) => ({
                path: `C:\\a\\${index}.jpg`
            }));
            const firstChunk = pending<Marks[]>();
            vi.mocked(getMarksBatch).mockReturnValueOnce(firstChunk.promise);

            const loading = marksStore.loadDirectory('C:\\a', paths);
            await marksStore.loadDirectory('C:\\b', [{ path: 'C:\\b\\1.jpg' }]);
            firstChunk.resolve([]);
            await loading;

            const chunks = vi.mocked(getMarksBatch).mock.calls.map(([, chunk]) => chunk);
            expect(chunks).toEqual([paths.slice(0, 200).map(({ path }) => path), ['C:\\b\\1.jpg']]);
        });

        it('an old response does not block cancelling a new request', async () => {
            const oldRead = pending<Marks[]>();
            const newRead = pending<Marks[]>();
            vi.mocked(nextBatchId).mockReturnValueOnce(1).mockReturnValueOnce(2);
            vi.mocked(getMarksBatch)
                .mockReturnValueOnce(oldRead.promise)
                .mockReturnValueOnce(newRead.promise);

            const oldLoading = marksStore.loadDirectory('C:\\a', [{ path: 'C:\\a\\1.jpg' }]);
            const newLoading = marksStore.loadDirectory('C:\\b', [{ path: 'C:\\b\\1.jpg' }]);
            oldRead.resolve([]);
            await oldLoading;
            vi.mocked(cancelBatch).mockClear();
            marksStore.reset();
            newRead.resolve([]);
            await newLoading;

            expect(cancelBatch).toHaveBeenCalledWith(2);
        });

        it('a response started before an edit does not override it', async () => {
            const read = pending<Marks[]>();
            vi.mocked(getMarksBatch).mockReturnValueOnce(read.promise);

            const loading = marksStore.loadDirectory('C:\\a', [{ path: 'C:\\a\\1.jpg' }]);
            await marksStore.applyRating('C:\\a\\1.jpg', 4);
            read.resolve([{ rating: 1, label: null }]);
            await loading;

            expect(marksStore.of('C:\\a\\1.jpg').rating).toBe(4);
        });
    });

    describe('ensure', () => {
        it('a response started before an edit does not override it', async () => {
            const read = pending<Marks>();
            vi.mocked(getMarks).mockReturnValueOnce(read.promise);

            const loading = marksStore.ensure('C:\\a\\1.jpg');
            await marksStore.applyRating('C:\\a\\1.jpg', 4);
            read.resolve({ rating: 1, label: null });
            await loading;

            expect(marksStore.of('C:\\a\\1.jpg').rating).toBe(4);
        });
    });

    describe('refresh', () => {
        const path = 'C:\\a\\1.jpg';

        it('a folder response started before it does not override the new marks', async () => {
            const read = pending<Marks[]>();
            vi.mocked(getMarksBatch).mockReturnValueOnce(read.promise);
            vi.mocked(getMarks).mockResolvedValueOnce({ rating: 5, label: null });

            const loading = marksStore.loadDirectory('C:\\a', [{ path }]);
            await marksStore.refresh(path);
            read.resolve([{ rating: 1, label: null }]);
            await loading;

            expect(marksStore.of(path).rating).toBe(5);
        });

        it('the response of an earlier refresh does not override the later one', async () => {
            const read = pending<Marks>();
            vi.mocked(getMarks)
                .mockReturnValueOnce(read.promise)
                .mockResolvedValueOnce({ rating: 5, label: null });

            const earlier = marksStore.refresh(path);
            await marksStore.refresh(path);
            read.resolve({ rating: 1, label: null });
            await earlier;

            expect(marksStore.of(path).rating).toBe(5);
        });
    });

    describe('apply', () => {
        const path = 'C:\\dir\\a.jpg';

        beforeEach(async () => {
            await marksStore.ensure(path);
        });

        it('rating a file with unread marks keeps its label', async () => {
            const unread = 'C:\\dir\\unread.jpg';
            vi.mocked(getMarks).mockResolvedValueOnce({ rating: 2, label: 'Red' });

            await marksStore.applyRating(unread, 4);

            expect(setMark).toHaveBeenCalledWith(unread, { rating: 4 });
            expect(marksStore.of(unread)).toEqual({ rating: 4, label: 'Red' });
        });

        it('edits of an unread file are written in the order they were made', async () => {
            const unread = 'C:\\dir\\unread-order.jpg';
            const read = pending<Marks>();
            vi.mocked(getMarks).mockReturnValueOnce(read.promise);
            vi.mocked(getMarksBatch).mockResolvedValueOnce([{ rating: 1, label: 'Red' }]);

            const first = marksStore.applyRating(unread, 2);
            await marksStore.loadDirectory('C:\\dir', [{ path: unread }]);
            const second = marksStore.applyRating(unread, 5);
            read.resolve({ rating: 1, label: 'Red' });
            await Promise.all([first, second]);

            expect(vi.mocked(setMark).mock.calls).toEqual([
                [unread, { rating: 2 }],
                [unread, { rating: 5 }]
            ]);
            expect(marksStore.of(unread)).toEqual({ rating: 5, label: 'Red' });
        });

        it('a reset during the read does not turn a toggle into a new mark', async () => {
            const unread = 'C:\\dir\\unread-reset.jpg';
            const read = pending<Marks>();
            vi.mocked(getMarks).mockReturnValueOnce(read.promise);

            const editing = marksStore.setRating(unread, 3);
            marksStore.reset();
            read.resolve({ rating: 3, label: 'Red' });
            await editing;

            expect(setMark).toHaveBeenCalledWith(unread, { rating: 0 });
            expect(marksStore.of(unread)).toEqual({ rating: 0, label: 'Red' });
        });

        it('settles only after edits waiting for a read or an earlier write', async () => {
            const unread = 'C:\\dir\\unread-settled.jpg';
            const read = pending<Marks>();
            const write = pending<void>();
            vi.mocked(getMarks).mockReturnValueOnce(read.promise);
            vi.mocked(setMark).mockReturnValueOnce(write.promise);
            const settled = vi.fn();

            void marksStore.applyRating(unread, 2);
            void marksStore.applyRating(unread, 5);
            const settling = marksStore.settled().then(settled);
            read.resolve({ rating: 0, label: null });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(settled).not.toHaveBeenCalled();
            write.resolve();
            await settling;

            expect(setMark).toHaveBeenLastCalledWith(unread, { rating: 5 });
        });

        it('a failed write is rolled back after the folder is read again', async () => {
            await marksStore.applyRating(path, 1);
            const write = pending<void>();
            vi.mocked(setMark).mockReturnValueOnce(write.promise);

            const writing = marksStore.applyRating(path, 5);
            await marksStore.loadDirectory('C:\\dir', [{ path }]);
            write.reject(new Error('disk busy'));
            await writing;

            expect(marksStore.of(path).rating).toBe(1);
        });

        it('a label is written without the rating', async () => {
            await marksStore.applyRating(path, 3);

            await marksStore.setLabel(path, 'Blue');

            expect(setMark).toHaveBeenLastCalledWith(path, { label: 'Blue' });
            expect(marksStore.of(path)).toEqual({ rating: 3, label: 'Blue' });
        });

        it('a written label does not keep the rating of a failed edit', async () => {
            const before = marksStore.of(path);
            vi.mocked(setMark).mockRejectedValueOnce(new Error('disk busy'));

            const rating = marksStore.applyRating(path, before.rating + 1);
            const label = marksStore.setLabel(path, 'Green');
            await Promise.all([rating, label]);

            expect(marksStore.of(path)).toEqual({ rating: before.rating, label: 'Green' });
        });

        it('sends writes for one file in turn', async () => {
            const first = pending<void>();
            vi.mocked(setMark).mockReturnValueOnce(first.promise);

            const writing = marksStore.applyRating(path, 3);
            const next = marksStore.applyRating(path, 5);
            await Promise.resolve();

            expect(setMark).toHaveBeenCalledTimes(1);
            first.resolve();
            await Promise.all([writing, next]);

            expect(vi.mocked(setMark).mock.calls).toEqual([
                [path, { rating: 3 }],
                [path, { rating: 5 }]
            ]);
        });

        it('a late failure does not roll back a newer edit', async () => {
            const first = pending<void>();
            vi.mocked(setMark).mockReturnValueOnce(first.promise);

            const writing = marksStore.applyRating(path, 3);
            const next = marksStore.applyRating(path, 5);
            first.reject(new Error('disk busy'));
            await Promise.all([writing, next]);

            expect(marksStore.of(path).rating).toBe(5);
        });

        it('a failure of the last edit restores the last written value', async () => {
            await marksStore.applyRating(path, 3);
            vi.mocked(setMark).mockRejectedValueOnce(new Error('disk busy'));

            await marksStore.applyRating(path, 5);

            expect(marksStore.of(path).rating).toBe(3);
        });
    });
});
