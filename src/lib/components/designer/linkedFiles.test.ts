import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('./placeFile', () => ({ decodeFileImage: vi.fn() }));
vi.mock('#lib/services/tauri/index.js', () => ({
    physicalMemoryBytes: vi.fn().mockResolvedValue(null)
}));

import { physicalMemoryBytes } from '#lib/services/tauri/index.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { SmartObjectData } from '#lib/types/designer.js';
import { FakeCanvas, installFakeCanvas } from './history/fakeCanvas';
import { decodeFileImage } from './placeFile';
import { newSmartObject } from './smartObjects';
import {
    embedLinkedLayer,
    relativeLinkPath,
    relinkLayer,
    resolveLinkPath,
    updateLinkedLayers
} from './linkedFiles';
import { isLinkMissing } from './linkStatus.svelte';

installFakeCanvas();

const SIZE = 32;
const PATH = 'C:\\art\\logo.png';

/** Image as the decoder returns it: a canvas with `<img>` dimensions. */
function fileImage(width: number, height: number): HTMLImageElement {
    return Object.assign(new OffscreenCanvas(width, height), {
        naturalWidth: width,
        naturalHeight: height
    }) as unknown as HTMLImageElement;
}

describe('link paths in a project', () => {
    it.each([
        ['C:\\work\\poster.rinva', 'C:\\work\\logo.png', 'logo.png'],
        ['C:\\work\\poster.rinva', 'c:/work/assets/logo.png', 'assets\\logo.png'],
        ['C:\\work\\a\\poster.rinva', 'C:\\work\\b\\logo.png', '..\\b\\logo.png'],
        ['\\\\nas\\share\\poster.rinva', '\\\\nas\\share\\img\\logo.png', 'img\\logo.png']
    ])(
        'a file next to project %s gets a relative path that leads back',
        (project, file, relative) => {
            expect(relativeLinkPath(project, file)).toBe(relative);
            expect(resolveLinkPath(project, relative)?.toLowerCase()).toBe(
                file.replace(/\//g, '\\').toLowerCase()
            );
        }
    );

    it.each([
        ['C:\\work\\poster.rinva', 'D:\\art\\logo.png'],
        ['C:\\work\\poster.rinva', '\\\\nas\\share\\logo.png'],
        ['\\\\nas\\share\\poster.rinva', '\\\\nas\\other\\logo.png']
    ])('project %s and file %s have no common root - only an absolute path', (project, file) => {
        expect(relativeLinkPath(project, file)).toBeNull();
    });

    it.each(['C:\\poster.rinva', 'D:\\work\\poster.rinva', '\\\\nas\\share\\work\\poster.rinva'])(
        'a project moved closer to its root %s does not lead the path above it',
        (project) => {
            expect(resolveLinkPath(project, '..\\..\\photos\\a.jpg')).toBeNull();
        }
    );
});

describe('file layer', () => {
    let layerId = '';
    const history = vi.fn();

    beforeEach(() => {
        history.mockReset();
        vi.mocked(decodeFileImage).mockReset();
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
        designerStore.addVectorLayer('logo', {
            kind: 'smart',
            smart: {
                ...newSmartObject(new OffscreenCanvas(4, 4), [2, 0, 0, 2, 10, 10]),
                link: { path: PATH }
            }
        });
        layerId = designerStore.state.activeLayerId ?? '';
    });

    function smart(): SmartObjectData {
        const data = designerStore.state.layers.find((layer) => layer.id === layerId)?.smart;
        if (!data) throw new Error('no smart object');
        return data;
    }

    it('a changed file is centered at the previous position with the same scale and writes a step', async () => {
        vi.mocked(decodeFileImage).mockResolvedValue(fileImage(8, 2));

        expect(await updateLinkedLayers(['c:/ART/logo.png'], history)).toBe(true);

        expect(smart().source.canvas).toMatchObject({ width: 8, height: 2 });
        expect(smart().transform).toEqual([2, 0, 0, 2, 6, 12]);
        expect(smart().link).toEqual({ path: PATH });
        expect(history).toHaveBeenCalledWith('smartLinkUpdate', { layerIds: [] });
    });

    it('an unavailable file keeps the last content and marks the link', async () => {
        const before = smart();
        vi.mocked(decodeFileImage).mockRejectedValue(new Error('missing'));

        expect(await updateLinkedLayers([PATH], history)).toBe(false);

        expect(smart()).toBe(before);
        expect(isLinkMissing({ path: PATH })).toBe(true);
        expect(history).not.toHaveBeenCalled();

        vi.mocked(decodeFileImage).mockResolvedValue(fileImage(4, 4));
        await updateLinkedLayers([PATH], history);
        expect(isLinkMissing({ path: PATH })).toBe(false);
    });

    it('a file decoded without a 2D context keeps the last content and marks the link', async () => {
        const before = smart();
        vi.mocked(decodeFileImage).mockResolvedValue(fileImage(8, 2));
        const getContext = vi.spyOn(FakeCanvas.prototype, 'getContext').mockReturnValue(null);

        const updated = await updateLinkedLayers([PATH], history);
        getContext.mockRestore();

        expect(updated).toBe(false);
        expect(smart()).toBe(before);
        expect(isLinkMissing({ path: PATH })).toBe(true);
        expect(history).not.toHaveBeenCalled();
    });

    it('a fallback path is not read once the preferred one is', async () => {
        const link = { path: PATH, candidates: ['D:\\moved\\logo.png', PATH] };
        designerStore.setLayerSmart(layerId, { ...smart(), link });
        vi.mocked(decodeFileImage).mockResolvedValue(fileImage(8, 2));

        expect(await updateLinkedLayers([PATH], history)).toBe(true);

        expect(vi.mocked(decodeFileImage).mock.calls.map(([path]) => path)).toEqual([
            'D:\\moved\\logo.png'
        ]);
        expect(smart().link).toEqual({ path: 'D:\\moved\\logo.png' });
    });

    it('a file that outgrew the memory a project may take keeps the last content', async () => {
        // The budget is half of memory: the background, the 4×4 source and room for 4×4 more.
        const budget = (SIZE * SIZE + 4 * 4 + 4 * 4) * 4;
        vi.mocked(physicalMemoryBytes).mockResolvedValue(budget * 2);
        const before = smart();
        const sized = (width: number, height: number) =>
            vi.mocked(decodeFileImage).mockImplementation(async (_path, admit) => {
                if (!admit?.(width, height)) throw new Error('too large');
                return fileImage(width, height);
            });

        sized(9, 4);
        expect(await updateLinkedLayers([PATH], history)).toBe(false);
        expect(await relinkLayer(layerId, 'C:\\art\\big.png', history)).toBe(false);
        expect(smart()).toBe(before);

        sized(8, 4);
        expect(await updateLinkedLayers([PATH], history)).toBe(true);
        vi.mocked(physicalMemoryBytes).mockResolvedValue(null);
    });

    it('the layer does not reread an unrelated file', async () => {
        expect(await updateLinkedLayers(['C:\\art\\other.png'], history)).toBe(false);

        expect(decodeFileImage).not.toHaveBeenCalled();
    });

    it('an embedded layer stops watching the file while its content remains', async () => {
        const source = smart().source;

        embedLinkedLayer(layerId, history);

        expect(smart().link).toBeNull();
        expect(smart().source).toBe(source);
        expect(await updateLinkedLayers([PATH], history)).toBe(false);
    });
});
