import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

/**
 * A filter worker the test releases itself, returning pixels filled with 7. `jobs` records the
 * buffer sizes and positions sent.
 */
const offThread = vi.hoisted(() => ({
    available: false,
    release: () => {},
    jobs: [] as unknown[]
}));
vi.mock('./filters/offThread', () => ({
    canFilterOffThread: () => offThread.available,
    filterOffThread: (image: ImageData, _filter: unknown, frame: unknown, document: unknown) => {
        offThread.jobs.push({ width: image.width, height: image.height, frame, document });
        return new Promise<ImageData>((resolve) => {
            offThread.release = () => {
                image.data.fill(7);
                resolve(image);
            };
        });
    }
}));
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { confirmStore } from '#lib/stores/confirm.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { getDefaultToolOptions, type Layer, type SelectionData } from '#lib/types/designer.js';
import { installFakeCanvas, withContextLimit } from './history/fakeCanvas';
import { CanvasContextError } from './canvas2d';
import { newSmartObject, sharedSurface } from './smartObjects';
import { translation } from './vectorLayers';
import { createDesignerClipboard } from './clipboard.svelte';
import { createDocumentOps, type DocumentOps } from './documentOps';
import {
    createMask,
    rasterizeSelection,
    replaceThroughSelection,
    selectionBounds,
    selectionFromMask
} from './selection';
import { newShape } from './vectorOptions';
import { defaultFilter, filterReach } from './filters';
import { applyCorrection, defaultCorrection, type Correction } from './corrections';
import { autoAdjustment, channelHistograms } from './adjustments/auto';
import { bumpLayerPixels } from './pixelRevisions';

installFakeCanvas();

const WIDTH = 200;
const HEIGHT = 100;

let ops: DocumentOps;
let clipboard = createDesignerClipboard();
let width = WIDTH;
let height = HEIGHT;
let steps: string[] = [];

function newDocument(): void {
    width = WIDTH;
    height = HEIGHT;
    steps = [];
    offThread.available = false;
    offThread.jobs = [];
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    clipboard = createDesignerClipboard();
    ops = createDocumentOps({
        docSize: () => ({ width, height }),
        mainCanvas: () => null,
        mainCtx: () => null,
        resizeDoc: (w, h) => {
            width = w;
            height = h;
        },
        composite: () => {},
        markDirty: () => {},
        saveHistory: (action) => steps.push(action),
        commitSelection: (selection) => designerStore.setSelection(selection),
        discardStep: () => steps.push('discard'),
        beginPreview: () => {},
        endPreview: () => {},
        newLayerName: () => 'Layer',
        showSelectionPreview: () => {},
        clipboard
    });
}

function guides(): { orientation: string; position: number }[] {
    return designerStore.state.guides.map((guide) => ({
        orientation: guide.orientation,
        position: guide.position
    }));
}

beforeAll(() => {
    addMessages('en', en);
    init({ fallbackLocale: 'en', initialLocale: 'en' });
});

beforeEach(newDocument);

describe('document resize', () => {
    it('brings the canvas and layers to the new size', () => {
        ops.resampleDocument({ width: 100, height: 50, smooth: true });

        expect(designerStore.state.canvasWidth).toBe(100);
        expect(designerStore.state.canvasHeight).toBe(50);
        expect(designerStore.state.layers[0].canvas?.width).toBe(100);
    });

    it('scales the guides together with the content', () => {
        designerStore.addGuide('vertical', 100);
        designerStore.addGuide('horizontal', 25);

        ops.resampleDocument({ width: 100, height: 50, smooth: true });

        expect(guides()).toEqual([
            { orientation: 'vertical', position: 50 },
            { orientation: 'horizontal', position: 12.5 }
        ]);
    });

    it('leaves the document alone when the size is the same', () => {
        designerStore.addGuide('vertical', 100);

        ops.resampleDocument({ width: WIDTH, height: HEIGHT, smooth: true });

        expect(guides()).toEqual([{ orientation: 'vertical', position: 100 }]);
    });
});

describe('canvas resize', () => {
    it('anchors the content to the chosen corner', () => {
        ops.resizeCanvas({ width: 300, height: 200, anchorX: 0, anchorY: 0 });

        expect(designerStore.state.canvasWidth).toBe(300);
        expect(designerStore.state.canvasHeight).toBe(200);
    });

    it('moves the guides together with the layers', () => {
        designerStore.addGuide('vertical', 10);

        ops.resizeCanvas({ width: 300, height: 100, anchorX: 2, anchorY: 1 });

        expect(guides()).toEqual([{ orientation: 'vertical', position: 110 }]);
    });

    it('removes a guide that falls outside the new canvas', () => {
        designerStore.addGuide('vertical', 180);
        designerStore.addGuide('horizontal', 50);

        ops.resizeCanvas({ width: 100, height: 100, anchorX: 0, anchorY: 0 });

        expect(guides()).toEqual([{ orientation: 'horizontal', position: 50 }]);
    });
});

