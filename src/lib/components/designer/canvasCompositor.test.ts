import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
    getDefaultToolOptions,
    type BlendIfChannel,
    type BlendIfChannelKey,
    type BlendIfRange,
    type BlendMode,
    type GroupBlendMode,
    type Layer,
    type LayerStyle,
    type PixelRect
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { DEFAULT_LAYER_STYLE, withEffect } from './layerStyleFormat';
import { styleReadsPixels } from './layerStyles';
import { newShape } from './vectorOptions';
import { FakeCanvas, installFakeCanvas, withContextLimit } from './history/fakeCanvas';
import { CanvasContextError } from './canvas2d';
import { releaseScratchBuffers } from './scratchBuffers';
import { applyAdjustment } from './adjustments';
import { defaultFilter, type Filter } from './filters';
import { mergeLayerDown, rasterizeLayer } from './layerOps.svelte';
import { newSmartFilter, newSmartObject, sharedSurface, suspendSmartFilters } from './smartObjects';
import { convertToSmartObject } from './smartObjectOps';
import { newColorizeMask } from './colorizeMask';
import { createHistoryOps } from './history/historyOps';
import { bumpAllLayerPixels, bumpLayerPixels } from './pixelRevisions';
import { newCloneLayer, withCloneDamage } from './cloneLayers';
import { translation } from './vectorLayers';
import {
    compositeLayers,
    createCompositePool,
    pruneLayerCaches,
    documentSource,
    getCompositeDataUrl,
    getCompositePng,
    type CompositeDamage,
    type CompositePool,
    type CompositeSource
} from './canvasCompositor';

vi.mock('./adjustments', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./adjustments')>();
    return { ...actual, applyAdjustment: vi.fn(actual.applyAdjustment) };
});

installFakeCanvas();

// A snapshot can be requested while the canvases are still zero-size.
describe('snapshot of an uninitialized document', () => {
    function emptyCanvas(): HTMLCanvasElement {
        const canvas = document.createElement('canvas');
        canvas.width = 0;
        canvas.height = 0;
        return canvas;
    }

    /** jsdom does not draw, so this checks the flatten aborts before a surface is created. */
    function snapshot(main: HTMLCanvasElement | undefined, width: number, height: number) {
        const createElement = vi.spyOn(document, 'createElement');
        try {
            return {
                url: getCompositeDataUrl(main, width, height),
                drawn: createElement.mock.calls.length > 0
            };
        } finally {
            createElement.mockRestore();
        }
    }

    it('a zero-sized document has nothing to composite', () => {
        expect(snapshot(emptyCanvas(), 0, 0)).toEqual({ url: '', drawn: false });
    });

    it('the document size is known but the canvas is still empty, so there is nothing to composite', () => {
        expect(snapshot(emptyCanvas(), 1000, 1000)).toEqual({ url: '', drawn: false });
    });

    it('there is no canvas at all, so there is nothing to composite', () => {
        expect(snapshot(undefined, 1000, 1000)).toEqual({ url: '', drawn: false });
    });
});

const SIZE = 32;

function fill(layerId: string, color: string, rect: PixelRect): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    const ctx = layer?.canvas?.getContext('2d');
    if (!ctx) throw new Error(`no layer ${layerId}`);
    ctx.fillStyle = color;
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
}

/** Full rebuild of a `SIZE` document in a fresh pool. */
function composite(): Uint8ClampedArray {
    const ctx = new OffscreenCanvas(SIZE, SIZE).getContext('2d');
    if (!ctx) throw new Error('no context');
    compositeLayers(ctx, SIZE, SIZE, { pool: createCompositePool() });
    return ctx.getImageData(0, 0, SIZE, SIZE).data;
}

function pixelOf(data: Uint8ClampedArray, x: number, y: number): number[] {
    const offset = (y * SIZE + x) * 4;
    return [...data.subarray(offset, offset + 4)];
}

function stroked(width: number, color: string, opacity: number): LayerStyle {
    return withEffect(DEFAULT_LAYER_STYLE, 'stroke', { enabled: true, width, color, opacity });
}

/** Empty background with a layer holding rectangle `rect` above it. */
function singleLayerDocument(rect: PixelRect): string {
    designerStore.activate('', SIZE, SIZE);
    designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
    designerStore.addLayer('base');
    const base = designerStore.state.activeLayerId ?? '';
    fill(base, '#ff0000', rect);
    return base;
}

describe('flattened document for a file', () => {
    beforeEach(() => {
        vi.spyOn(document, 'createElement').mockImplementation(() => {
            const canvas = new FakeCanvas(SIZE, SIZE);
            return Object.assign(canvas, {
                toBlob: (done: BlobCallback) => done(new Blob([new Uint8Array(canvas.data)]))
            }) as unknown as HTMLCanvasElement;
        });
    });

    afterEach(() => vi.restoreAllMocks());

    function filePixels(size?: { width: number; height: number }): Promise<Uint8Array> {
        const main = new FakeCanvas(SIZE, SIZE) as unknown as HTMLCanvasElement;
        return getCompositePng(main, SIZE, SIZE, size);
    }

    it('does not depend on mask-only display', async () => {
        const base = singleLayerDocument({ x: 8, y: 8, width: 16, height: 16 });
        designerStore.addLayerMask(base);
        const before = await filePixels();

        designerStore.toggleMaskVisible(base);

        expect(await filePixels()).toEqual(before);
    });

    it.each([
        ['the output canvas', 0],
        ['the flatten buffer', 1],
        ['the clipped layer', 2]
    ])('is refused without a 2D context for %s', async (_name, contexts) => {
        const base = singleLayerDocument({ x: 8, y: 8, width: 16, height: 16 });
        designerStore.addLayerMask(base);
        releaseScratchBuffers();

        const file = withContextLimit(contexts, () => filePixels());

        await expect(file).rejects.toThrow(CanvasContextError);
    });

    it('is refused without a 2D context for the scaled copy', async () => {
        singleLayerDocument({ x: 8, y: 8, width: 16, height: 16 });
        await filePixels();

        const file = withContextLimit(1, () => filePixels({ width: 16, height: 16 }));

        await expect(file).rejects.toThrow(CanvasContextError);
    });
});

describe('layer stroke', () => {
    it('a translucent stroke does not darken where silhouette copies overlap', () => {
        const base = singleLayerDocument({ x: 8, y: 8, width: 16, height: 16 });
        designerStore.setLayerStyle(base, stroked(3, '#00ff00', 50));

        const image = composite();
        expect(pixelOf(image, 6, 12)).toEqual([0, 255, 0, 128]);
        expect(pixelOf(image, 6, 6)).toEqual([0, 255, 0, 128]);
    });

    it('the stroke of a single point is a solid disc, not a ring', () => {
        const base = singleLayerDocument({ x: 16, y: 16, width: 1, height: 1 });
        designerStore.setLayerStyle(base, stroked(3, '#00ff00', 100));

        expect(pixelOf(composite(), 16, 15)).toEqual([0, 255, 0, 255]);
    });
});

