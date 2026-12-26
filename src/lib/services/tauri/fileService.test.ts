import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn()
}));

import { invoke } from '@tauri-apps/api/core';
import {
    batchRename,
    copyFile,
    duplicateFile,
    resizedSides,
    type ResizeTarget
} from './fileService';
import { onOwnWrites, type Renames } from '#lib/services/own-writes.js';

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

    it('a batch rename reports every renamed file under the folder spelling of the request', async () => {
        const renames: Renames[] = [];
        const stopRenames = onOwnWrites((_paths, renamed) => renames.push(renamed));
        const result = { success: true, error: null, revision: '1.2.3.4' };
        mockedInvoke.mockResolvedValue([
            { ...result, old_path: 'z:/a/1.jpg', new_path: '\\\\nas\\a\\2.jpg' },
            { ...result, old_path: 'z:/a/2.jpg', new_path: '\\\\nas\\a\\1.jpg', revision: null },
            {
                old_path: 'z:/a/3.jpg',
                new_path: '',
                success: false,
                error: 'locked',
                revision: null
            }
        ]);

        const results = await batchRename([]);
        stopRenames();

        expect(results.map((renamed) => renamed.new_path)).toEqual([
            'z:/a/2.jpg',
            'z:/a/1.jpg',
            ''
        ]);
        expect(reported).toEqual([['z:/a/1.jpg', 'z:/a/2.jpg', 'z:/a/2.jpg', 'z:/a/1.jpg']]);
        expect(renames).toEqual([
            new Map([
                ['z:/a/1.jpg', 'z:/a/2.jpg'],
                ['z:/a/2.jpg', 'z:/a/1.jpg']
            ])
        ]);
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