describe('document rotation and flip', () => {
    it('a quarter turn changes the orientation of a guide', () => {
        designerStore.addGuide('vertical', 20);

        ops.transformDocument({ quarterTurns: 1 });

        expect(designerStore.state.canvasWidth).toBe(HEIGHT);
        expect(guides()).toEqual([{ orientation: 'horizontal', position: 20 }]);
    });

    it('a flip moves a guide to the mirrored position', () => {
        designerStore.addGuide('vertical', 20);

        ops.transformDocument({ flipX: true });

        expect(guides()).toEqual([{ orientation: 'vertical', position: WIDTH - 20 }]);
    });
});

describe('arbitrary rotation', () => {
    it('expands the canvas to the bounds of the rotated frame', () => {
        ops.rotateDocument({ angle: 90, smooth: true });

        expect(designerStore.state.canvasWidth).toBe(HEIGHT);
        expect(designerStore.state.canvasHeight).toBe(WIDTH);
    });

    it('an angle that is a multiple of a quarter turn takes the exact path and keeps the guides', () => {
        designerStore.addGuide('vertical', 20);

        ops.rotateDocument({ angle: 180, smooth: true });

        expect(designerStore.state.canvasWidth).toBe(WIDTH);
        expect(guides()).toEqual([{ orientation: 'vertical', position: WIDTH - 20 }]);
    });

    it('an arbitrary angle removes the guides', () => {
        designerStore.addGuide('vertical', 20);

        ops.rotateDocument({ angle: 30, smooth: true });

        expect(guides()).toEqual([]);
        expect(designerStore.state.canvasWidth).toBe(
            Math.round(WIDTH * Math.cos(Math.PI / 6) + HEIGHT * 0.5)
        );
    });

    it('a rotation that would outgrow the image side limit is refused', () => {
        width = 16000;
        height = 9000;

        expect(ops.rotateDocument({ angle: 45, smooth: true })).toBe(false);

        expect([width, height]).toEqual([16000, 9000]);
        expect(steps).toEqual([]);
    });

    it('a zero angle changes nothing', () => {
        ops.rotateDocument({ angle: 0, smooth: true });

        expect(designerStore.state.canvasWidth).toBe(WIDTH);
        expect(designerStore.state.canvasHeight).toBe(HEIGHT);
    });
});

describe('active layer correction', () => {
    /** First pixel of the active layer. */
    function firstPixel(): number[] {
        const context = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        return Array.from(context?.getImageData(0, 0, 1, 1).data ?? []);
    }

    it('the preview leaves the layer alone, and "Apply" writes the correction at full resolution', () => {
        const before = firstPixel();
        expect(ops.beginAdjustment()).toBe(true);

        ops.previewAdjustment({ kind: 'invert' });
        expect(firstPixel()).toEqual(before);

        ops.commitAdjustment({ kind: 'invert' });
        expect(firstPixel()).toEqual([
            255 - before[0],
            255 - before[1],
            255 - before[2],
            before[3]
        ]);
    });

    it('cancel leaves the layer as it was', () => {
        const before = firstPixel();
        ops.beginAdjustment();
        ops.previewAdjustment({ kind: 'invert' });
        ops.cancelAdjustment();
        expect(firstPixel()).toEqual(before);
    });

    it('a spatial filter is computed off the UI thread while the document is marked busy', async () => {
        offThread.available = true;
        const before = firstPixel();
        ops.beginAdjustment();
        ops.previewAdjustment(defaultFilter('gaussianBlur'));

        const committing = ops.commitAdjustment(defaultFilter('gaussianBlur'));
        expect(designerStore.state.isProcessing).toBe(true);
        ops.cancelAdjustment();
        expect(firstPixel()).toEqual(before);
        offThread.release();
        await committing;

        expect(firstPixel()).toEqual([7, 7, 7, 7]);
        expect(designerStore.state.isProcessing).toBe(false);
        expect(steps).toEqual(['filter']);
    });

    it('a filter result for pixels that changed during the computation is not written', async () => {
        offThread.available = true;
        const before = firstPixel();
        ops.beginAdjustment();

        const committing = ops.commitAdjustment(defaultFilter('gaussianBlur'));
        bumpLayerPixels(designerStore.getActiveLayer()!.id);
        offThread.release();
        await committing;

        expect(firstPixel()).toEqual(before);
        expect(steps).toEqual(['discard']);
        expect(designerStore.state.isProcessing).toBe(false);
    });
});