// Effects are built from layer alpha. Fixture: a red 16×16 square on an empty document.
describe('layer style effects', () => {
    const SQUARE = { x: 8, y: 8, width: 16, height: 16 };

    function styledSquare(style: Partial<LayerStyle>): Uint8ClampedArray {
        const base = singleLayerDocument(SQUARE);
        designerStore.setLayerStyle(base, { ...DEFAULT_LAYER_STYLE, ...style });
        return composite();
    }

    it('fill hides the layer pixels but not the color overlay', () => {
        const image = styledSquare({
            fillOpacity: 0,
            colorOverlay: { ...DEFAULT_LAYER_STYLE.colorOverlay, enabled: true, color: '#0000ff' }
        });

        expect(pixelOf(image, 12, 12)).toEqual([0, 0, 255, 255]);
    });

    it('without fill the outside stroke remains a ring', () => {
        const image = styledSquare({
            fillOpacity: 0,
            stroke: { ...DEFAULT_LAYER_STYLE.stroke, enabled: true, color: '#00ff00' }
        });

        expect(pixelOf(image, 12, 12)).toEqual([0, 0, 0, 0]);
        expect(pixelOf(image, 6, 12)).toEqual([0, 255, 0, 255]);
    });

    it('the shadow falls away from the light source', () => {
        const image = styledSquare({
            dropShadow: {
                ...DEFAULT_LAYER_STYLE.dropShadow,
                enabled: true,
                blendMode: 'normal',
                opacity: 100,
                useGlobalLight: false,
                angle: 90,
                distance: 4,
                size: 0
            }
        });

        expect(pixelOf(image, 12, 26)).toEqual([0, 0, 0, 255]);
        expect(pixelOf(image, 12, 5)).toEqual([0, 0, 0, 0]);
        expect(pixelOf(image, 12, 12)).toEqual([255, 0, 0, 255]);
    });

    it('the inner shadow darkens the edge facing the light', () => {
        const image = styledSquare({
            innerShadow: {
                ...DEFAULT_LAYER_STYLE.innerShadow,
                enabled: true,
                blendMode: 'normal',
                opacity: 100,
                useGlobalLight: false,
                angle: 180,
                distance: 2,
                size: 0
            }
        });

        expect(pixelOf(image, 9, 12)).toEqual([0, 0, 0, 255]);
        expect(pixelOf(image, 10, 12)).toEqual([255, 0, 0, 255]);
        expect(pixelOf(image, 23, 12)).toEqual([255, 0, 0, 255]);
    });

    it('an effect with global light takes the document angle', () => {
        const base = singleLayerDocument(SQUARE);
        designerStore.setGlobalLight({ angle: 180, altitude: 30 });
        designerStore.setLayerStyle(base, {
            ...DEFAULT_LAYER_STYLE,
            innerShadow: {
                ...DEFAULT_LAYER_STYLE.innerShadow,
                enabled: true,
                blendMode: 'normal',
                opacity: 100,
                angle: 0,
                distance: 2,
                size: 0
            }
        });

        const image = composite();
        expect(pixelOf(image, 9, 12)).toEqual([0, 0, 0, 255]);
        expect(pixelOf(image, 23, 12)).toEqual([255, 0, 0, 255]);
    });

    /// The canvas middle is at 16, so the square's edges sit at gradient positions 0.27 and 0.73.
    it('the gradient is anchored to the canvas, not to the layer', () => {
        const image = styledSquare({
            gradientOverlay: { ...DEFAULT_LAYER_STYLE.gradientOverlay, enabled: true, angle: 0 }
        });

        expect(pixelOf(image, 8, 12)).toEqual([68, 68, 68, 255]);
        expect(pixelOf(image, 23, 12)).toEqual([187, 187, 187, 255]);
    });

    it('emboss highlights the edge facing the light and darkens the opposite one', () => {
        const image = styledSquare({
            bevel: {
                ...DEFAULT_LAYER_STYLE.bevel,
                enabled: true,
                useGlobalLight: false,
                angle: 180,
                size: 2
            }
        });

        const [, litGreen] = pixelOf(image, 8, 12);
        const [shadedRed] = pixelOf(image, 23, 12);
        expect(litGreen).toBeGreaterThan(0);
        expect(shadedRed).toBeLessThan(255);
        expect(pixelOf(image, 16, 16)).toEqual([255, 0, 0, 255]);
    });

    it('outer emboss does not extend into the layer', () => {
        const image = styledSquare({
            bevel: {
                ...DEFAULT_LAYER_STYLE.bevel,
                enabled: true,
                kind: 'outer',
                useGlobalLight: false,
                angle: 180,
                size: 2
            }
        });

        expect(pixelOf(image, 9, 12)).toEqual([255, 0, 0, 255]);
        expect(pixelOf(image, 7, 12)[3]).toBeGreaterThan(0);
    });
});

// Layer with a style on a gray background. Expected values use the W3C formula for an opaque
// backdrop: `b·(1 − a) + a·B(b, s)`.
describe('style over a backdrop', () => {
    const SQUARE = { x: 8, y: 8, width: 16, height: 16 };
    const BACKDROP = [0x80, 0x60, 0x40];

    function onGray(style: Partial<LayerStyle>, setup: (base: string) => void = () => {}) {
        const base = singleLayerDocument(SQUARE);
        fill(designerStore.state.layers[0].id, '#806040', {
            x: 0,
            y: 0,
            width: SIZE,
            height: SIZE
        });
        designerStore.setLayerStyle(base, { ...DEFAULT_LAYER_STYLE, ...style });
        setup(base);
        return composite();
    }

    /** Colour after paint `paint` at opacity `alpha` over the background. */
    function over(
        paint: number[],
        alpha: number,
        mix: (b: number, s: number) => number,
        backdrop = BACKDROP
    ): number[] {
        return backdrop.map((value, channel) => {
            const b = value / 255;
            return 255 * (b * (1 - alpha) + alpha * mix(b, paint[channel] / 255));
        });
    }

    function expectNear(actual: number[], expected: number[]): void {
        const difference = Math.max(...expected.map((value, i) => Math.abs(value - actual[i])));
        expect(difference, `${actual} ≈ ${expected.map(Math.round)}`).toBeLessThanOrEqual(1);
    }

    const shadow = {
        ...DEFAULT_LAYER_STYLE.dropShadow,
        enabled: true,
        color: '#4080c0',
        opacity: 50,
        useGlobalLight: false,
        angle: 90,
        distance: 4,
        size: 0
    };
    const multiply = (b: number, s: number) => b * s;

    it('a Multiply shadow multiplies with the backdrop instead of lying on top of it', () => {
        const image = onGray({ dropShadow: shadow });

        expectNear(pixelOf(image, 12, 26).slice(0, 3), over([0x40, 0x80, 0xc0], 0.5, multiply));
        expect(pixelOf(image, 12, 26)[3]).toBe(255);
    });

    it('layer opacity blends the backdrop with the shadow and the layer together', () => {
        const image = onGray({ dropShadow: shadow }, (base) =>
            designerStore.setLayerOpacity(base, 50)
        );

        const shaded = over([0x40, 0x80, 0xc0], 0.5, multiply);
        expectNear(
            pixelOf(image, 12, 26).slice(0, 3),
            over(shaded, 0.5, (_b, s) => s)
        );
        expectNear(
            pixelOf(image, 12, 12).slice(0, 3),
            over([255, 0, 0], 0.5, (_b, s) => s)
        );
    });

    it.each<[boolean, number[]]>([
        [false, [0, 255, 0]],
        [true, [0, 0x60, 0]]
    ])('color overlay on a Multiply layer, grouped: %s', (group, expected) => {
        const image = onGray(
            {
                blendInteriorAsGroup: group,
                colorOverlay: {
                    ...DEFAULT_LAYER_STYLE.colorOverlay,
                    enabled: true,
                    color: '#00ff00'
                }
            },
            (base) => designerStore.setLayerBlendMode(base, 'multiply')
        );

        expect(pixelOf(image, 12, 12)).toEqual([...expected, 255]);
    });

    it('an overlay without fill blends with the backdrop', () => {
        const image = onGray({
            fillOpacity: 0,
            colorOverlay: {
                ...DEFAULT_LAYER_STYLE.colorOverlay,
                enabled: true,
                blendMode: 'multiply',
                color: '#ff8000'
            }
        });

        expectNear(pixelOf(image, 12, 12).slice(0, 3), over([255, 0x80, 0], 1, multiply));
    });

    it.each<[boolean, number[]]>([
        [true, BACKDROP],
        [false, [0, 0, 0]]
    ])('shadow under an empty fill, layer knocks out the shadow: %s', (knockout, expected) => {
        const image = onGray({
            fillOpacity: 0,
            dropShadow: {
                ...shadow,
                color: '#000000',
                opacity: 100,
                blendMode: 'normal',
                distance: 2,
                knockout
            }
        });

        expect(pixelOf(image, 12, 14)).toEqual([...expected, 255]);
    });

    it('a disabled channel stays a backdrop channel', () => {
        const image = onGray({
            channels: { red: false, green: true, blue: true },
            colorOverlay: { ...DEFAULT_LAYER_STYLE.colorOverlay, enabled: true, color: '#0000ff' }
        });

        expect(pixelOf(image, 12, 12)).toEqual([0x80, 0, 255, 255]);
    });
});

