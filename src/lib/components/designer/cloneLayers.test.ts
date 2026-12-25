import { describe, it, expect, beforeEach, vi } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Layer } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { contentRevision, newCloneLayer, withCloneDamage } from './cloneLayers';
import { bumpLayerPixels } from './pixelRevisions';
import { newColorizeMask } from './colorizeMask';
import { convertToSmartObject } from './smartObjectOps';
import { sharedSurface } from './smartObjects';
import { layerPixels, translation, vectorBounds } from './vectorLayers';

installFakeCanvas();

const SIZE = 32;

function noise(canvas: OffscreenCanvas | null, seed: number): void {
    const ctx = canvas?.getContext('2d');
    if (!ctx) throw new Error('no context');
    const image = ctx.createImageData(8, 8);
    let state = seed;
    for (let i = 0; i < image.data.length; i++) {
        state = (state * 1103515245 + 12345) % 2147483648;
        image.data[i] = i % 4 === 3 ? 255 : state % 256;
    }
    ctx.putImageData(image, 4, 4);
}

function pixelsOf(layer: Layer, dx = 0, dy = 0): Uint8ClampedArray {
    const placed = layerPixels(layer, SIZE, SIZE);
    if (!placed) throw new Error('no pixels');
    const ctx = new OffscreenCanvas(SIZE, SIZE).getContext('2d');
    if (!ctx) throw new Error('no context');
    ctx.drawImage(placed.image, placed.x + dx, placed.y + dy);
    return ctx.getImageData(0, 0, SIZE, SIZE).data;
}

function layerOf(id: string): Layer {
    const found = designerStore.state.layers.find((layer) => layer.id === id);
    if (!found) throw new Error(`no layer ${id}`);
    return found;
}

describe('clone layer', () => {
    let sourceId = '';
    let cloneId = '';

    beforeEach(() => {
        designerStore.activate('', SIZE, SIZE);
        designerStore.initLayers(SIZE, SIZE, undefined, 'bg');
        designerStore.addLayer('source');
        sourceId = designerStore.state.activeLayerId ?? '';
        noise(layerOf(sourceId).canvas, 7);
        const clone = newCloneLayer(layerOf(sourceId), 'clone');
        if (!clone?.clone) throw new Error('no clone');
        designerStore.insertLayer({
            ...clone,
            clone: { ...clone.clone, transform: translation(12, 6) }
        });
        cloneId = clone.id;
    });

    it('shows the source pixels through its own matrix and follows their edits', () => {
        expect(pixelsOf(layerOf(cloneId))).toEqual(pixelsOf(layerOf(sourceId), 12, 6));

        noise(layerOf(sourceId).canvas, 11);
        bumpLayerPixels(sourceId);

        expect(pixelsOf(layerOf(cloneId))).toEqual(pixelsOf(layerOf(sourceId), 12, 6));
    });

    it('the clone revision changes together with the source revision', () => {
        const before = contentRevision(cloneId);

        bumpLayerPixels(sourceId);

        expect(contentRevision(cloneId)).not.toBe(before);
    });

    it('shows a new colorize result of its source', () => {
        designerStore.setLayerColorize(sourceId, newColorizeMask());
        const before = pixelsOf(layerOf(cloneId));
        const result = new OffscreenCanvas(SIZE, SIZE);
        noise(result, 5);

        designerStore.setLayerColorize(sourceId, {
            ...newColorizeMask(),
            showHints: false,
            result: sharedSurface(result)
        });

        expect(pixelsOf(layerOf(cloneId))).not.toEqual(before);
        expect(pixelsOf(layerOf(cloneId))).toEqual(pixelsOf(layerOf(sourceId), 12, 6));
    });

    it('is framed by the colorize result of its source, not by the hints', () => {
        const result = new OffscreenCanvas(SIZE, SIZE);
        const ctx = result.getContext('2d');
        if (!ctx) throw new Error('no context');
        ctx.fillRect(2, 0, 16, 8);
        const hints = layerOf(sourceId).canvas?.getContext('2d');
        hints?.clearRect(0, 0, SIZE, SIZE);
        bumpLayerPixels(sourceId);

        designerStore.setLayerColorize(sourceId, {
            ...newColorizeMask(),
            result: sharedSurface(result)
        });
        expect(vectorBounds(layerOf(cloneId))).toEqual({ x: 14, y: 6, width: 16, height: 8 });

        hints?.fillRect(24, 0, 4, 4);
        bumpLayerPixels(sourceId);
        expect(vectorBounds(layerOf(cloneId))).toEqual({ x: 14, y: 6, width: 26, height: 8 });
    });

    it('is redrawn after a source edit without measuring the source', () => {
        const source = layerOf(sourceId).canvas?.getContext('2d');
        if (!source) throw new Error('no context');
        bumpLayerPixels(sourceId);
        const read = vi.spyOn(source, 'getImageData');

        layerPixels(layerOf(cloneId), SIZE, SIZE);

        expect(read).not.toHaveBeenCalled();
    });

    it('a clone of a clone points to the original source with the same matrix', () => {
        const nested = newCloneLayer(layerOf(cloneId), 'nested');

        expect(nested?.clone).toEqual({ sourceId, transform: translation(12, 6) });
    });

    it('the area touched by a source edit extends to the clone position', () => {
        const damage = withCloneDamage(
            { rect: { x: 4, y: 4, width: 8, height: 8 }, layerIds: [sourceId] },
            designerStore.state.layers,
            SIZE,
            SIZE
        );

        expect(damage).toEqual({
            rect: { x: 4, y: 4, width: 22, height: 16 },
            layerIds: [sourceId, cloneId]
        });
    });

    it('deleting the source leaves the clone raster with its last pixels', () => {
        const shown = pixelsOf(layerOf(cloneId));

        designerStore.removeLayer(sourceId);

        const clone = layerOf(cloneId);
        expect(clone.kind).toBe('raster');
        expect(clone.clone).toBeNull();
        expect(pixelsOf(clone)).toEqual(shown);
    });

    it('shifting the document moves the clone together with the source, not twice', () => {
        designerStore.transformLayers(SIZE, SIZE, translation(-3, 2));

        expect(pixelsOf(layerOf(cloneId))).toEqual(pixelsOf(layerOf(sourceId), 12, 6));
    });

    it('a source converted to a smart object remains the clone source', () => {
        const shown = pixelsOf(layerOf(cloneId));

        convertToSmartObject([layerOf(sourceId)], () => {});

        const smartId = designerStore.state.activeLayerId ?? '';
        expect(layerOf(cloneId).clone?.sourceId).toBe(smartId);
        expect(pixelsOf(layerOf(cloneId))).toEqual(shown);
    });
});