describe('correction within the selection bounds', () => {
    const SOFT: SelectionData = {
        type: 'rectangle',
        bounds: { x: 70, y: 35, width: 40, height: 25 },
        feather: 6,
        antiAlias: true
    };

    const SELECTIONS: { name: string; selection: SelectionData | null }[] = [
        { name: 'soft selection', selection: SOFT },
        { name: 'inverted selection', selection: { ...SOFT, inverted: true } },
        {
            name: 'empty selection',
            selection: {
                type: 'mask',
                bounds: { x: 50, y: 20, width: 30, height: 30 },
                mask: createMask(WIDTH, HEIGHT),
                feather: 0,
                antiAlias: true,
                inverted: false
            }
        },
        {
            name: 'selection at the document edge',
            selection: { ...SOFT, bounds: { x: -10, y: 80, width: 40, height: 30 }, feather: 4 }
        },
        { name: 'no selection', selection: null }
    ];

    const CORRECTIONS: Correction[] = [
        { kind: 'invert' },
        { kind: 'posterize', levels: 4 },
        defaultCorrection('gradientFill'),
        defaultFilter('addNoise'),
        { kind: 'gaussianBlur', radius: 3 },
        { kind: 'median', radius: 2 },
        { kind: 'motionBlur', angle: 30, distance: 12 },
        { kind: 'pixelate', cellSize: 6 },
        { kind: 'surfaceBlur', radius: 3, threshold: 60 }
    ];

    function layerContext() {
        const context = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!context) throw new Error('the background has no canvas');
        return context;
    }

    /** A varied layer; transparent pixels have zero color, as in a premultiplied canvas. */
    function paintTexture(): void {
        const context = layerContext();
        const image = context.createImageData(WIDTH, HEIGHT);
        for (let y = 0; y < HEIGHT; y++) {
            for (let x = 0; x < WIDTH; x++) {
                const pixel =
                    (x + y) % 7 === 0
                        ? [0, 0, 0, 0]
                        : [
                              (x * 37 + y * 11) % 256,
                              (x * 5 + y * 71) % 256,
                              (x * y * 13) % 256,
                              255 - ((x * 3 + y * 7) % 160)
                          ];
                image.data.set(pixel, (y * WIDTH + x) * 4);
            }
        }
        context.putImageData(image, 0, 0);
    }

    function layerBytes(): number[] {
        return Array.from(layerContext().getImageData(0, 0, WIDTH, HEIGHT).data);
    }

    /** Index of the first differing byte; a full diff of two frames would take minutes to print. */
    function firstMismatch(actual: number[], expected: number[]): number {
        return actual.findIndex((byte, index) => byte !== expected[index]);
    }

    /** Reference: computed over the whole layer, replaced through a document-wide selection. */
    function appliedToWholeLayer(value: Correction, selection: SelectionData | null): number[] {
        const source = layerContext().getImageData(0, 0, WIDTH, HEIGHT);
        const result = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
        const corrected = new OffscreenCanvas(WIDTH, HEIGHT);
        if (!result) throw new Error('no canvas to compare against');
        result.putImageData(source, 0, 0);
        const pixels = layerContext().getImageData(0, 0, WIDTH, HEIGHT);
        applyCorrection(pixels, value);
        corrected.getContext('2d')?.putImageData(pixels, 0, 0);
        if (selection) replaceThroughSelection(result, corrected, selection, WIDTH, HEIGHT);
        else result.putImageData(pixels, 0, 0);
        return Array.from(result.getImageData(0, 0, WIDTH, HEIGHT).data);
    }

    function commit(value: Correction, selection: SelectionData | null): Promise<void> {
        designerStore.setSelection(selection);
        ops.beginAdjustment();
        ops.previewAdjustment(value);
        return ops.commitAdjustment(value);
    }

    describe.each(SELECTIONS)('$name', ({ selection }) => {
        it.each(CORRECTIONS)(
            '$kind matches the computation over the whole layer',
            async (value) => {
                paintTexture();
                const expected = appliedToWholeLayer(value, selection);

                await commit(value, selection);

                expect(firstMismatch(layerBytes(), expected)).toBe(-1);
            }
        );

        it('auto levels over the whole layer match the computation over the whole layer', async () => {
            paintTexture();
            const histograms = channelHistograms(new Uint8ClampedArray(layerBytes()));
            const value = autoAdjustment('levels', 'color', histograms);
            if (!value) throw new Error('auto levels were not built');
            const expected = appliedToWholeLayer(value, selection);

            await commit(value, selection);

            expect(firstMismatch(layerBytes(), expected)).toBe(-1);
        });
    });

    it('the selection bounds with a margin for neighbors are sent to the filter worker', async () => {
        offThread.available = true;
        const filter: Correction = { kind: 'gaussianBlur', radius: 3 };
        const bounds = selectionBounds(SOFT, WIDTH, HEIGHT);
        const reach = filterReach(filter);

        const committing = commit(filter, SOFT);
        offThread.release();
        await committing;

        expect(offThread.jobs).toEqual([
            {
                width: bounds.width + 2 * reach,
                height: bounds.height + 2 * reach,
                frame: { x: bounds.x - reach, y: bounds.y - reach, scale: 1 },
                document: { width: WIDTH, height: HEIGHT }
            }
        ]);
    });
});

describe('color inversion within a selection', () => {
    it('the layer stays opaque on a feathered edge', () => {
        const context = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!context) throw new Error('the background has no canvas');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, WIDTH, HEIGHT);
        designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 128), true));

        ops.invertColors();

        const [red, , , alpha] = Array.from(context.getImageData(5, 5, 1, 1).data);
        expect(alpha).toBe(255);
        expect(red).toBeGreaterThan(120);
        expect(red).toBeLessThan(135);
    });

    it.each([0, 1, 2])(
        'without a 2D context after %i canvases the layer keeps its pixels and no step is written',
        (contexts) => {
            const context = designerStore.getActiveLayer()?.canvas?.getContext('2d');
            if (!context) throw new Error('the background has no canvas');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, WIDTH, HEIGHT);
            designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 128), true));

            expect(() => withContextLimit(contexts, () => ops.invertColors())).toThrow(
                CanvasContextError
            );

            expect([...context.getImageData(5, 5, 1, 1).data]).toEqual([255, 255, 255, 255]);
            expect(steps).toEqual(['discard']);
        }
    );
});

