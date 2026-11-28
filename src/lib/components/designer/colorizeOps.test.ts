import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { ColorizePayload, Colorized } from '#lib/services/tauri/index.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from './history/historyOps';
import { layerPixels } from './vectorLayers';
import {
    addColorizeMask,
    applyColorizeMask,
    editColorizeMask,
    updateColorizeMask
} from './colorizeOps';

const WIDTH = 4;
const HEIGHT = 1;

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const PAPER = [250, 250, 250, 255];

const requests: { lineart: number[]; hints: number[]; args: ColorizePayload }[] = [];
/** Backend reply the test releases itself, to edit the mask mid-computation. */
let heldReply: Promise<void> | null = null;

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    colorizeLineart: async (
        lineart: ImageData,
        hints: ImageData,
        args: ColorizePayload
    ): Promise<Colorized> => {
        requests.push({ lineart: Array.from(lineart.data), hints: Array.from(hints.data), args });
        await heldReply;
        return {
            pixels: new Uint8ClampedArray([...RED, ...RED, ...BLUE, ...BLUE]),
            colors: ['#ff0000', '#0000ff']
        };
    }
}));

installFakeCanvas();

let ops: HistoryOps;

function history(action: string, options?: Parameters<HistoryOps['saveHistoryState']>[1]) {
    ops.saveHistoryState(action, options);
}

function undo(): void {
    ops.applyTransition(designerStore.state.historyIndex, designerStore.state.historyIndex - 1);
    designerStore.goToHistory(designerStore.state.historyIndex - 1);
}

function redo(): void {
    ops.applyTransition(designerStore.state.historyIndex, designerStore.state.historyIndex + 1);
    designerStore.goToHistory(designerStore.state.historyIndex + 1);
}

function fill(canvas: OffscreenCanvas | null, pixels: number[]): void {
    const ctx = canvas?.getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    const image = ctx.createImageData(WIDTH, HEIGHT);
    image.data.set(pixels);
    ctx.putImageData(image, 0, 0);
}

function colorizeLayerId(): string {
    const layerId = designerStore.state.activeLayerId;
    if (!layerId) throw new Error('no active layer');
    return layerId;
}

function shown(layerId: string): number[] {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    const pixels = layer && layerPixels(layer, WIDTH, HEIGHT);
    const ctx = pixels?.image.getContext('2d');
    if (!ctx) throw new Error('no pixels');
    return Array.from(ctx.getImageData(0, 0, WIDTH, HEIGHT).data);
}

/** One red hint pixel in the first cell. */
const EMPTY = [0, 0, 0, 0];
const HINTS = [...RED, ...EMPTY, ...EMPTY, ...EMPTY];

beforeAll(() => {
    addMessages('en', en);
    init({ fallbackLocale: 'en', initialLocale: 'en' });
});

beforeEach(() => {
    requests.length = 0;
    heldReply = null;
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    fill(designerStore.state.layers[0].canvas, [...PAPER, ...PAPER, ...PAPER, ...PAPER]);
    ops = createHistoryOps({
        docSize: () => ({ width: WIDTH, height: HEIGHT }),
        resizeDoc: () => {},
        composite: () => {},
        clearOverlay: () => {}
    });
    ops.syncMirror();
    ops.saveHistoryState('open');
    addColorizeMask(history);
    fill(designerStore.getActiveLayer()?.canvas ?? null, HINTS);
});