// Blend If: column x holds gray 8·x in the layer or background; the other is a solid colour.
describe('blend if', () => {
    const BLUE = [0, 0, 255];

    function columns(layerId: string): void {
        for (let x = 0; x < SIZE; x++) {
            const value = (x * 8).toString(16).padStart(2, '0');
            fill(layerId, `#${value}${value}${value}`, { x, y: 0, width: 1, height: SIZE });
        }
    }

    function blendIfDocument(
        side: 'layer' | 'underlying',
        channel: Partial<BlendIfChannel>,
        key: BlendIfChannelKey = 'gray'
    ): Uint8ClampedArray {
        const base = singleLayerDocument({ x: 0, y: 0, width: SIZE, height: SIZE });
        const background = designerStore.state.layers[0].id;
        const whole = { x: 0, y: 0, width: SIZE, height: SIZE };
        if (side === 'layer') {
            fill(background, '#0000ff', whole);
            columns(base);
        } else {
            columns(background);
        }
        designerStore.setLayerStyle(base, {
            ...DEFAULT_LAYER_STYLE,
            blendIf: {
                ...DEFAULT_LAYER_STYLE.blendIf,
                [key]: { ...DEFAULT_LAYER_STYLE.blendIf[key], ...channel }
            }
        });
        return composite();
    }

    /** Colour of column `x`: layer gray at weight `weight` over the blue background. */
    function layerOverBlue(x: number, weight: number): number[] {
        return BLUE.map((channel) => channel * (1 - weight) + x * 8 * weight);
    }

    function expectNear(actual: number[], expected: number[]): void {
        const difference = Math.max(...expected.map((value, i) => Math.abs(value - actual[i])));
        expect(difference, `${actual} ≈ ${expected.map(Math.round)}`).toBeLessThanOrEqual(1);
    }

    it('the layer black point hides pixels darker than itself', () => {
        const image = blendIfDocument('layer', {
            layer: { black: [64, 64], white: [255, 255] }
        });

        expect(pixelOf(image, 7, 4)).toEqual([...BLUE, 255]);
        expect(pixelOf(image, 8, 4)).toEqual([64, 64, 64, 255]);
    });

    it.each<[string, BlendIfRange, number, number]>([
        ['black', { black: [64, 128], white: [255, 255] }, 12, 0.5],
        ['black', { black: [64, 128], white: [255, 255] }, 10, 0.25],
        ['white', { black: [0, 0], white: [128, 192] }, 20, 0.5],
        ['white', { black: [0, 0], white: [128, 192] }, 25, 0]
    ])('smooth transition at the split %s point, case %#', (_point, layer, x, weight) => {
        const image = blendIfDocument('layer', { layer });

        expectNear(pixelOf(image, x, 4).slice(0, 3), layerOverBlue(x, weight));
    });

    /// Where the background exceeds the underlying layer's white point, the background shows.
    it('the underlying layer white point hides the layer over a light backdrop', () => {
        const image = blendIfDocument('underlying', {
            underlying: { black: [0, 0], white: [100, 100] }
        });

        expect(pixelOf(image, 12, 4)).toEqual([255, 0, 0, 255]);
        expect(pixelOf(image, 13, 4)).toEqual([104, 104, 104, 255]);
    });

    /// The red layer has a zero blue channel: a blue threshold hides all of it, a red one none.
    it.each<[BlendIfChannelKey, number[]]>([
        ['blue', [104, 104, 104]],
        ['red', [255, 0, 0]]
    ])('the threshold for channel "%s" looks only at that channel', (key, expected) => {
        const image = blendIfDocument(
            'underlying',
            { layer: { black: [1, 1], white: [255, 255] } },
            key
        );

        expect(pixelOf(image, 13, 4)).toEqual([...expected, 255]);
    });

    it('a style with only Blend If moves the layer to the per-pixel path', () => {
        const base = singleLayerDocument({ x: 0, y: 0, width: SIZE, height: SIZE });
        const readsPixels = () => {
            const found = designerStore.state.layers.find((item) => item.id === base);
            if (!found) throw new Error(`no layer ${base}`);
            return styleReadsPixels(found);
        };
        designerStore.setLayerStyle(base, stroked(2, '#00ff00', 100));
        expect(readsPixels()).toBe(false);

        designerStore.setLayerStyle(base, {
            ...DEFAULT_LAYER_STYLE,
            blendIf: {
                ...DEFAULT_LAYER_STYLE.blendIf,
                gray: {
                    ...DEFAULT_LAYER_STYLE.blendIf.gray,
                    underlying: { black: [0, 0], white: [254, 255] }
                }
            }
        });
        expect(readsPixels()).toBe(true);
    });
});

// Dissolve: a document-sized red layer over a gray background; the red share is the layer opacity.
describe('dissolve', () => {
    function dissolvedDocument(style: LayerStyle | null, opacity: number): Uint8ClampedArray {
        const base = singleLayerDocument({ x: 0, y: 0, width: SIZE, height: SIZE });
        fill(designerStore.state.layers[0].id, '#806040', {
            x: 0,
            y: 0,
            width: SIZE,
            height: SIZE
        });
        designerStore.setLayerStyle(base, style);
        designerStore.setLayerBlendMode(base, 'dissolve');
        designerStore.setLayerOpacity(base, opacity);
        return composite();
    }

    function redShare(image: Uint8ClampedArray): number {
        const seen = new Set<string>();
        let red = 0;
        for (let i = 0; i < image.length; i += 4) {
            const color = image.subarray(i, i + 4).join(',');
            seen.add(color);
            if (color === '255,0,0,255') red++;
        }
        expect([...seen].sort()).toEqual(['128,96,64,255', '255,0,0,255']);
        return red / (SIZE * SIZE);
    }

    it('40% opacity places about 40% of the pixels fully', () => {
        expect(redShare(dissolvedDocument(null, 40))).toBeCloseTo(0.4, 1);
    });

    it('50% fill on a styled layer thins the layer pixels with the same noise', () => {
        const style = { ...stroked(2, '#00ff00', 100), fillOpacity: 50 };

        expect(redShare(dissolvedDocument(style, 100))).toBeCloseTo(0.5, 1);
    });

    it('a 40% fill layer fully replaces about 40% of the pixels', () => {
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
        fill(designerStore.state.layers[0].id, '#806040', {
            x: 0,
            y: 0,
            width: SIZE,
            height: SIZE
        });
        designerStore.addAdjustmentLayer({ kind: 'solidFill', color: '#ff0000' }, 'fill');
        const id = designerStore.state.activeLayerId ?? '';
        designerStore.setLayerBlendMode(id, 'dissolve');
        designerStore.setLayerOpacity(id, 40);

        expect(redShare(composite())).toBeCloseTo(0.4, 1);
    });
});

describe('clipping', () => {
    /** Empty background with a clipping base and its clipped layers above it. */
    function clippingDocument(clippedCount: number): { base: string; clipped: string[] } {
        const base = singleLayerDocument({ x: 8, y: 8, width: 16, height: 16 });
        const clipped: string[] = [];
        for (let index = 0; index < clippedCount; index++) {
            designerStore.addLayer(`clipped${index}`);
            const id = designerStore.state.activeLayerId ?? '';
            designerStore.toggleLayerClipped(id);
            fill(id, '#0000ff', { x: 0, y: 0, width: SIZE, height: SIZE });
            clipped.push(id);
        }
        return { base, clipped };
    }

    it('a hidden base also hides the layers clipped to it', () => {
        const { base } = clippingDocument(1);
        designerStore.setLayerVisibility(base, false);

        expect(pixelOf(composite(), 2, 2)).toEqual([0, 0, 0, 0]);
    });

    it('a hidden first clipped layer does not release the next one from clipping', () => {
        const { clipped } = clippingDocument(2);
        designerStore.setLayerVisibility(clipped[0], false);

        const image = composite();
        expect(pixelOf(image, 2, 2)).toEqual([0, 0, 0, 0]);
        expect(pixelOf(image, 12, 12)).toEqual([0, 0, 255, 255]);
    });

    it('clipped layers are applied with the base opacity', () => {
        const { base } = clippingDocument(1);
        designerStore.setLayerOpacity(base, 50);

        expect(pixelOf(composite(), 12, 12)).toEqual([0, 0, 255, 128]);
    });

    it('a clipped layer does not cover the base stroke', () => {
        const { base } = clippingDocument(1);
        designerStore.setLayerStyle(base, stroked(2, '#00ff00', 100));

        const image = composite();
        expect(pixelOf(image, 7, 12)).toEqual([0, 255, 0, 255]);
        expect(pixelOf(image, 12, 12)).toEqual([0, 0, 255, 255]);
    });
});

describe('pass-through group', () => {
    function invertInGroup(blendMode: GroupBlendMode, opacity: number): void {
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
        fill(designerStore.state.layers[0].id, '#ff0000', {
            x: 0,
            y: 0,
            width: SIZE,
            height: SIZE
        });
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'invert');
        const group = designerStore.addLayerGroup('group');
        designerStore.assignLayerToGroup(designerStore.state.activeLayerId ?? '', group.id);
        designerStore.setGroupBlendMode(group.id, blendMode);
        designerStore.setGroupOpacity(group.id, opacity);
    }

    it('a new group is pass-through', () => {
        expect(designerStore.addLayerGroup('group').blendMode).toBe('pass-through');
    });

    it('an adjustment in a pass-through group also affects the layers below the group', () => {
        invertInGroup('pass-through', 100);

        expect(pixelOf(composite(), 4, 4)).toEqual([0, 255, 255, 255]);
    });

    it('in a regular group an adjustment affects only the group content', () => {
        invertInGroup('normal', 100);

        expect(pixelOf(composite(), 4, 4)).toEqual([255, 0, 0, 255]);
    });

    it('pass-through group opacity blends what was before it with the result', () => {
        invertInGroup('pass-through', 50);

        expect(pixelOf(composite(), 4, 4)).toEqual([128, 128, 128, 255]);
    });
});