describe('document transform without a 2D context', () => {
    /** A raster with a mask, then a smart object with a filter mask. */
    function layeredDocument(): void {
        const background = designerStore.state.layers[0];
        const context = background.canvas?.getContext('2d');
        if (!context) throw new Error('the background has no canvas');
        context.fillStyle = '#ff0000';
        context.fillRect(0, 0, WIDTH, HEIGHT);
        designerStore.addLayerMask(background.id);
        const mask = new OffscreenCanvas(WIDTH, HEIGHT);
        mask.getContext('2d');
        designerStore.addVectorLayer('smart', {
            kind: 'smart',
            smart: {
                ...newSmartObject(new OffscreenCanvas(4, 4), translation(0, 0)),
                filterMask: sharedSurface(mask)
            }
        });
        designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 255), true));
    }

    it.each([0, 1, 2, 3, 4])(
        'after %i canvases the layers, size, selection and revision stay as they were',
        (contexts) => {
            layeredDocument();
            const { layers, selection, revision } = designerStore.state;

            expect(() =>
                withContextLimit(contexts, () =>
                    ops.resampleDocument({ width: 100, height: 50, smooth: true })
                )
            ).toThrow(CanvasContextError);

            expect(designerStore.state.layers).toBe(layers);
            expect(designerStore.state.selection).toBe(selection);
            expect(designerStore.state.revision).toBe(revision);
            expect([width, height]).toEqual([WIDTH, HEIGHT]);
            expect(designerStore.state.canvasWidth).toBe(WIDTH);
            expect(steps).toEqual([]);
        }
    );
});

describe('locked layer and the selection commands', () => {
    it.each(['deleteSelection', 'cutSelection', 'layerViaCut'] as const)(
        '%s changes neither pixels, nor history, nor the clipboard',
        async (command) => {
            const layer = designerStore.state.layers[0];
            const context = layer.canvas?.getContext('2d');
            if (!context) throw new Error('the background has no canvas');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, WIDTH, HEIGHT);
            const earlier = new OffscreenCanvas(2, 2);
            clipboard.copy(earlier, { x: 0, y: 0, width: 2, height: 2 });
            designerStore.setLayerLocked(layer.id, true);
            designerStore.setSelection({
                type: 'rectangle',
                bounds: { x: 0, y: 0, width: 50, height: HEIGHT },
                feather: 0,
                antiAlias: true
            });

            ops[command]();

            expect(context.getImageData(10, 10, 1, 1).data[3]).toBe(255);
            expect(designerStore.state.layers).toHaveLength(1);
            expect(steps).toEqual([]);
            expect((await clipboard.current())?.canvas).toBe(earlier);
        }
    );
});

describe('new layer from a selection', () => {
    it('copies only the selected area and clears the selection, as in Photoshop', () => {
        const background = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!background) throw new Error('the background has no canvas');
        background.fillStyle = '#ffffff';
        background.fillRect(0, 0, WIDTH, HEIGHT);
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 50, height: HEIGHT },
            feather: 0,
            antiAlias: true
        });

        ops.layerViaCopy();

        const copy = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        expect(designerStore.state.layers).toHaveLength(2);
        expect(copy?.getImageData(10, 10, 1, 1).data[3]).toBe(255);
        expect(copy?.getImageData(100, 10, 1, 1).data[3]).toBe(0);
        expect(designerStore.state.selection).toBeNull();
    });

    it('a cut allocates only the selection size and moves the pixels', () => {
        const background = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!background) throw new Error('the background has no canvas');
        background.fillStyle = '#ffffff';
        background.fillRect(0, 0, WIDTH, HEIGHT);
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 20, y: 30, width: 8, height: 6 },
            feather: 0,
            antiAlias: true
        });
        const sizes: string[] = [];
        const Canvas = globalThis.OffscreenCanvas;
        vi.stubGlobal(
            'OffscreenCanvas',
            class extends Canvas {
                constructor(canvasWidth: number, canvasHeight: number) {
                    super(canvasWidth, canvasHeight);
                    sizes.push(`${canvasWidth}x${canvasHeight}`);
                }
            }
        );

        ops.layerViaCut();
        vi.unstubAllGlobals();

        // The full-size canvas is the new layer itself.
        expect(sizes).toEqual(['8x6', `${WIDTH}x${HEIGHT}`]);
        const cut = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        expect(cut?.getImageData(21, 31, 1, 1).data[3]).toBe(255);
        expect(cut?.getImageData(19, 31, 1, 1).data[3]).toBe(0);
        expect(background.getImageData(21, 31, 1, 1).data[3]).toBe(0);
        expect(background.getImageData(19, 31, 1, 1).data[3]).toBe(255);
    });

    it('without a selection there is nothing to cut: the layer and document do not change', () => {
        const background = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!background) throw new Error('the background has no canvas');
        background.fillStyle = '#ffffff';
        background.fillRect(0, 0, WIDTH, HEIGHT);

        ops.layerViaCut();

        expect(designerStore.state.layers).toHaveLength(1);
        expect(background.getImageData(10, 10, 1, 1).data[3]).toBe(255);
    });

    it('an adjustment layer is copied whole even with a selection, and there is nothing to cut from it', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');
        const selection = {
            type: 'rectangle' as const,
            bounds: { x: 0, y: 0, width: 50, height: HEIGHT },
            feather: 0,
            antiAlias: true
        };
        designerStore.setSelection(selection);

        ops.layerViaCut();
        expect(designerStore.state.layers).toHaveLength(2);

        ops.layerViaCopy();
        const [, original, copy] = designerStore.state.layers;
        expect(designerStore.state.layers).toHaveLength(3);
        expect(copy.kind).toBe('adjustment');
        expect(copy.adjustment).toEqual(original.adjustment);
        expect(designerStore.state.activeLayerId).toBe(copy.id);
        expect(designerStore.state.selection?.bounds).toEqual(selection.bounds);
    });
});

