import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#lib/services/tauri/index.js', () => ({
    loadDesignerLibrary: vi.fn(),
    saveDesignerLibrary: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/services/diagnostics.js', () => ({ logError: vi.fn() }));
vi.mock('./libraryFile', async (original) => ({
    ...(await original<typeof import('./libraryFile')>()),
    decodeTile: vi.fn(),
    encodeTile: vi.fn()
}));

import { loadDesignerLibrary, saveDesignerLibrary } from '#lib/services/tauri/index.js';
import { decodeTile, encodeTile, type LibraryManifest } from './libraryFile';

/** PNG signature plus the IHDR chunk, enough for the manifest's size check. */
function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
    const header = new Uint8Array(33);
    header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(header.buffer);
    view.setUint32(8, 13);
    header.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return header;
}

/** A tile with a valid header whose pixels do not decode. */
function brokenTile(): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(34);
    bytes.set(pngHeader(2, 2));
    return bytes;
}

const TILE = { width: 2, height: 2, data: new Uint8ClampedArray(16) };

function library(patterns: { id: string; name: string; bytes: Uint8Array<ArrayBuffer> }[]) {
    return {
        manifest: {
            version: 1,
            patterns: patterns.map(({ id, name }, index) => ({
                id,
                name,
                file: `patterns/${index}.png`
            })),
            brushTips: []
        },
        blobs: patterns.map(({ bytes }, index) => ({ name: `patterns/${index}.png`, bytes }))
    };
}

function savedPatterns(): string[] {
    const [manifest] = vi.mocked(saveDesignerLibrary).mock.lastCall ?? [];
    return (manifest as LibraryManifest | undefined)?.patterns.map((entry) => entry.id) ?? [];
}

async function freshLibrary() {
    vi.resetModules();
    return (await import('./designerLibrary.svelte')).designerLibrary;
}

beforeEach(() => {
    vi.mocked(saveDesignerLibrary).mockClear();
    vi.mocked(loadDesignerLibrary).mockReset();
    vi.mocked(decodeTile).mockImplementation(async (bytes) => {
        if (bytes.length > 33) throw new Error('corrupt tile');
        return TILE;
    });
    vi.mocked(encodeTile).mockResolvedValue(pngHeader(2, 2));
});

describe('designer library', () => {
    it('is not written until its file is read, and the read is retried', async () => {
        vi.mocked(loadDesignerLibrary)
            .mockRejectedValueOnce(new Error('disk is busy'))
            .mockResolvedValue(
                library([{ id: 'user:kept', name: 'Kept', bytes: pngHeader(2, 2) }])
            );
        const designerLibrary = await freshLibrary();

        await expect(designerLibrary.load()).resolves.toBe(false);
        await expect(designerLibrary.addPattern('Dots', TILE)).resolves.not.toBeNull();

        expect(saveDesignerLibrary).toHaveBeenCalledTimes(1);
        expect(savedPatterns()).toEqual(['user:kept', expect.stringMatching(/^user:/)]);
    });

    it.each([
        { name: 'another version', manifest: { version: 2, patterns: [], brushTips: [] } },
        { name: 'no version', manifest: { patterns: [], brushTips: [] } },
        { name: 'no lists', manifest: { version: 1 } },
        { name: 'not an object', manifest: 'library' }
    ])('is never written over a file with $name', async ({ manifest }) => {
        vi.mocked(loadDesignerLibrary).mockResolvedValue({ manifest, blobs: [] });
        const designerLibrary = await freshLibrary();

        await expect(designerLibrary.load()).resolves.toBe(false);
        await expect(designerLibrary.addPattern('Dots', TILE)).rejects.toThrow();

        expect(saveDesignerLibrary).not.toHaveBeenCalled();
    });

    it('a flush waits for every edit made before it and retries a failed write', async () => {
        vi.mocked(loadDesignerLibrary).mockResolvedValue(
            library([{ id: 'user:kept', name: 'Kept', bytes: pngHeader(2, 2) }])
        );
        const designerLibrary = await freshLibrary();
        await designerLibrary.load();
        await expect(designerLibrary.flush()).resolves.toBe(true);
        expect(saveDesignerLibrary).not.toHaveBeenCalled();

        vi.mocked(saveDesignerLibrary)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('disk is busy'));
        designerLibrary.renamePattern('user:kept', 'Renamed');
        void designerLibrary.addPattern('Dots', TILE).catch(() => {});
        await expect(designerLibrary.flush()).resolves.toBe(true);

        expect(saveDesignerLibrary).toHaveBeenCalledTimes(3);
        expect(savedPatterns()).toHaveLength(2);

        vi.mocked(saveDesignerLibrary)
            .mockRejectedValueOnce(new Error('disk is full'))
            .mockRejectedValueOnce(new Error('disk is full'));
        designerLibrary.removePattern('user:kept');
        await expect(designerLibrary.flush()).resolves.toBe(false);
        await expect(designerLibrary.flush()).resolves.toBe(true);
    });

    it('an edit counts as unsaved work until it is in the file', async () => {
        vi.mocked(loadDesignerLibrary).mockResolvedValue(
            library([{ id: 'user:kept', name: 'Kept', bytes: pngHeader(2, 2) }])
        );
        const designerLibrary = await freshLibrary();
        const { unsavedWork } = await import('#lib/services/unsaved-work.js');
        const send = vi.fn(async (_unsaved: boolean) => {});
        unsavedWork.connect(send);
        await designerLibrary.load();

        designerLibrary.renamePattern('user:kept', 'Renamed');
        expect(send.mock.calls).toEqual([[false], [true]]);

        await designerLibrary.flush();
        expect(send.mock.calls).toEqual([[false], [true], [false]]);
    });

    it('writes back an entry whose image does not decode', async () => {
        vi.mocked(loadDesignerLibrary).mockResolvedValue(
            library([
                { id: 'user:good', name: 'Good', bytes: pngHeader(2, 2) },
                { id: 'user:broken', name: 'Broken', bytes: brokenTile() }
            ])
        );
        const designerLibrary = await freshLibrary();

        await designerLibrary.load();
        await designerLibrary.addPattern('Dots', TILE);

        expect(designerLibrary.patterns.map((entry) => entry.id)).toEqual([
            'user:good',
            expect.stringMatching(/^user:/)
        ]);
        expect(savedPatterns()).toContain('user:broken');
        expect(savedPatterns()).toHaveLength(3);
    });
});
