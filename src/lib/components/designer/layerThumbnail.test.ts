import { describe, it, expect } from 'vitest';
import { THUMBNAIL_SIZE, fitInto, layerThumbnail } from './layerThumbnail';

interface DrawCall {
    x: number;
    y: number;
    width: number;
    height: number;
}

function stubCanvas() {
    const draws: DrawCall[] = [];
    const fills: DrawCall[] = [];
    const ctx = {
        fillStyle: '',
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        clearRect() {},
        fillRect(x: number, y: number, width: number, height: number) {
            fills.push({ x, y, width, height });
        },
        drawImage(_source: unknown, x: number, y: number, width: number, height: number) {
            draws.push({ x, y, width, height });
        }
    };
    const node = { width: 0, height: 0, getContext: () => ctx };
    return { node: node as unknown as HTMLCanvasElement, draws, fills };
}

function source(width: number, height: number): OffscreenCanvas {
    return { width, height } as OffscreenCanvas;
}

describe('layer thumbnail', () => {
    it('a wide frame is fitted by width and centered', () => {
        expect(fitInto(400, 200, 36)).toEqual({ x: 0, y: 9, width: 36, height: 18 });
    });

    it('an empty source does not cause a division by zero', () => {
        expect(fitInto(0, 10, 36)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    });

    it('is redrawn when the step changes, not on every row update', () => {
        const { node, draws } = stubCanvas();
        const layer = source(100, 100);
        const action = layerThumbnail(node, { source: layer, version: 'a', kind: 'image' });

        action.update({ source: layer, version: 'a', kind: 'image' });
        expect(draws).toHaveLength(1);

        action.update({ source: layer, version: 'b', kind: 'image' });
        expect(draws).toHaveLength(2);
        expect(node.width).toBe(THUMBNAIL_SIZE);
    });

    it('a new layer canvas redraws the thumbnail even on the same step', () => {
        const { node, draws } = stubCanvas();
        const action = layerThumbnail(node, {
            source: source(100, 100),
            version: 'a',
            kind: 'image'
        });

        action.update({ source: source(50, 100), version: 'a', kind: 'image' });

        expect(draws).toHaveLength(2);
    });

    it('a raster sized to the layer bounds lands in its place in the document frame', () => {
        const { node, draws } = stubCanvas();
        layerThumbnail(node, {
            source: source(20, 10),
            version: 'a',
            kind: 'image',
            frame: { x: 100, y: 50, width: 360, height: 180 }
        });

        expect(draws).toEqual([{ x: 10, y: 14, width: 2, height: 1 }]);
    });

    it('a mask is drawn over a black backdrop: transparent areas in it are hidden', () => {
        const { node, fills } = stubCanvas();
        layerThumbnail(node, { source: source(100, 50), version: 'a', kind: 'mask' });

        expect(fills).toEqual([{ x: 0, y: 9, width: 36, height: 18 }]);
    });
});