describe('paste', () => {
    const SELECTION = {
        type: 'rectangle' as const,
        bounds: { x: 100, y: 40, width: 40, height: 20 },
        feather: 0,
        antiAlias: true
    };

    /** Puts an opaque 10×10 square taken from (0, 0) into the designer clipboard. */
    function copySquare(): void {
        const square = new OffscreenCanvas(10, 10);
        const context = square.getContext('2d');
        if (!context) throw new Error('the square has no context');
        context.fillStyle = '#ff0000';
        context.fillRect(0, 0, 10, 10);
        clipboard.copy(square, { x: 0, y: 0, width: 10, height: 10 });
    }

    function pastedAlphaAt(x: number, y: number): number | undefined {
        return designerStore.getActiveLayer()?.canvas?.getContext('2d')?.getImageData(x, y, 1, 1)
            .data[3];
    }

    it('with a selection it is placed at the selection center and clears the selection', async () => {
        copySquare();
        designerStore.setSelection(SELECTION);

        await ops.pasteClipboard('paste');

        expect(designerStore.state.layers).toHaveLength(2);
        expect(pastedAlphaAt(115, 45)).toBe(255);
        expect(pastedAlphaAt(5, 5)).toBe(0);
        expect(designerStore.state.selection).toBeNull();
    });

    it('"Paste in Place" returns the cutout to its original position even with a selection', async () => {
        copySquare();
        designerStore.setSelection(SELECTION);

        await ops.pasteClipboard('inPlace');

        expect(pastedAlphaAt(5, 5)).toBe(255);
        expect(pastedAlphaAt(115, 45)).toBe(0);
        expect(designerStore.state.selection).toBeNull();
    });

    it('"Paste Into" places at the selection center on a layer with a mask built from it', async () => {
        copySquare();
        designerStore.setSelection(SELECTION);

        await ops.pasteClipboard('into');

        const layer = designerStore.getActiveLayer();
        const mask = layer?.mask?.getContext('2d');
        expect(pastedAlphaAt(115, 45)).toBe(255);
        expect(mask?.getImageData(110, 50, 1, 1).data[3]).toBe(255);
        expect(mask?.getImageData(10, 10, 1, 1).data[3]).toBe(0);
        expect(designerStore.targetsMask(layer ?? null)).toBe(false);
        expect(designerStore.state.selection).toBeNull();
    });

    it('holds the document until the clipboard answers and pastes only into the same one', async () => {
        copySquare();
        const save = (action: string) =>
            designerStore.pushHistory({ action, layerSnapshots: {} } as never);
        save('open');

        const pasting = ops.pasteClipboard('paste');
        expect(designerStore.beginProcessing()).toBeNull();
        newDocument();
        save('open');
        await pasting;

        expect(designerStore.state.layers).toHaveLength(1);
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('"Paste Into" without a selection does nothing', async () => {
        copySquare();

        await ops.pasteClipboard('into');

        expect(designerStore.state.layers).toHaveLength(1);
    });
});

describe('color range', () => {
    const RED = { r: 255, g: 0, b: 0 };

    /** The active layer's left half is red, the right half blue. */
    function paintHalves(): void {
        const context = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!context) throw new Error('the background has no canvas');
        context.fillStyle = '#ff0000';
        context.fillRect(0, 0, WIDTH / 2, HEIGHT);
        context.fillStyle = '#0000ff';
        context.fillRect(WIDTH / 2, 0, WIDTH / 2, HEIGHT);
    }

    function options(samples = [RED]) {
        return { source: 'sampled' as const, samples, excluded: [], fuzziness: 10, invert: false };
    }

    it('combines with the selection using the mode from the options bar', () => {
        paintHalves();
        designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 255), true));
        designerStore.setToolOption('selectionMode', 'subtract');

        ops.applyColorRange(options(), 'selection');

        const selection = designerStore.state.selection;
        if (!selection) throw new Error('the selection disappeared');
        const mask = rasterizeSelection(selection, WIDTH, HEIGHT);
        expect(mask.data[5 * WIDTH + 10]).toBe(0);
        expect(mask.data[5 * WIDTH + WIDTH - 10]).toBe(255);
    });

    it('in a layer mask it replaces the mask coverage entirely', () => {
        paintHalves();
        const layerId = designerStore.state.activeLayerId ?? '';
        designerStore.addLayerMask(layerId);

        ops.applyColorRange({ ...options(), invert: true }, 'mask');

        const mask = designerStore.getActiveLayer()?.mask?.getContext('2d');
        const alphaAt = (x: number) => mask?.getImageData(x, 5, 1, 1).data[3];
        expect(alphaAt(10)).toBe(0);
        expect(alphaAt(WIDTH - 10)).toBe(255);
    });
});

