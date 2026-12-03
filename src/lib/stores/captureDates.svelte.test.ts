import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#lib/services/tauri/index.js', () => ({
    getCaptureDatesBatch: vi.fn().mockResolvedValue([])
}));

vi.mock('#lib/services/batch-cancel.js', () => ({
    cancelBatch: vi.fn(),
    nextBatchId: vi.fn(() => 1)
}));

vi.mock('#lib/services/diagnostics.js', () => ({ logError: vi.fn() }));

import { captureDatesStore } from './captureDates.svelte';
import { getCaptureDatesBatch } from '#lib/services/tauri/index.js';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';

const images = [{ path: 'D:\\a\\1.jpg' }, { path: 'D:\\a\\2.png' }];

describe('folder capture dates', () => {
    beforeEach(() => {
        captureDatesStore.stop('filter');
        captureDatesStore.stop('sort');
        vi.mocked(getCaptureDatesBatch).mockReset();
        vi.mocked(cancelBatch).mockClear();
    });

    it('an EXIF date is read as local time, a missing one as `null`', async () => {
        vi.mocked(getCaptureDatesBatch).mockResolvedValue(['2024-01-15T10:30:00', null]);

        captureDatesStore.load('filter', 'D:\\a', images);

        await vi.waitFor(() => expect(captureDatesStore.of('D:\\a\\2.png')).toBeNull());
        expect(captureDatesStore.of('D:\\a\\1.jpg')).toBe(new Date(2024, 0, 15, 10, 30).getTime());
    });

    it('a chunk arriving after a stop is discarded', async () => {
        let release: (dates: (string | null)[]) => void = () => {};
        vi.mocked(getCaptureDatesBatch).mockReturnValue(
            new Promise((resolve) => {
                release = resolve;
            })
        );

        captureDatesStore.load('filter', 'D:\\b', [{ path: 'D:\\b\\1.jpg' }]);
        captureDatesStore.stop('filter');
        release(['2024-01-15T10:30:00']);
        await Promise.resolve();
        await Promise.resolve();

        expect(cancelBatch).toHaveBeenCalled();
        expect(captureDatesStore.of('D:\\b\\1.jpg')).toBeUndefined();
    });

    it('the pass goes on while another user still needs the dates', async () => {
        let release: (dates: (string | null)[]) => void = () => {};
        vi.mocked(getCaptureDatesBatch).mockReturnValue(
            new Promise((resolve) => {
                release = resolve;
            })
        );

        captureDatesStore.load('filter', 'D:\\h', [{ path: 'D:\\h\\1.jpg' }]);
        captureDatesStore.load('sort', 'D:\\h', [{ path: 'D:\\h\\1.jpg' }]);
        captureDatesStore.stop('filter');
        release(['2024-01-15T10:30:00']);

        await vi.waitFor(() =>
            expect(captureDatesStore.of('D:\\h\\1.jpg')).toBe(
                new Date(2024, 0, 15, 10, 30).getTime()
            )
        );
        expect(cancelBatch).not.toHaveBeenCalled();
    });

    it('a modified file is re-read', async () => {
        vi.mocked(getCaptureDatesBatch).mockResolvedValueOnce(['2024-01-15T10:30:00']);
        captureDatesStore.load('filter', 'D:\\c', [{ path: 'D:\\c\\1.jpg' }]);
        await vi.waitFor(() =>
            expect(captureDatesStore.of('D:\\c\\1.jpg')).toBe(
                new Date(2024, 0, 15, 10, 30).getTime()
            )
        );

        let release: (dates: (string | null)[]) => void = () => {};
        vi.mocked(getCaptureDatesBatch).mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        captureDatesStore.invalidate('D:\\c\\1.jpg');

        expect(captureDatesStore.of('D:\\c\\1.jpg')).toBe(new Date(2024, 0, 15, 10, 30).getTime());
        release(['2025-03-01T08:00:00']);
        await vi.waitFor(() =>
            expect(captureDatesStore.of('D:\\c\\1.jpg')).toBe(new Date(2025, 2, 1, 8).getTime())
        );
    });

    it('a response sent before the file changed is discarded', async () => {
        let releaseOld: (dates: (string | null)[]) => void = () => {};
        let releaseNew: (dates: (string | null)[]) => void = () => {};
        vi.mocked(getCaptureDatesBatch)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    releaseOld = resolve;
                })
            )
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    releaseNew = resolve;
                })
            );

        captureDatesStore.load('filter', 'D:\\d', [{ path: 'D:\\d\\1.jpg' }]);
        captureDatesStore.invalidate('D:\\d\\1.jpg');
        releaseOld(['2024-01-15T10:30:00']);

        await vi.waitFor(() => expect(getCaptureDatesBatch).toHaveBeenCalledTimes(2));
        expect(captureDatesStore.of('D:\\d\\1.jpg')).toBeUndefined();
        releaseNew(['2025-03-01T08:00:00']);
        await vi.waitFor(() =>
            expect(captureDatesStore.of('D:\\d\\1.jpg')).toBe(new Date(2025, 2, 1, 8).getTime())
        );
    });

    it('a late response from the previous folder does not block cancelling the new chunk', async () => {
        let releaseOld: (dates: (string | null)[]) => void = () => {};
        vi.mocked(nextBatchId).mockReturnValueOnce(1).mockReturnValueOnce(2);
        vi.mocked(getCaptureDatesBatch)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    releaseOld = resolve;
                })
            )
            .mockReturnValueOnce(new Promise(() => {}));

        captureDatesStore.load('filter', 'D:\\e', [{ path: 'D:\\e\\1.jpg' }]);
        captureDatesStore.load('filter', 'D:\\f', [{ path: 'D:\\f\\1.jpg' }]);
        releaseOld(['2024-01-15T10:30:00']);
        await vi.waitFor(() => expect(getCaptureDatesBatch).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        captureDatesStore.stop('filter');

        expect(cancelBatch).toHaveBeenLastCalledWith(2);
    });

    it('chunks go through the list in order', async () => {
        const paths = Array.from({ length: 450 }, (_, index) => ({ path: `D:\\g\\${index}.jpg` }));
        vi.mocked(getCaptureDatesBatch).mockImplementation(async (_id, chunk) =>
            chunk.map(() => null)
        );

        captureDatesStore.load('filter', 'D:\\g', paths);

        await vi.waitFor(() => expect(captureDatesStore.of('D:\\g\\449.jpg')).toBeNull());
        const chunks = vi.mocked(getCaptureDatesBatch).mock.calls.map(([, chunk]) => chunk);
        expect(chunks.map((chunk) => chunk.length)).toEqual([200, 200, 50]);
        expect(chunks.flat()).toEqual(paths.map((image) => image.path));
    });
});