describe('fill layer', () => {
    function solidOver(rect: PixelRect): string {
        singleLayerDocument(rect);
        designerStore.addAdjustmentLayer({ kind: 'solidFill', color: '#00ff00' }, 'fill');
        return designerStore.state.activeLayerId ?? '';
    }

    it('covers the whole document, including the transparent area below it', () => {
        solidOver({ x: 8, y: 8, width: 16, height: 16 });

        const image = composite();
        expect(pixelOf(image, 2, 2)).toEqual([0, 255, 0, 255]);
        expect(pixelOf(image, 12, 12)).toEqual([0, 255, 0, 255]);
    });

    it('the mask reveals what is under the fill', () => {
        const fillId = solidOver({ x: 0, y: 0, width: SIZE, height: SIZE });
        designerStore.addLayerMask(fillId);
        const mask = designerStore.state.layers
            .find((layer) => layer.id === fillId)
            ?.mask?.getContext('2d');
        if (!mask) throw new Error('no mask');
        mask.clearRect(0, 0, SIZE / 2, SIZE);

        const image = composite();
        expect(pixelOf(image, 4, 4)).toEqual([255, 0, 0, 255]);
        expect(pixelOf(image, 20, 4)).toEqual([0, 255, 0, 255]);
    });

    it('a clipped fill paints only the base', () => {
        const fillId = solidOver({ x: 8, y: 8, width: 16, height: 16 });
        designerStore.toggleLayerClipped(fillId);

        const image = composite();
        expect(pixelOf(image, 2, 2)).toEqual([0, 0, 0, 0]);
        expect(pixelOf(image, 12, 12)).toEqual([0, 255, 0, 255]);
    });

    it('opacity blends the fill with what is under it', () => {
        const fillId = solidOver({ x: 0, y: 0, width: SIZE, height: SIZE });
        designerStore.setLayerOpacity(fillId, 50);

        expect(pixelOf(composite(), 4, 4)).toEqual([128, 128, 0, 255]);
    });
});

describe('caches above adjustments', () => {
    /** Background, desaturate, layer, invert and a layer above it. */
    function adjustedDocument(): Record<string, string> {
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
        fill(designerStore.state.layers[0].id, '#c04020', {
            x: 0,
            y: 0,
            width: SIZE,
            height: SIZE
        });
        const ids: Record<string, string> = {};
        designerStore.addAdjustmentLayer({ kind: 'desaturate' }, 'desaturate');
        ids.desaturate = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('middle');
        ids.middle = designerStore.state.activeLayerId ?? '';
        fill(ids.middle, '#2080c0', { x: 4, y: 4, width: 12, height: 12 });
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'invert');
        ids.invert = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('top');
        ids.top = designerStore.state.activeLayerId ?? '';
        fill(ids.top, '#20c040', { x: 10, y: 10, width: 12, height: 12 });
        return ids;
    }

    function corrected(): string[] {
        return vi.mocked(applyAdjustment).mock.calls.map(([, adjustment]) => adjustment.kind);
    }

    function compositeInto(pool: CompositePool, editing?: string): Uint8ClampedArray {
        const ctx = new OffscreenCanvas(SIZE, SIZE).getContext('2d');
        if (!ctx) throw new Error('no context');
        compositeLayers(ctx, SIZE, SIZE, { pool, editing });
        return ctx.getImageData(0, 0, SIZE, SIZE).data;
    }

    it('a slider above an adjustment does not recompute it', () => {
        const ids = adjustedDocument();
        const pool = createCompositePool();
        compositeInto(pool);
        vi.mocked(applyAdjustment).mockClear();

        designerStore.setLayerOpacity(ids.top, 40);
        const image = compositeInto(pool);

        expect(corrected()).toEqual([]);
        expect(image).toEqual(composite());
    });

    it('a slider between adjustments recomputes only the upper one', () => {
        const ids = adjustedDocument();
        const pool = createCompositePool();
        compositeInto(pool);
        vi.mocked(applyAdjustment).mockClear();

        designerStore.setLayerOpacity(ids.middle, 40);
        const image = compositeInto(pool);

        expect(corrected()).toEqual(['invert']);
        expect(image).toEqual(composite());
    });

    it('pixels that changed without being marked reset the cache', () => {
        const ids = adjustedDocument();
        const pool = createCompositePool();
        compositeInto(pool);

        fill(ids.middle, '#ffffff', { x: 0, y: 0, width: SIZE, height: SIZE });
        bumpAllLayerPixels();

        expect(compositeInto(pool)).toEqual(composite());
    });

    it('everything below the layer edited in a dialog is composited once', () => {
        const ids = adjustedDocument();
        const pool = createCompositePool();
        compositeInto(pool, ids.invert);
        vi.mocked(applyAdjustment).mockClear();

        designerStore.setLayerAdjustment(ids.invert, { kind: 'posterize', levels: 4 });
        const image = compositeInto(pool, ids.invert);

        expect(corrected()).toEqual(['posterize']);
        expect(image).toEqual(composite());
    });
});

// Undoing a stroke rewrites only history tiles; flattening just them must match a full rebuild.
describe('history navigation', () => {
    const WIDE = 768;
    const TALL = 256;

    it('undoing a stroke composites the touched tiles the same way as a full pass', () => {
        designerStore.activate('', WIDE, TALL);
        designerStore.initLayers(WIDE, TALL, undefined, 'bg');
        const background = designerStore.state.layers[0].id;
        fill(background, '#204060', { x: 0, y: 0, width: WIDE, height: TALL });
        designerStore.addLayer('paint');
        const paint = designerStore.state.activeLayerId ?? '';
        designerStore.setLayerBlendMode(paint, 'multiply');
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'invert');
        designerStore.setActiveLayer(paint);

        const pool = createCompositePool();
        const screenCtx = new OffscreenCanvas(WIDE, TALL).getContext('2d');
        if (!screenCtx) throw new Error('no context');
        const screen = screenCtx;
        const damages: (CompositeDamage | undefined)[] = [];
        const ops = createHistoryOps({
            docSize: () => ({ width: WIDE, height: TALL }),
            resizeDoc: () => {},
            composite: (damage) => {
                damages.push(damage);
                compositeLayers(screen, WIDE, TALL, { pool, damage });
            },
            clearOverlay: () => {}
        });
        ops.syncMirror();
        ops.saveHistoryState('open');
        compositeLayers(screen, WIDE, TALL, { pool });

        const stroke = { x: 300, y: 40, width: 30, height: 20 };
        ops.markDirty(stroke);
        fill(paint, '#c08020', stroke);
        ops.saveHistoryState('brush');
        compositeLayers(screen, WIDE, TALL, { pool, damage: { rect: stroke, layerIds: [paint] } });

        ops.applyTransition(1, 0);
        designerStore.goToHistory(0);

        expect(damages).toEqual([
            { rect: { x: 256, y: 0, width: 256, height: 256 }, layerIds: [paint] }
        ]);
        const full = new OffscreenCanvas(WIDE, TALL).getContext('2d');
        if (!full) throw new Error('no context');
        compositeLayers(full, WIDE, TALL, { pool: createCompositePool() });
        expect(screen.getImageData(0, 0, WIDE, TALL).data).toEqual(
            full.getImageData(0, 0, WIDE, TALL).data
        );
    });
});