describe('selection and mask', () => {
    const SELECTION = {
        type: 'rectangle' as const,
        bounds: { x: 50, y: 20, width: 100, height: 60 },
        feather: 0,
        antiAlias: true
    };
    const FEATHERED = {
        radius: 0,
        smartRadius: false,
        smooth: 0,
        feather: 8,
        contrast: 0,
        shiftEdge: 0
    };

    function paintBackground(): void {
        const context = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!context) throw new Error('the background has no canvas');
        context.fillStyle = '#ff0000';
        context.fillRect(0, 0, WIDTH, HEIGHT);
    }

    it('without a selection there is nothing to refine', () => {
        expect(ops.beginRefineEdge()).toBeNull();
    });

    it('outputs the refined edge to a selection', async () => {
        designerStore.setSelection(SELECTION);
        ops.beginRefineEdge();

        await ops.applyRefineEdge({ options: FEATHERED, output: 'selection', decontaminate: null });

        const selection = designerStore.state.selection;
        if (!selection) throw new Error('the selection disappeared');
        const mask = rasterizeSelection(selection, WIDTH, HEIGHT);
        expect(mask.data[50 * WIDTH + 50]).toBeGreaterThan(0);
        expect(mask.data[50 * WIDTH + 50]).toBeLessThan(255);
        expect(mask.data[50 * WIDTH + 100]).toBe(255);
    });

    it('puts the soft edge into the layer mask and clears the selection', async () => {
        paintBackground();
        designerStore.setSelection(SELECTION);
        ops.beginRefineEdge();

        await ops.applyRefineEdge({ options: FEATHERED, output: 'layerMask', decontaminate: null });

        const mask = designerStore.getActiveLayer()?.mask?.getContext('2d');
        const alphaAt = (x: number) => mask?.getImageData(x, 50, 1, 1).data[3] ?? -1;
        expect(alphaAt(10)).toBe(0);
        expect(alphaAt(50)).toBeGreaterThan(0);
        expect(alphaAt(50)).toBeLessThan(255);
        expect(alphaAt(100)).toBe(255);
        expect(designerStore.state.layers).toHaveLength(1);
        expect(designerStore.state.selection).toBeNull();
        expect(steps).toEqual(['refineEdge']);
    });

    it.each(['layerMask', 'newLayerWithMask'] as const)(
        'output "%s" without a 2D context leaves the document as it was',
        async (output) => {
            paintBackground();
            designerStore.addLayerMask(designerStore.state.activeLayerId ?? '');
            designerStore.setSelection(SELECTION);
            ops.beginRefineEdge();
            const { layers, selection } = designerStore.state;
            const refused = vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockReturnValue(null);

            await ops.applyRefineEdge({ options: FEATHERED, output, decontaminate: null });
            refused.mockRestore();

            expect(designerStore.state.layers).toBe(layers);
            expect(designerStore.state.selection).toBe(selection);
            expect(steps).toEqual([]);
        }
    );

    it('with color decontamination it outputs to a new layer with a mask and hides the original', async () => {
        paintBackground();
        designerStore.setSelection(SELECTION);
        const source = designerStore.state.activeLayerId;
        expect(ops.beginRefineEdge()).toEqual({ layerMask: true, newLayer: true });

        await ops.applyRefineEdge({ options: FEATHERED, output: 'selection', decontaminate: 100 });

        const [original, copy] = designerStore.state.layers;
        expect(original.id).toBe(source);
        expect(original.visible).toBe(false);
        expect(copy.mask).not.toBeNull();
        expect(copy.canvas?.getContext('2d')?.getImageData(100, 50, 1, 1).data[0]).toBe(255);
        expect(designerStore.state.activeLayerId).toBe(copy.id);
        expect(designerStore.state.selection).toBeNull();
    });
});

