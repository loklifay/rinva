import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
    convertFileSrc: (path: string) => path
}));

import { invoke } from '@tauri-apps/api/core';
import { previewRemoveBackground, removeBackground } from './backgroundService';
import { onOwnWrites } from '#lib/services/own-writes.js';

const mockedInvoke = vi.mocked(invoke);

describe('background removal', () => {
    let reported: string[][];
    let stop: () => void;

    beforeEach(() => {
        mockedInvoke.mockReset();
        mockedInvoke.mockResolvedValue({
            data: 'cache.png',
            width: 1,
            height: 1,
            format: 'png',
            vector: false
        });
        reported = [];
        stop = onOwnWrites((paths) => reported.push(paths));
    });

    afterEach(() => stop());

    it('reports the written result', async () => {
        await removeBackground({
            requestId: 1,
            path: 'C:/a.jpg',
            provider: 'local',
            previewed: '1.2.3.4',
            outputPath: 'C:/a_nobg.png'
        });

        expect(reported).toEqual([['C:/a_nobg.png']]);
    });

    it('reports nothing for a preview', async () => {
        mockedInvoke.mockResolvedValue({ data: 'cache.png', revision: '1.2.3.4' });
        await previewRemoveBackground({ requestId: 1, path: 'C:/a.jpg', provider: 'local' });

        expect(reported).toEqual([]);
    });
});