describe('merge down', () => {
    function mergeCase(setup: (lower: string, upper: string) => void): void {
        const lower = singleLayerDocument({ x: 8, y: 8, width: 16, height: 16 });
        fill(designerStore.state.layers[0].id, '#204060', {
            x: 0,
            y: 0,
            width: SIZE,
            height: SIZE
        });
        designerStore.addLayer('upper');
        const upper = designerStore.state.activeLayerId ?? '';
        fill(upper, '#30c080', { x: 4, y: 12, width: 20, height: 8 });
        setup(lower, upper);
    }

    it.each<[string, (lower: string, upper: string) => void]>([
        [
            'clipped top layer over a translucent one',
            (lower, upper) => {
                designerStore.setLayerOpacity(lower, 60);
                designerStore.toggleLayerClipped(upper);
                designerStore.setLayerBlendMode(upper, 'screen');
                designerStore.setLayerOpacity(upper, 80);
            }
        ],
        [
            'top layer with a stroke',
            (_lower, upper) => {
                designerStore.setLayerOpacity(upper, 70);
                designerStore.setLayerStyle(upper, stroked(2, '#ff8000', 60));
            }
        ],
        [
            'bottom layer with a stroke',
            (lower) => {
                designerStore.setLayerStyle(lower, stroked(2, '#ff8000', 100));
            }
        ],
        [
            'both layers with mask density and feather',
            (lower, upper) => {
                for (const [id, density, feather] of [
                    [lower, 60, 2],
                    [upper, 80, 3]
                ] as const) {
                    designerStore.addLayerMask(id);
                    const mask = designerStore.state.layers
                        .find((layer) => layer.id === id)
                        ?.mask?.getContext('2d');
                    mask?.clearRect(0, 0, SIZE / 2, SIZE);
                    designerStore.setLayerMaskProperties(id, { density, feather });
                }
            }
        ],
        [
            'clipped shape with a stroke in place of the top layer',
            (lower, upper) => {
                designerStore.setLayerOpacity(lower, 60);
                designerStore.removeLayer(upper);
                const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false };
                designerStore.addVectorLayer('shape', {
                    kind: 'shape',
                    shape: newShape('rectangle', options, '#30c080', {
                        x: 4,
                        y: 12,
                        width: 20,
                        height: 8
                    })
                });
                const shape = designerStore.state.activeLayerId ?? '';
                designerStore.toggleLayerClipped(shape);
                designerStore.setLayerStyle(shape, stroked(2, '#ff8000', 60));
            }
        ]
    ])('%s looks the same after merging as before', (_name, setup) => {
        mergeCase(setup);
        const before = composite();

        mergeLayerDown(designerStore.state.activeLayerId ?? '', () => {});

        // The merged layer has 8 bits per channel and a different blend order; allow off-by-one.
        const after = composite();
        const difference = Math.max(
            ...after.map((value, index) => Math.abs(value - before[index]))
        );
        expect(designerStore.state.layers).toHaveLength(2);
        expect(difference).toBeLessThanOrEqual(1);
    });
});

describe('conversion to a smart object', () => {
    function maxDifference(after: Uint8ClampedArray, before: Uint8ClampedArray): number {
        return Math.max(...after.map((value, index) => Math.abs(value - before[index])));
    }

    it('a single layer with a mask and a stroke looks the same as before the conversion', () => {
        const base = singleLayerDocument({ x: 8, y: 6, width: 14, height: 10 });
        designerStore.setLayerOpacity(base, 70);
        designerStore.setLayerStyle(base, stroked(2, '#ff8000', 80));
        designerStore.addLayerMask(base);
        const mask = designerStore.state.layers.find((layer) => layer.id === base)?.mask;
        const maskCtx = mask?.getContext('2d');
        if (!maskCtx) throw new Error('no mask');
        maskCtx.clearRect(0, 0, 12, SIZE);
        const before = composite();
        const layer = designerStore.state.layers.find((item) => item.id === base);
        if (!layer) throw new Error('no layer');

        expect(convertToSmartObject([layer], () => {})).toBe(true);

        const smart = designerStore.getActiveLayer();
        expect(smart).toMatchObject({ kind: 'smart', mask, opacity: 70, canvas: null });
        expect(smart?.smart?.source.canvas).toMatchObject({ width: 14, height: 10 });
        expect(smart?.smart?.transform).toEqual([1, 0, 0, 1, 8, 6]);
        expect(composite()).toEqual(before);
    });

    it('several layers are merged into one object in place of the top one', () => {
        const base = singleLayerDocument({ x: 4, y: 4, width: 12, height: 12 });
        designerStore.setLayerOpacity(base, 60);
        designerStore.addLayer('upper');
        const upper = designerStore.state.activeLayerId ?? '';
        fill(upper, '#30c080', { x: 10, y: 10, width: 14, height: 8 });
        designerStore.addLayer('top');
        const top = designerStore.state.activeLayerId ?? '';
        fill(top, '#2040ff', { x: 0, y: 0, width: 6, height: 6 });
        const before = composite();
        const picked = designerStore.state.layers.filter((layer) =>
            [base, upper].includes(layer.id)
        );

        convertToSmartObject(picked, () => {});

        expect(designerStore.state.layers.map((layer) => layer.kind)).toEqual([
            'raster',
            'smart',
            'raster'
        ]);
        expect(designerStore.state.layers[2].id).toBe(top);
        expect(maxDifference(composite(), before)).toBeLessThanOrEqual(1);
    });

    it('a masked base and a clipped layer with a stroke composite as in the document', () => {
        const base = singleLayerDocument({ x: 4, y: 4, width: 16, height: 16 });
        designerStore.addLayerMask(base);
        const mask = designerStore.state.layers.find((layer) => layer.id === base)?.mask;
        const maskCtx = mask?.getContext('2d');
        if (!maskCtx) throw new Error('no mask');
        maskCtx.clearRect(0, 0, 10, SIZE);
        designerStore.addLayer('clipped');
        const clipped = designerStore.state.activeLayerId ?? '';
        fill(clipped, '#30c080', { x: 8, y: 8, width: 16, height: 8 });
        designerStore.toggleLayerClipped(clipped);
        designerStore.setLayerStyle(clipped, stroked(2, '#ff8000', 80));
        const before = composite();

        convertToSmartObject(designerStore.state.layers.slice(1), () => {});

        expect(designerStore.state.layers.map((layer) => layer.kind)).toEqual(['raster', 'smart']);
        expect(maxDifference(composite(), before)).toBeLessThanOrEqual(1);
    });

    it('an empty layer is not converted to a smart object', () => {
        singleLayerDocument({ x: 0, y: 0, width: 0, height: 0 });
        const layer = designerStore.getActiveLayer();
        if (!layer) throw new Error('no layer');

        expect(convertToSmartObject([layer], () => {})).toBe(false);
        expect(designerStore.getActiveLayer()?.kind).toBe('raster');
    });
});

