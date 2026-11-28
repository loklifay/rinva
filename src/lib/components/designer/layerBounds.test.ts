import { describe, it, expect, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { layerBounds } from './layerBounds';
import { bumpLayerPixels } from './pixelRevisions';

installFakeCanvas();

beforeEach(() => {
    designerStore.activate('', 100, 80);
    designerStore.initLayers(100, 80, undefined, 'Background');
});

function paint(x: number, y: number, width: number, height: number): void {
    const ctx = designerStore.getActiveLayer()?.canvas?.getContext('2d');
    if (!ctx) throw new Error('no layer canvas');
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(x, y, width, height);
}

describe('layer bounds', () => {
    it('a transparent layer has no bounds', () => {
        const layer = designerStore.getActiveLayer();
        if (!layer) throw new Error('no layer');

        expect(layerBounds(layer)).toBeNull();
    });

    it('is taken from the cache while the pixel revision is unchanged and recomputed after an edit', () => {
        paint(10, 20, 5, 5);
        const layer = designerStore.getActiveLayer();
        if (!layer) throw new Error('no layer');
        expect(layerBounds(layer)).toEqual({ x: 10, y: 20, width: 5, height: 5 });

        paint(60, 50, 10, 10);
        expect(layerBounds(layer)).toEqual({ x: 10, y: 20, width: 5, height: 5 });

        bumpLayerPixels(layer.id);
        expect(layerBounds(layer)).toEqual({ x: 10, y: 20, width: 60, height: 40 });
    });
});
