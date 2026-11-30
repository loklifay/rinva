import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn()
}));

import { invoke } from '@tauri-apps/api/core';
import { copyFile, duplicateFile } from './fileService';
import { onOwnWrites } from '#lib/services/own-writes.js';

const mockedInvoke = vi.mocked(invoke);

describe('file copying', () => {
    let reported: string[][];
    let stop: () => void;

    beforeEach(() => {
        mockedInvoke.mockReset();
        reported = [];
        stop = onOwnWrites((paths) => reported.push(paths));
    });

    afterEach(() => stop());

    // The watcher suppresses echoes of own writes; without a report a copy over the shown
    // file would keep its old thumbnail in the gallery.
    it('a copy reports its own path', async () => {
        mockedInvoke.mockResolvedValue({ path: 'D:/b/a.jpg', revision: '1.2.3.4' });

        await copyFile('C:/a.jpg', 'D:/b/a.jpg');

        expect(reported).toEqual([['D:/b/a.jpg']]);
    });

    it('a duplicate reports the path chosen by the backend', async () => {
        mockedInvoke.mockResolvedValue({ path: 'C:/a (2).jpg', revision: '1.2.3.4' });

        await duplicateFile('C:/a.jpg');

        expect(reported).toEqual([['C:/a (2).jpg']]);
    });
});