describe('colorize mask', () => {
    it('sends the line art without the mask itself and shows the colorized result under the hints', async () => {
        const layerId = colorizeLayerId();
        editColorizeMask(layerId, { gap: 6 }, history);

        expect(shown(layerId)).toEqual(HINTS);
        expect(await updateColorizeMask(layerId, history)).toBe(true);

        expect(requests).toEqual([
            {
                lineart: [...PAPER, ...PAPER, ...PAPER, ...PAPER],
                hints: HINTS,
                args: { gap: 6 }
            }
        ]);
        expect(designerStore.getActiveLayer()?.colorize?.colors).toEqual(['#ff0000', '#0000ff']);
        expect(shown(layerId)).toEqual([...RED, ...RED, ...BLUE, ...BLUE]);

        editColorizeMask(layerId, { showHints: false }, history);
        fill(designerStore.getActiveLayer()?.canvas ?? null, [...BLUE, ...BLUE, ...BLUE, ...BLUE]);
        expect(shown(layerId)).toEqual([...RED, ...RED, ...BLUE, ...BLUE]);
    });

    it('a transparent color is hidden in the preview and on "Apply", and cancelling restores it', async () => {
        const layerId = colorizeLayerId();
        await updateColorizeMask(layerId, history);
        editColorizeMask(layerId, { showHints: false, transparent: '#0000ff' }, history);

        expect(shown(layerId)).toEqual([...RED, ...RED, ...EMPTY, ...EMPTY]);
        undo();
        expect(shown(layerId)).toEqual([...RED, ...RED, ...BLUE, ...BLUE]);
        redo();

        expect(applyColorizeMask(layerId, history)).toBe(true);
        const applied = designerStore.getActiveLayer();
        expect(applied?.colorize).toBeNull();
        expect(shown(layerId)).toEqual([...RED, ...RED, ...EMPTY, ...EMPTY]);

        undo();
        expect(designerStore.getActiveLayer()?.colorize?.transparent).toBe('#0000ff');
        designerStore.setLayerColorize(layerId, {
            ...designerStore.getActiveLayer()!.colorize!,
            showHints: true,
            transparent: null
        });
        expect(shown(layerId)).toEqual([...RED, ...RED, ...BLUE, ...BLUE]);
    });

    it('a gap changed in the middle of a computation cancels publishing the result', async () => {
        const layerId = colorizeLayerId();
        let release: () => void = () => {};
        heldReply = new Promise((resolve) => (release = resolve));

        const updating = updateColorizeMask(layerId, history);
        editColorizeMask(layerId, { gap: 9 }, history);
        const steps = designerStore.state.history.length;
        release();

        expect(await updating).toBe(false);
        expect(requests.map((request) => request.args.gap)).toEqual([4]);
        expect(designerStore.getActiveLayer()?.colorize).toMatchObject({ gap: 9, result: null });
        expect(designerStore.state.history.length).toBe(steps);
    });

    it('a document above the area limit is neither flattened nor sent to the backend', async () => {
        const layerId = colorizeLayerId();
        designerStore.state.canvasWidth = 8192;
        designerStore.state.canvasHeight = 8193;

        await expect(updateColorizeMask(layerId, history)).rejects.toThrow('64 MP');

        expect(requests).toEqual([]);
        expect(designerStore.getActiveLayer()?.colorize?.result).toBeNull();
    });

    it('cancelling "Refresh" restores the previous colorized result', async () => {
        const layerId = colorizeLayerId();

        await updateColorizeMask(layerId, history);
        const first = designerStore.getActiveLayer()?.colorize?.result;
        await updateColorizeMask(layerId, history);
        undo();

        expect(designerStore.getActiveLayer()?.colorize?.result).toBe(first);
        undo();
        expect(designerStore.getActiveLayer()?.colorize?.result).toBeNull();
        expect(shown(layerId)).toEqual(HINTS);
    });

    it('the colorized result travels with the document', async () => {
        const layerId = colorizeLayerId();
        await updateColorizeMask(layerId, history);
        const before = designerStore.getActiveLayer()?.colorize?.result;

        designerStore.transformLayers(WIDTH, HEIGHT, [1, 0, 0, 1, 2, 0]);

        const after = designerStore.getActiveLayer()?.colorize?.result;
        expect(after?.id).not.toBe(before?.id);
        editColorizeMask(layerId, { showHints: false }, history);
        expect(shown(layerId)).toEqual([...EMPTY, ...EMPTY, ...RED, ...RED]);
    });

    it('without a colorized result "Apply" does nothing', () => {
        const layerId = colorizeLayerId();
        const steps = designerStore.state.history.length;

        expect(applyColorizeMask(layerId, history)).toBe(false);
        expect(designerStore.state.history.length).toBe(steps);
        expect(designerStore.getActiveLayer()?.colorize).not.toBeNull();
    });
});