describe('quick mask', () => {
    it('without a selection it enters with the document open, exit turns what was painted into a selection', () => {
        ops.toggleQuickMask();

        expect(designerStore.state.quickMask).toBe(true);
        const open = designerStore.state.selection;
        if (!open) throw new Error('there is no selection');
        expect(rasterizeSelection(open, WIDTH, HEIGHT).data.every((value) => value === 255)).toBe(
            true
        );

        const painted = createMask(WIDTH, HEIGHT);
        painted.data.fill(255, 0, WIDTH * 10);
        designerStore.setSelection(selectionFromMask(painted, true));
        ops.toggleQuickMask();

        expect(designerStore.state.quickMask).toBe(false);
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 0,
            y: 0,
            width: WIDTH,
            height: 10
        });
    });
});

describe('path fill', () => {
    /** A closed rectangular path over the document's left half. */
    function addLeftHalfPath(): string {
        const corner = (x: number, y: number) => ({ point: { x, y }, in: null, out: null });
        designerStore.addPath(
            [corner(0, 0), corner(WIDTH / 2, 0), corner(WIDTH / 2, HEIGHT), corner(0, HEIGHT)],
            true
        );
        return designerStore.state.activePathId ?? '';
    }

    function alphaAt(context: OffscreenCanvasRenderingContext2D | null | undefined, x: number) {
        return context?.getImageData(x, 5, 1, 1).data[3];
    }

    it('is clipped by the selection with the coverage of its feathered edge', () => {
        designerStore.addLayer('Layer');
        const pathId = addLeftHalfPath();
        designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 128), true));

        ops.fillPath(pathId);

        const layer = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        expect(alphaAt(layer, 10)).toBeGreaterThan(120);
        expect(alphaAt(layer, 10)).toBeLessThan(135);
        expect(alphaAt(layer, WIDTH - 10)).toBe(0);
    });

    it('in a layer mask it hides the layer only inside the selection', () => {
        designerStore.addLayer('Layer');
        designerStore.addLayerMask(designerStore.state.activeLayerId ?? '');
        const pathId = addLeftHalfPath();
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 50, height: HEIGHT },
            feather: 0,
            antiAlias: true
        });

        ops.fillPath(pathId);

        const mask = designerStore.getActiveLayer()?.mask?.getContext('2d');
        expect(alphaAt(mask, 10)).toBe(0);
        expect(alphaAt(mask, 70)).toBe(255);
    });

    it('in quick mask it paints the selection, not the layer', () => {
        const background = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        const before = alphaAt(background, 10);
        const pathId = addLeftHalfPath();
        ops.toggleQuickMask();

        ops.fillPath(pathId);

        const selection = designerStore.state.selection;
        if (!selection) throw new Error('the selection disappeared');
        const coverage = rasterizeSelection(selection, WIDTH, HEIGHT);
        expect(coverage.data[5 * WIDTH + 10]).toBe(0);
        expect(coverage.data[5 * WIDTH + WIDTH - 10]).toBe(255);
        expect(alphaAt(background, 10)).toBe(before);
    });
});

describe('pixel editing of a vector layer', () => {
    /** A gray 6×6 square with its corner at (4, 4); the fake canvas fills only rectangles. */
    function addSquare(): string {
        const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false };
        designerStore.addVectorLayer('Square', {
            kind: 'shape',
            shape: newShape('rectangle', options, '#808080', { x: 4, y: 4, width: 6, height: 6 })
        });
        return designerStore.state.activeLayerId ?? '';
    }

    function layer(id: string): Layer | undefined {
        return designerStore.state.layers.find((item) => item.id === id);
    }

    const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 255), true));
    });

    it('delete first asks about rasterizing and then erases the raster', async () => {
        const id = addSquare();

        ops.deleteSelection();
        expect(confirmStore.current).not.toBeNull();
        expect(layer(id)?.canvas).toBeNull();

        confirmStore.settle(true);
        await settled();

        const canvas = layer(id)?.canvas;
        expect(canvas).toBeTruthy();
        expect(canvas?.getContext('2d')?.getImageData(5, 5, 1, 1).data[3]).toBe(0);
    });

    it('declining rasterization keeps the layer vector', async () => {
        const id = addSquare();

        ops.invertColors();
        confirmStore.settle(false);
        await settled();

        expect(layer(id)?.kind).toBe('shape');
        expect(layer(id)?.canvas).toBeNull();
    });

    it('copy takes the pixels of the layer itself without asking', () => {
        addSquare();

        expect(ops.copySelection()).toBe(true);

        expect(confirmStore.current).toBeNull();
        const stored = clipboard.stored();
        const pixel = stored?.canvas.getContext('2d')?.getImageData(5, 5, 1, 1).data;
        expect(Array.from(pixel ?? [])).toEqual([0x80, 0x80, 0x80, 255]);
    });
});