// A partial rebuild must match a full one pixel for pixel; a mismatch is a seam.
describe('partial recomposition', () => {
    const WIDTH = 48;
    const HEIGHT = 32;
    const EDIT: PixelRect = { x: 14, y: 9, width: 10, height: 7 };

    /** Pixels with varying alpha; blend modes are indistinguishable on a solid colour. */
    function noise(canvas: OffscreenCanvas | null, seed: number, rect: PixelRect): void {
        const ctx = canvas?.getContext('2d');
        if (!ctx) return;
        const image = ctx.createImageData(rect.width, rect.height);
        let state = seed;
        for (let i = 0; i < image.data.length; i++) {
            state = (state * 1103515245 + 12345) % 2147483648;
            image.data[i] = state % 256;
        }
        ctx.putImageData(image, rect.x, rect.y);
    }

    /** Translucent rectangle shape; the canvas fake fills only rectangles. */
    function addSquare(name: string, fill: string, frame: PixelRect): void {
        const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false };
        designerStore.addVectorLayer(name, {
            kind: 'shape',
            shape: { ...newShape('rectangle', options, fill, frame), opacity: 60 }
        });
    }

    /**
     * Document covering every non-pointwise flatten feature: modes, opacity, mask, clipping,
     * group, stroke, an adjustment with clipping above it, and vector layers around it.
     */
    function buildDocument(groupBlend: GroupBlendMode = 'pass-through'): Record<string, string> {
        const whole = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        designerStore.activate('', WIDTH, HEIGHT);
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'bg');
        const ids: Record<string, string> = {};
        const remember = (name: string) => {
            ids[name] = designerStore.state.activeLayerId ?? '';
        };
        remember('bg');

        designerStore.addLayer('multiply');
        remember('multiply');
        designerStore.setLayerBlendMode(ids.multiply, 'multiply');
        designerStore.setLayerOpacity(ids.multiply, 70);
        designerStore.addLayerMask(ids.multiply);

        designerStore.addLayer('clipped');
        remember('clipped');
        designerStore.setLayerBlendMode(ids.clipped, 'screen');
        designerStore.toggleLayerClipped(ids.clipped);

        designerStore.addLayer('overlay');
        remember('overlay');
        designerStore.setLayerBlendMode(ids.overlay, 'overlay');

        designerStore.addLayer('styled');
        remember('styled');
        designerStore.setLayerStyle(ids.styled, stroked(2, '#ff8000', 80));

        addSquare('shapeBelow', '#3060c0', { x: 10, y: 6, width: 20, height: 14 });
        remember('shapeBelow');
        designerStore.addLayerMask(ids.shapeBelow);

        const group = designerStore.addLayerGroup('group');
        designerStore.assignLayerToGroup(ids.overlay, group.id);
        designerStore.assignLayerToGroup(ids.styled, group.id);
        designerStore.setGroupBlendMode(group.id, groupBlend);
        designerStore.setGroupOpacity(group.id, 80);

        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'invert');
        remember('invert');

        designerStore.addLayer('above');
        remember('above');
        designerStore.setLayerOpacity(ids.above, 60);

        designerStore.addLayer('aboveClipped');
        remember('aboveClipped');
        designerStore.setLayerBlendMode(ids.aboveClipped, 'lighten');
        designerStore.toggleLayerClipped(ids.aboveClipped);

        addSquare('shapeAbove', '#c06030', { x: 16, y: 4, width: 12, height: 20 });
        remember('shapeAbove');
        designerStore.setLayerBlendMode(ids.shapeAbove, 'multiply');
        designerStore.addLayerMask(ids.shapeAbove);

        for (const [index, layer] of designerStore.state.layers.entries()) {
            noise(layer.canvas, index + 1, whole);
        }
        const mask = layerOf(ids.multiply).mask?.getContext('2d');
        if (mask) {
            mask.fillStyle = '#000000';
            mask.fillRect(0, 0, WIDTH / 2, HEIGHT);
        }
        return ids;
    }

    function layerOf(id: string): Layer {
        const found = designerStore.state.layers.find((layer) => layer.id === id);
        if (!found) throw new Error(`no layer ${id}`);
        return found;
    }

    function target(): OffscreenCanvasRenderingContext2D {
        const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
        if (!ctx) throw new Error('no context');
        return ctx;
    }

    function pixels(ctx: OffscreenCanvasRenderingContext2D): Uint8ClampedArray {
        return ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
    }

    /** Reference: a full rebuild in a fresh pool with no inherited checkpoint. */
    function fullComposite(): Uint8ClampedArray {
        const ctx = target();
        compositeLayers(ctx, WIDTH, HEIGHT, { pool: createCompositePool() });
        return pixels(ctx);
    }

    it.each<[string, 'canvas' | 'mask']>([
        ['bg', 'canvas'],
        ['multiply', 'canvas'],
        ['multiply', 'mask'],
        ['clipped', 'canvas'],
        ['overlay', 'canvas'],
        ['styled', 'canvas'],
        ['above', 'canvas'],
        ['aboveClipped', 'canvas'],
        ['shapeBelow', 'mask'],
        ['shapeAbove', 'mask']
    ])('edit "%s" (%s) composites by rectangle the same way as a full pass', (name, surface) => {
        const ids = buildDocument();
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(ids[name])[surface], 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids[name]] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    /// Mask feather reads neighbours two radii away; the rectangle must include that reach.
    it.each<[string, 'canvas' | 'mask']>([
        ['multiply', 'mask'],
        ['multiply', 'canvas'],
        ['shapeAbove', 'mask'],
        ['bg', 'canvas']
    ])(
        'edit "%s" (%s) on layers with mask density and feather composites by rectangle the same way as a full pass',
        (name, surface) => {
            const ids = buildDocument();
            designerStore.setLayerMaskProperties(ids.multiply, { density: 70, feather: 3 });
            designerStore.setLayerMaskProperties(ids.shapeAbove, { density: 40, feather: 2 });
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids[name])[surface], 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids[name]] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    it('refined masks are kept only for layers that still refine theirs', () => {
        const ids = buildDocument();
        designerStore.setLayerMaskProperties(ids.multiply, { density: 70, feather: 3 });
        designerStore.setLayerMaskProperties(ids.shapeAbove, { density: 40, feather: 2 });
        const pool = createCompositePool();
        compositeLayers(target(), WIDTH, HEIGHT, { pool });
        expect([...pool.masks.keys()].sort()).toEqual([ids.multiply, ids.shapeAbove].sort());

        designerStore.setLayerMaskProperties(ids.multiply, { density: 100, feather: 0 });
        designerStore.removeLayer(ids.shapeAbove);
        pruneLayerCaches(pool, designerStore.state.layers);

        expect(pool.masks.size).toBe(0);
    });

    /// The rebuild rectangle must cover where the clone draws the edit, and a checkpoint above an
    /// adjustment containing the clone must reset though the clone's pixels were never marked.
    it.each<[string, string]>([
        ['multiply', 'shapeAbove'],
        ['above', 'bg']
    ])(
        'edit of clone source "%s" (clone above "%s") composites by rectangle the same way as a full pass',
        (name, below) => {
            const ids = buildDocument();
            designerStore.setActiveLayer(ids[below]);
            const clone = newCloneLayer(layerOf(ids[name]), 'clone');
            if (!clone?.clone) throw new Error('no clone');
            designerStore.insertLayer({
                ...clone,
                clone: { ...clone.clone, transform: translation(17, 9) }
            });
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids[name]).canvas, 99, EDIT);
            bumpLayerPixels(ids[name]);
            const damage = { rect: EDIT, layerIds: [ids[name]] };
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: withCloneDamage(damage, designerStore.state.layers, WIDTH, HEIGHT)
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    it('an edit in a regular group composites by rectangle the same way as a full pass', () => {
        const ids = buildDocument('normal');
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(ids.overlay).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.overlay] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    /// Dissolve noise is anchored to the document.
    it.each<[BlendMode, BlendMode]>([
        ['vivid-light', 'linear-dodge'],
        ['subtract', 'linear-dodge'],
        ['darker-color', 'linear-dodge'],
        ['hard-mix', 'linear-dodge'],
        ['dissolve', 'dissolve']
    ])(
        'layer "%s" and group "%s" composite by rectangle the same way as a full pass',
        (mode, groupMode) => {
            const ids = buildDocument('normal');
            designerStore.setLayerBlendMode(ids.above, mode);
            const group = designerStore.state.layerGroups[0];
            designerStore.setGroupBlendMode(group.id, groupMode);
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids.above).canvas, 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids.above] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    it.each<[string, 'canvas' | 'mask']>([
        ['bg', 'canvas'],
        ['invert', 'mask']
    ])(
        'edit "%s" (%s) under a Dissolve adjustment composites by rectangle the same way as a full pass',
        (name, surface) => {
            const ids = buildDocument();
            designerStore.setLayerBlendMode(ids.invert, 'dissolve');
            designerStore.setLayerOpacity(ids.invert, 70);
            designerStore.addLayerMask(ids.invert);
            noise(layerOf(ids.invert).mask, 7, { x: 0, y: 0, width: WIDTH, height: HEIGHT });
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids[name])[surface], 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids[name]] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    /// A vector layer parameter edit has no rectangle: full rebuild, checkpoints refreshed.
    it.each(['shapeBelow', 'shapeAbove'])(
        'edit of shape "%s" and the following partial pass give the same result as a full pass',
        (name) => {
            const ids = buildDocument();
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            const shape = layerOf(ids[name]).shape;
            if (!shape) throw new Error('no shape');
            designerStore.setLayerShape(ids[name], { ...shape, x: shape.x + 3, fill: '#20a040' });
            compositeLayers(screen, WIDTH, HEIGHT, { pool });
            noise(layerOf(ids.above).canvas, 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids.above] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    /// Filters read neighbours, so the rectangle needs a window margin. Camera Raw vignette and
    /// grain are anchored to the document frame.
    it.each<Filter>([
        { kind: 'gaussianBlur', radius: 4 },
        { kind: 'surfaceBlur', radius: 3, threshold: 30 },
        {
            ...(defaultFilter('cameraRaw') as Extract<Filter, { kind: 'cameraRaw' }>),
            clarity: 60,
            shadows: 40,
            vignetteAmount: -70,
            grainAmount: 40
        }
    ])(
        'edit under filter layer "$kind" composites by rectangle the same way as a full pass',
        (filter) => {
            const ids = buildDocument();
            designerStore.setActiveLayer(ids.bg);
            designerStore.addAdjustmentLayer(filter, 'blur');
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids.bg).canvas, 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids.bg] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    /// Effects read neighbour alpha; gradients and patterns are anchored to the document.
    it.each<[string, Partial<LayerStyle>]>([
        [
            'shadow with spread',
            {
                dropShadow: {
                    ...DEFAULT_LAYER_STYLE.dropShadow,
                    enabled: true,
                    size: 4,
                    spread: 50,
                    distance: 3
                }
            }
        ],
        [
            'outer glow in Vivid Light mode',
            {
                outerGlow: {
                    ...DEFAULT_LAYER_STYLE.outerGlow,
                    enabled: true,
                    size: 3,
                    blendMode: 'vivid-light'
                }
            }
        ],
        [
            'inner shadow',
            {
                innerShadow: {
                    ...DEFAULT_LAYER_STYLE.innerShadow,
                    enabled: true,
                    size: 3,
                    choke: 30,
                    distance: 2
                }
            }
        ],
        [
            'inner glow from the center',
            {
                innerGlow: {
                    ...DEFAULT_LAYER_STYLE.innerGlow,
                    enabled: true,
                    source: 'center',
                    size: 3
                }
            }
        ],
        ['satin', { satin: { ...DEFAULT_LAYER_STYLE.satin, enabled: true, size: 3, distance: 4 } }],
        [
            'color overlay under a partial fill',
            {
                fillOpacity: 40,
                colorOverlay: {
                    ...DEFAULT_LAYER_STYLE.colorOverlay,
                    enabled: true,
                    blendMode: 'hue',
                    opacity: 70
                }
            }
        ],
        [
            'radial gradient',
            {
                gradientOverlay: {
                    ...DEFAULT_LAYER_STYLE.gradientOverlay,
                    enabled: true,
                    kind: 'radial',
                    blendMode: 'multiply'
                }
            }
        ],
        [
            'pattern',
            {
                patternOverlay: {
                    ...DEFAULT_LAYER_STYLE.patternOverlay,
                    enabled: true,
                    pattern: 'bricks',
                    opacity: 60
                }
            }
        ],
        [
            'center stroke',
            {
                stroke: {
                    ...DEFAULT_LAYER_STYLE.stroke,
                    enabled: true,
                    position: 'center',
                    width: 4
                }
            }
        ],
        [
            'pillow emboss',
            { bevel: { ...DEFAULT_LAYER_STYLE.bevel, enabled: true, kind: 'pillow', size: 3 } }
        ],
        [
            'chisel emboss',
            {
                bevel: {
                    ...DEFAULT_LAYER_STYLE.bevel,
                    enabled: true,
                    kind: 'emboss',
                    technique: 'chiselSoft',
                    size: 3
                }
            }
        ],
        [
            'Multiply shadow without knockout under a partial fill',
            {
                fillOpacity: 40,
                dropShadow: {
                    ...DEFAULT_LAYER_STYLE.dropShadow,
                    enabled: true,
                    knockout: false,
                    size: 2,
                    distance: 3
                }
            }
        ],
        [
            'inner effects on a group',
            {
                blendInteriorAsGroup: true,
                colorOverlay: {
                    ...DEFAULT_LAYER_STYLE.colorOverlay,
                    enabled: true,
                    blendMode: 'screen',
                    opacity: 70
                },
                innerShadow: { ...DEFAULT_LAYER_STYLE.innerShadow, enabled: true, size: 2 }
            }
        ],
        [
            'diamond-gradient stroke and a glow with contour and noise',
            {
                stroke: {
                    ...DEFAULT_LAYER_STYLE.stroke,
                    enabled: true,
                    position: 'center',
                    width: 3,
                    fill: 'gradient',
                    gradient: { ...DEFAULT_LAYER_STYLE.stroke.gradient, kind: 'diamond' }
                },
                outerGlow: {
                    ...DEFAULT_LAYER_STYLE.outerGlow,
                    enabled: true,
                    size: 3,
                    contour: 'ring',
                    antiAliased: true,
                    noise: 30,
                    range: 30
                }
            }
        ],
        [
            'disabled channel',
            {
                channels: { red: false, green: true, blue: true },
                colorOverlay: { ...DEFAULT_LAYER_STYLE.colorOverlay, enabled: true }
            }
        ],
        [
            'blend if with layer and backdrop transitions',
            {
                blendIf: {
                    ...DEFAULT_LAYER_STYLE.blendIf,
                    gray: {
                        layer: { black: [40, 90], white: [255, 255] },
                        underlying: { black: [0, 0], white: [150, 220] }
                    },
                    blue: {
                        ...DEFAULT_LAYER_STYLE.blendIf.blue,
                        layer: { black: [0, 0], white: [100, 180] }
                    }
                },
                dropShadow: { ...DEFAULT_LAYER_STYLE.dropShadow, enabled: true, size: 2 }
            }
        ],
        [
            'shadow and inner glow in Dissolve mode',
            {
                dropShadow: {
                    ...DEFAULT_LAYER_STYLE.dropShadow,
                    enabled: true,
                    blendMode: 'dissolve',
                    size: 3
                },
                innerGlow: {
                    ...DEFAULT_LAYER_STYLE.innerGlow,
                    enabled: true,
                    blendMode: 'dissolve',
                    size: 3
                }
            }
        ]
    ])('layer edit: %s composites by rectangle the same way as a full pass', (_name, style) => {
        const ids = buildDocument();
        designerStore.setLayerStyle(ids.styled, { ...DEFAULT_LAYER_STYLE, ...style });
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(ids.styled).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.styled] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    it('an edit of a clipping base with Blend If composites by rectangle the same way as a full pass', () => {
        const ids = buildDocument();
        designerStore.setLayerStyle(ids.multiply, {
            ...DEFAULT_LAYER_STYLE,
            blendIf: {
                ...DEFAULT_LAYER_STYLE.blendIf,
                gray: {
                    layer: { black: [30, 120], white: [200, 240] },
                    underlying: { black: [20, 60], white: [255, 255] }
                }
            }
        });
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(ids.multiply).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.multiply] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    it('an edit of a styled layer in Dissolve mode composites by rectangle the same way as a full pass', () => {
        const ids = buildDocument();
        designerStore.setLayerStyle(ids.styled, {
            ...stroked(2, '#ff8000', 80),
            fillOpacity: 60
        });
        designerStore.setLayerBlendMode(ids.styled, 'dissolve');
        designerStore.setLayerOpacity(ids.styled, 70);
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(ids.styled).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.styled] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    it('an edit under a masked fill layer composites by rectangle the same way as a full pass', () => {
        const ids = buildDocument();
        designerStore.setActiveLayer(ids.bg);
        designerStore.addAdjustmentLayer(
            {
                kind: 'gradientFill',
                stops: [
                    { offset: 0, color: '#102030' },
                    { offset: 1, color: '#f0c080' }
                ],
                style: 'radial',
                angle: 30,
                scale: 80,
                reverse: false
            },
            'gradient'
        );
        const fillId = designerStore.state.activeLayerId ?? '';
        designerStore.setLayerOpacity(fillId, 70);
        designerStore.addLayerMask(fillId);
        layerOf(fillId)
            .mask?.getContext('2d')
            ?.clearRect(0, 0, WIDTH / 3, HEIGHT);
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(ids.bg).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.bg] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    it('an edit of colorize mask hints composites by rectangle the same way as a full pass', () => {
        buildDocument();
        designerStore.addLayer('colorize');
        const colorizeId = designerStore.state.activeLayerId ?? '';
        const result = new OffscreenCanvas(WIDTH, HEIGHT);
        noise(result, 41, { x: 0, y: 0, width: WIDTH, height: HEIGHT });
        designerStore.setLayerColorize(colorizeId, {
            ...newColorizeMask(),
            result: sharedSurface(result),
            transparent: null
        });
        noise(layerOf(colorizeId).canvas, 17, { x: 4, y: 4, width: 20, height: 12 });
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        noise(layerOf(colorizeId).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [colorizeId] }
        });

        expect(pixels(screen)).toEqual(fullComposite());
    });

    it.each<BlendMode>(['normal', 'screen'])(
        'translucent layer "%s" with a Multiply shadow composites by rectangle the same way as a full pass',
        (mode) => {
            const ids = buildDocument();
            designerStore.setLayerStyle(
                ids.styled,
                withEffect(DEFAULT_LAYER_STYLE, 'dropShadow', { enabled: true, size: 2 })
            );
            designerStore.setLayerOpacity(ids.styled, 60);
            designerStore.setLayerBlendMode(ids.styled, mode);
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids.styled).canvas, 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids.styled] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    it('a repeated pass does not create any canvas', () => {
        buildDocument();
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });

        const Original = globalThis.OffscreenCanvas;
        let created = 0;
        globalThis.OffscreenCanvas = class extends Original {
            constructor(width: number, height: number) {
                super(width, height);
                created += 1;
            }
        };
        try {
            compositeLayers(screen, WIDTH, HEIGHT, { pool });
        } finally {
            globalThis.OffscreenCanvas = Original;
        }

        expect(created).toBe(0);
    });

    it('an edit above an adjustment layer does not recompute the adjustment', () => {
        const ids = buildDocument();
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });
        vi.mocked(applyAdjustment).mockClear();

        noise(layerOf(ids.above).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.above] }
        });

        expect(applyAdjustment).not.toHaveBeenCalled();
    });

    /// The adjustment recomputes only within the damage expanded by twice the stroke reach.
    it('an edit under an adjustment layer recomputes the adjustment only in the touched area', () => {
        const ids = buildDocument();
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });
        vi.mocked(applyAdjustment).mockClear();

        noise(layerOf(ids.overlay).canvas, 99, EDIT);
        compositeLayers(screen, WIDTH, HEIGHT, {
            pool,
            damage: { rect: EDIT, layerIds: [ids.overlay] }
        });

        const processed = vi.mocked(applyAdjustment).mock.calls.map(([data]) => data.length / 4);
        expect(processed).toEqual([(EDIT.width + 8) * (EDIT.height + 8)]);
    });

    /**
     * Background, a layer below the shape, the shape and a layer above. The shape raster is
     * smaller than the document and offset.
     */
    function vectorDocument(setup: (ids: Record<string, string>) => void): Record<string, string> {
        const whole = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        designerStore.activate('', WIDTH, HEIGHT);
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'bg');
        const ids: Record<string, string> = { bg: designerStore.state.activeLayerId ?? '' };
        designerStore.addLayer('under');
        ids.under = designerStore.state.activeLayerId ?? '';
        addSquare('shape', '#3060c0', { x: 18, y: 6, width: 16, height: 14 });
        ids.shape = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('top');
        ids.top = designerStore.state.activeLayerId ?? '';
        designerStore.setLayerOpacity(ids.top, 60);

        noise(layerOf(ids.bg).canvas, 1, whole);
        noise(layerOf(ids.under).canvas, 2, { x: 12, y: 4, width: 20, height: 20 });
        noise(layerOf(ids.top).canvas, 3, whole);
        setup(ids);
        return ids;
    }

    const VECTOR_CASES: [string, (ids: Record<string, string>) => void][] = [
        [
            'the style stroke extends beyond the shape bounds',
            (ids) => designerStore.setLayerStyle(ids.shape, stroked(3, '#ff8000', 80))
        ],
        ['shape is a clipping base', (ids) => designerStore.toggleLayerClipped(ids.top)],
        [
            'shape is clipped to the layer below it',
            (ids) => designerStore.toggleLayerClipped(ids.shape)
        ],
        [
            'shape under a mask',
            (ids) => {
                designerStore.addLayerMask(ids.shape);
                const mask = layerOf(ids.shape).mask?.getContext('2d');
                if (!mask) throw new Error('no mask');
                mask.fillStyle = '#000000';
                mask.fillRect(0, 0, 24, HEIGHT);
            }
        ],
        [
            'shape in per-pixel mode',
            (ids) => designerStore.setLayerBlendMode(ids.shape, 'vivid-light')
        ]
    ];

    it.each(VECTOR_CASES)(
        '%s: a nearby edit composites by rectangle the same way as a full pass',
        (_name, setup) => {
            const ids = vectorDocument(setup);
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool });

            noise(layerOf(ids.top).canvas, 99, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                damage: { rect: EDIT, layerIds: [ids.top] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    it.each(VECTOR_CASES)('%s: compositing does not change after rasterization', (_name, setup) => {
        const ids = vectorDocument(setup);
        const before = fullComposite();

        designerStore.rasterizeLayer(ids.shape);

        expect(layerOf(ids.shape).kind).toBe('raster');
        expect(fullComposite()).toEqual(before);
    });

    /**
     * Background, a layer below the smart object, the object and a layer above. The noise source
     * is scaled 2x by its matrix, with a blur and a 60 % Multiply invert on top.
     */
    function smartDocument(setup: (ids: Record<string, string>) => void): Record<string, string> {
        const whole = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        designerStore.activate('', WIDTH, HEIGHT);
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'bg');
        const ids: Record<string, string> = { bg: designerStore.state.activeLayerId ?? '' };
        designerStore.addLayer('under');
        ids.under = designerStore.state.activeLayerId ?? '';

        const source = new OffscreenCanvas(8, 6);
        noise(source, 4, { x: 0, y: 0, width: 8, height: 6 });
        designerStore.addVectorLayer('smart', {
            kind: 'smart',
            smart: {
                ...newSmartObject(source, [2, 0, 0, 2, 16, 8]),
                filters: [
                    newSmartFilter({ kind: 'gaussianBlur', radius: 2 }),
                    { ...newSmartFilter({ kind: 'invert' }), opacity: 60, blendMode: 'multiply' }
                ]
            }
        });
        ids.smart = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('top');
        ids.top = designerStore.state.activeLayerId ?? '';
        designerStore.setLayerOpacity(ids.top, 60);

        noise(layerOf(ids.bg).canvas, 1, whole);
        noise(layerOf(ids.under).canvas, 2, { x: 12, y: 4, width: 20, height: 20 });
        noise(layerOf(ids.top).canvas, 3, whole);
        setup(ids);
        return ids;
    }

    const SMART_CASES: [string, (ids: Record<string, string>) => void][] = [
        ['smart filters on top of the object', () => {}],
        [
            'smart filters under their own mask',
            (ids) => {
                const mask = new OffscreenCanvas(WIDTH, HEIGHT);
                const ctx = mask.getContext('2d');
                if (!ctx) throw new Error('no mask');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, 24, HEIGHT);
                const smart = layerOf(ids.smart).smart;
                if (!smart) throw new Error('no smart object');
                designerStore.setLayerSmart(ids.smart, {
                    ...smart,
                    filterMask: sharedSurface(mask)
                });
            }
        ],
        ['object is a clipping base', (ids) => designerStore.toggleLayerClipped(ids.top)]
    ];

    /**
     * Document without a ready object: the flatten computes filters over its own area, as for
     * the screen-sized copy, so partial rebuilds rely on the `compositeReach` margin alone.
     */
    const inlineSource: CompositeSource = { ...documentSource, smartContent: undefined };

    it.each(
        SMART_CASES.flatMap(([name, setup]) => [
            [`${name}, object from the cache`, setup, documentSource] as const,
            [`${name}, filters in the composite`, setup, inlineSource] as const
        ])
    )(
        '%s: a nearby edit composites by rectangle the same way as a full pass',
        (_name, setup, source) => {
            const ids = smartDocument(setup);
            const pool = createCompositePool();
            const screen = target();
            compositeLayers(screen, WIDTH, HEIGHT, { pool, source });

            noise(layerOf(ids.top).canvas, 99, EDIT);
            noise(layerOf(ids.under).canvas, 98, EDIT);
            compositeLayers(screen, WIDTH, HEIGHT, {
                pool,
                source,
                damage: { rect: EDIT, layerIds: [ids.top, ids.under] }
            });

            expect(pixels(screen)).toEqual(fullComposite());
        }
    );

    /// The cache filters only the raster bounds plus the filter window margin.
    it.each(SMART_CASES)(
        '%s: the object from the cache matches the filters over the whole document',
        (_name, setup) => {
            smartDocument(setup);
            const inline = target();
            compositeLayers(inline, WIDTH, HEIGHT, {
                pool: createCompositePool(),
                source: inlineSource
            });

            expect(fullComposite()).toEqual(pixels(inline));
        }
    );

    /// While dragging, the object's filters are off; checkpoints are keyed on that too.
    it('smart filters suppressed during a move are restored in the cache above the adjustment too', () => {
        const ids = smartDocument(() => {});
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'invert');
        const pool = createCompositePool();
        const screen = target();
        compositeLayers(screen, WIDTH, HEIGHT, { pool });
        const filtered = pixels(screen);

        suspendSmartFilters(ids.smart);
        compositeLayers(screen, WIDTH, HEIGHT, { pool });
        expect(pixels(screen)).not.toEqual(filtered);

        suspendSmartFilters(null);
        compositeLayers(screen, WIDTH, HEIGHT, { pool });
        expect(pixels(screen)).toEqual(filtered);
    });

    it.each(SMART_CASES)('%s: compositing does not change after rasterization', (_name, setup) => {
        const ids = smartDocument(setup);
        const before = fullComposite();

        rasterizeLayer(ids.smart, () => {});

        expect(layerOf(ids.smart).kind).toBe('raster');
        expect(fullComposite()).toEqual(before);
    });
});
