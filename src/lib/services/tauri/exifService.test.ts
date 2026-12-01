import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn()
}));

import { invoke } from '@tauri-apps/api/core';
import { updateDateTaken } from './exifService';
import { onOwnWrites } from '#lib/services/own-writes.js';

const mockedInvoke = vi.mocked(invoke);

describe('batch capture date edit', () => {
    let reported: string[][];
    let stop: () => void;

    beforeEach(() => {
        mockedInvoke.mockReset();
        reported = [];
        stop = onOwnWrites((paths) => reported.push(paths));
    });

    afterEach(() => stop());

    // The watcher suppresses echoes of own writes; without a report the gallery and EXIF
    // panel would keep the old date until the file changes.
    it('reports the files the backend wrote', async () => {
        const failure = { path: 'C:/b.jpg', error: { code: 'exif.dateTakenMissing', params: {} } };
        mockedInvoke.mockResolvedValue({
            written: ['C:/a.jpg'],
            failures: [failure],
            cancelled: false
        });

        await updateDateTaken(1, ['C:/a.jpg', 'C:/b.jpg', 'C:/c.jpg'], {
            mode: 'shift',
            seconds: 60
        });

        expect(reported).toEqual([['C:/a.jpg']]);
    });

    // A failed command does not say which files were already rewritten.
    it('reports all files of a chunk when the chunk fails', async () => {
        mockedInvoke.mockRejectedValue({ code: 'cancelled', params: {} });

        await expect(
            updateDateTaken(1, ['C:/a.jpg', 'C:/b.jpg'], { mode: 'shift', seconds: 60 })
        ).rejects.toEqual({ code: 'cancelled', params: {} });

        expect(reported).toEqual([['C:/a.jpg', 'C:/b.jpg']]);
    });
});
