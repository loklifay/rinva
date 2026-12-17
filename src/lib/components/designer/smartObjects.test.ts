import { describe, it, expect, beforeEach, vi } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Affine, Layer } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { layerPixels } from './vectorLayers';
import {
    MAX_SMART_FILTERS,
    newSmartObject,
    normalizeSmartFilters,
    sharedSurface,
    type StoredSmartFilter
} from './smartObjects';
import { beginSmartFilter, moveSmartFilter, replaceSmartContents } from './smartObjectOps';

installFakeCanvas();

const SIZE = 32;

function noise(canvas: OffscreenCanvas, seed: number): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no context');
    const image = ctx.createImageData(canvas.width, canvas.height);
    let state = seed;
    for (let i = 0; i < image.data.length; i++) {
        state = (state * 1103515245 + 12345) % 2147483648;
        image.data[i] = i % 4 === 3 ? 255 : state % 256;
    }
    ctx.putImageData(image, 0, 0);
}

function pixelsOf(layer: Layer): Uint8ClampedArray {
    const placed = layerPixels(layer, SIZE, SIZE);
    if (!placed) throw new Error('no pixels');
    const ctx = new OffscreenCanvas(SIZE, SIZE).getContext('2d');
    if (!ctx) throw new Error('no context');
    ctx.drawImage(placed.image, placed.x, placed.y);
    return ctx.getImageData(0, 0, SIZE, SIZE).data;
}

function scale(factor: number): Affine {
    return [factor, 0, 0, factor, 0, 0];
}

describe('smart object scale', () => {
    beforeEach(() => {
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
    });

    it('shrinking and re-enlarging the document loses no pixels, unlike a raster', () => {
        const raster = designerStore.state.layers[0];
        if (!raster.canvas) throw new Error('no canvas');
        noise(raster.canvas, 7);
        const source = new OffscreenCanvas(SIZE, SIZE);
        noise(source, 7);
        designerStore.addVectorLayer('smart', {
            kind: 'smart',
            smart: newSmartObject(source, [1, 0, 0, 1, 0, 0])
        });
        const original = pixelsOf(designerStore.state.layers[1]);

        designerStore.transformLayers(SIZE / 4, SIZE / 4, scale(0.25));
        designerStore.transformLayers(SIZE, SIZE, scale(4));

        const [rasterAfter, smartAfter] = designerStore.state.layers;
        expect(pixelsOf(smartAfter)).toEqual(original);
        expect(pixelsOf(rasterAfter)).not.toEqual(original);
        expect(smartAfter.smart?.source.canvas).toBe(source);
    });

    it('copies of a layer keep sharing one filter mask after a document transform', () => {
        designerStore.addVectorLayer('smart', {
            kind: 'smart',
            smart: {
                ...newSmartObject(new OffscreenCanvas(4, 4), scale(1)),
                filterMask: sharedSurface(new OffscreenCanvas(SIZE, SIZE))
            }
        });
        designerStore.duplicateLayer(designerStore.state.activeLayerId ?? '');

        designerStore.transformLayers(SIZE / 2, SIZE / 2, scale(0.5));

        const [, original, copy] = designerStore.state.layers;
        expect(original.smart?.filterMask?.canvas).toMatchObject({
            width: SIZE / 2,
            height: SIZE / 2
        });
        expect(copy.smart?.filterMask).toBe(original.smart?.filterMask);
    });
});

describe('smart object commands', () => {
    let layerId = '';

    beforeEach(() => {
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
        designerStore.addVectorLayer('smart', {
            kind: 'smart',
            smart: newSmartObject(new OffscreenCanvas(4, 4), [2, 0, 0, 2, 10, 10])
        });
        layerId = designerStore.state.activeLayerId ?? '';
    });

    function smart() {
        const data = designerStore.state.layers.find((layer) => layer.id === layerId)?.smart;
        if (!data) throw new Error('no smart object');
        return data;
    }

    it('new content is centered where the previous content center was', () => {
        replaceSmartContents(layerId, new OffscreenCanvas(8, 2), 8, 2, () => {});

        expect(smart().source.canvas).toMatchObject({ width: 8, height: 2 });
        expect(smart().transform).toEqual([2, 0, 0, 2, 6, 12]);
    });

    it('cancelling a new filter restores the object and the document revision', () => {
        const before = smart();
        const revision = designerStore.state.revision;
        const pending = beginSmartFilter(layerId, { kind: 'gaussianBlur', radius: 2 });
        expect(smart().filters).toHaveLength(1);

        pending?.cancel();

        expect(smart()).toBe(before);
        expect(designerStore.state.revision).toBe(revision);
    });

    it('the first filter with a selection gets a mask from it and cancelling restores the selection', () => {
        const selection = {
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 8, height: SIZE },
            feather: 0,
            antiAlias: true
        } as const;
        designerStore.setSelection(selection);

        const pending = beginSmartFilter(layerId, { kind: 'gaussianBlur', radius: 2 });
        const mask = smart().filterMask?.canvas.getContext('2d');
        expect(mask?.getImageData(2, 2, 1, 1).data[3]).toBe(255);
        expect(mask?.getImageData(20, 2, 1, 1).data[3]).toBe(0);
        expect(designerStore.state.selection).toBeNull();

        pending?.cancel();

        expect(smart().filterMask).toBeNull();
        expect(designerStore.state.selection).toEqual(selection);
    });

    it('moving a filter changes the order of application', () => {
        const history = vi.fn();
        const blur = beginSmartFilter(layerId, { kind: 'gaussianBlur', radius: 2 });
        const invert = beginSmartFilter(layerId, { kind: 'invert' });
        if (!blur || !invert) throw new Error('no filters');

        moveSmartFilter(layerId, invert.filterId, 0, history);

        expect(smart().filters.map((filter) => filter.id)).toEqual([
            invert.filterId,
            blur.filterId
        ]);
        expect(history).toHaveBeenCalledWith('smartFilterOrder', { layerIds: [] });
    });
});

describe('smart filters from a project', () => {
    function stored(overrides: Partial<StoredSmartFilter>): StoredSmartFilter {
        return {
            id: 'f',
            correction: { kind: 'gaussianBlur', radius: 2 },
            visible: true,
            opacity: 100,
            blendMode: 'normal',
            ...overrides
        };
    }

    it('are clamped to limits, and fills and excess filters are dropped', () => {
        const filters = normalizeSmartFilters([
            stored({ opacity: 250, blendMode: 'vivid-light' }),
            stored({ correction: { kind: 'solidFill', color: '#ff0000' }, opacity: -5 }),
            stored({ blendMode: 'unknown', id: '' }),
            ...Array.from({ length: MAX_SMART_FILTERS }, () => stored({}))
        ]);

        expect(filters).toHaveLength(MAX_SMART_FILTERS - 1);
        expect(filters[0]).toMatchObject({ opacity: 100, blendMode: 'normal' });
        expect(filters[1].blendMode).toBe('normal');
        expect(filters[1].id).not.toBe('');
    });

    it('"Dissolve" is kept, the only one of the per-pixel modes', () => {
        const [filter] = normalizeSmartFilters([stored({ blendMode: 'dissolve' })]);

        expect(filter.blendMode).toBe('dissolve');
    });
});
