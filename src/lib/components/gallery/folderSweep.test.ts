import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ThumbSource } from '#lib/services/tauri/index.js';
import type { ImageEntry } from '#lib/types/index.js';

vi.mock('#lib/services/tauri/index.js', () => ({
    probeImageDimensions: vi.fn(),
    volumeHasSeekPenalty: vi.fn().mockResolvedValue(false),
    warmThumbnails: vi.fn()
}));

vi.mock('#lib/services/batch-cancel.js', () => {
    let id = 0;
    return { nextBatchId: () => ++id, cancelBatch: vi.fn() };
});

function image(name: string): ImageEntry {
    return {
        path: `C:\\test\\${name}`,
        name,
        extension: 'png',
        size: 100,
        modified: 1000,
        created: 1000,
        isRaw: false,
        isArchive: false
    };
}

describe('folder sweep', () => {
    let images: ImageEntry[];
    let precise: Set<string>;
    let probed: string[];
    let warmed: string[];

    async function build() {
        const { createFolderSweep } = await import('./folderSweep');
        const sweep = createFolderSweep({
            images: () => images,
            thumbnailSize: () => 256,
            boxRatio: 2,
            hasPreciseDimensions: (path) => precise.has(path),
            dimensionsEpoch: () => 0,
            setPreciseDimensions: (path) => precise.add(path),
            onDimensionsReady: () => {}
        });
        sweep.reset('C:\\test');
        sweep.start();
        return sweep;
    }

    beforeEach(async () => {
        vi.useFakeTimers();
        images = [];
        precise = new Set();
        probed = [];
        warmed = [];
        const tauri = await import('#lib/services/tauri/index.js');
        vi.mocked(tauri.probeImageDimensions).mockImplementation(
            async (_requestId, entries: ThumbSource[]) => {
                probed.push(...entries.map((entry) => entry.path));
                return entries.map((entry) => ({ path: entry.path, width: 4, height: 3 }));
            }
        );
        vi.mocked(tauri.warmThumbnails).mockImplementation(
            async (_requestId, entries: ThumbSource[]) => {
                warmed.push(...entries.map((entry) => entry.path));
                return entries.length;
            }
        );
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('a list of the same length but other files is walked for dimensions', async () => {
        images = [image('a.png'), image('b.png')];
        const sweep = await build();
        await vi.advanceTimersByTimeAsync(3000);

        images = [image('c.png'), image('d.png')];
        await vi.advanceTimersByTimeAsync(3000);
        sweep.stop();

        expect(probed).toEqual([
            'C:\\test\\a.png',
            'C:\\test\\b.png',
            'C:\\test\\c.png',
            'C:\\test\\d.png'
        ]);
    });

    it('a reordered list warms the files it has not warmed yet, and only them', async () => {
        images = [image('a.png'), image('b.png')];
        const sweep = await build();
        await vi.advanceTimersByTimeAsync(6000);

        images = [image('c.png'), image('b.png'), image('a.png')];
        await vi.advanceTimersByTimeAsync(3000);
        sweep.stop();

        expect(warmed).toEqual(['C:\\test\\a.png', 'C:\\test\\b.png', 'C:\\test\\c.png']);
    });
});