describe('placing an image', () => {
    it('creates an active layer named after the file above the previous one', () => {
        const background = designerStore.state.activeLayerId;

        expect(ops.placeImage(new OffscreenCanvas(10, 10), 10, 10, 'cat')).toBe(true);

        expect(designerStore.state.layers).toHaveLength(2);
        expect(designerStore.getActiveLayer()?.name).toBe('cat');
        expect(designerStore.state.activeLayerId).not.toBe(background);
    });

    it('does not place an empty image', () => {
        expect(ops.placeImage(new OffscreenCanvas(1, 1), 0, 10, 'empty')).toBe(false);
        expect(designerStore.state.layers).toHaveLength(1);
    });

    /** The canvas fit goes into the matrix; the source keeps its own resolution. */
    it('as a smart object it stores the whole image and fits it with a matrix', () => {
        const image = new OffscreenCanvas(WIDTH * 4, HEIGHT * 2);

        ops.placeImage(image, image.width, image.height, 'panorama');

        const placed = designerStore.getActiveLayer();
        expect(placed).toMatchObject({ kind: 'smart', canvas: null });
        expect(placed?.smart?.source.canvas.width).toBe(WIDTH * 4);
        expect(placed?.smart?.transform).toEqual([0.25, 0, 0, 0.25, 0, HEIGHT / 4]);
    });

    it('without the setting it places the image as a raster layer', () => {
        settingsStore.state.designer.placeAsSmartObject = false;
        try {
            ops.placeImage(new OffscreenCanvas(10, 10), 10, 10, 'cat');
        } finally {
            settingsStore.state.designer.placeAsSmartObject = true;
        }

        expect(designerStore.getActiveLayer()).toMatchObject({ kind: 'raster', smart: null });
    });
});

describe('cropping', () => {
    it('moves the guides and removes those outside the frame', () => {
        designerStore.addGuide('vertical', 30);
        designerStore.addGuide('vertical', 150);

        ops.cropDocument({ x: 20, y: 0, width: 100, height: 100 });

        expect(guides()).toEqual([{ orientation: 'vertical', position: 10 }]);
    });

    it('moves pen paths together with their control points', () => {
        designerStore.addPath(
            [
                { point: { x: 30, y: 40 }, in: null, out: { x: 50, y: 40 } },
                { point: { x: 90, y: 60 }, in: { x: 70, y: 60 }, out: null }
            ],
            false
        );
        const active = designerStore.state.activePathId;

        ops.cropDocument({ x: 20, y: 10, width: 100, height: 80 });

        expect(designerStore.state.activePathId).toBe(active);
        expect(designerStore.state.paths[0].nodes).toEqual([
            { point: { x: 10, y: 30 }, in: null, out: { x: 30, y: 30 } },
            { point: { x: 70, y: 50 }, in: { x: 50, y: 50 }, out: null }
        ]);
    });

    it('a tilted frame yields a document of exactly its size and removes the guides', () => {
        designerStore.addGuide('vertical', 30);

        ops.cropDocument({ x: 40.5, y: 20, width: 119, height: 60 }, 4.5);

        expect(designerStore.state.canvasWidth).toBe(119);
        expect(designerStore.state.canvasHeight).toBe(60);
        expect(designerStore.state.layers[0].canvas?.width).toBe(119);
        expect(guides()).toEqual([]);
    });
});

describe('perspective crop', () => {
    const TRAPEZOID = [
        { x: 60, y: 10 },
        { x: 140, y: 10 },
        { x: 190, y: 90 },
        { x: 10, y: 90 }
    ];

    it('takes the longest sides of the quadrilateral as the frame sides', () => {
        ops.perspectiveCropDocument(TRAPEZOID);

        expect(designerStore.state.canvasWidth).toBe(180);
        expect(designerStore.state.canvasHeight).toBe(Math.round(Math.hypot(50, 80)));
        expect(designerStore.state.layers[0].canvas?.width).toBe(180);
    });

    it('transforms the selection with the same transformation as the layers', () => {
        designerStore.setSelection(selectionFromMask(createMask(WIDTH, HEIGHT, 255), true));

        ops.perspectiveCropDocument(TRAPEZOID);

        const selection = designerStore.state.selection;
        if (!selection) throw new Error('the selection was lost');
        const { canvasWidth, canvasHeight } = designerStore.state;
        const mask = rasterizeSelection(selection, canvasWidth, canvasHeight);
        expect(mask.data.every((value) => value === 255)).toBe(true);
    });

    it('maps the quadrilateral corners to the frame corners and transforms pen paths', () => {
        designerStore.addPath(
            TRAPEZOID.map((point) => ({ point, in: null, out: null })),
            true
        );

        ops.perspectiveCropDocument(TRAPEZOID);

        const { canvasWidth, canvasHeight } = designerStore.state;
        const corners = designerStore.state.paths[0].nodes.map(({ point }) => point);
        const expected = [
            { x: 0, y: 0 },
            { x: canvasWidth, y: 0 },
            { x: canvasWidth, y: canvasHeight },
            { x: 0, y: canvasHeight }
        ];
        corners.forEach((corner, index) => {
            expect(corner.x).toBeCloseTo(expected[index].x, 6);
            expect(corner.y).toBeCloseTo(expected[index].y, 6);
        });
    });

    it('a twisted quadrilateral leaves the document alone', () => {
        ops.perspectiveCropDocument([TRAPEZOID[0], TRAPEZOID[2], TRAPEZOID[1], TRAPEZOID[3]]);

        expect(designerStore.state.canvasWidth).toBe(WIDTH);
        expect(designerStore.state.canvasHeight).toBe(HEIGHT);
    });
});
