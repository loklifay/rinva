import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn()
}));

import { invoke } from '@tauri-apps/api/core';
import { copyFile, duplicateFile, resizedSides, type ResizeTarget } from './fileService';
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

/** Same cases as the backend test of `ResizeTarget::sides`. */
describe('resized sides', () => {
    const source = { width: 500, height: 40 };

    it.each([
        [{ kind: 'fit', width: 101, height: 8 }, [100, 8]],
        [{ kind: 'exact', width: 101, height: 3 }, [101, 3]],
        [{ kind: 'width', width: 101 }, [101, 8]],
        [{ kind: 'height', height: 3 }, [38, 3]],
        [{ kind: 'scale', percent: 15 }, [75, 6]],
        [{ kind: 'width', width: 0 }, [1, 1]]
    ] satisfies [ResizeTarget, [number, number]][])('%o gives %o', (target, [width, height]) => {
        expect(resizedSides(target, source)).toEqual({ width, height });
    });
});
