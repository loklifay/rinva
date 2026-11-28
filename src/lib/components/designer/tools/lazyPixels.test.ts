import { describe, it, expect, vi } from 'vitest';
import { installFakeCanvas } from '../history/fakeCanvas';
import { LazyPixels } from './lazyPixels';

// Brushes that recompute pixels read the layer in tiles on demand. A stitching error shows as a
// shift or stripe at a tile border, which falls every 256 pixels and so under almost any stroke.

installFakeCanvas();

const WIDTH = 300;
const HEIGHT = 200;

function layer(): OffscreenCanvasRenderingContext2D {
    const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!ctx) throw new Error('no context');
    const image = ctx.createImageData(WIDTH, HEIGHT);
    for (let i = 0; i < image.data.length; i++) image.data[i] = (i * 7) % 251;
    ctx.putImageData(image, 0, 0);
    return ctx;
}

describe('layer pixels by tiles', () => {
    it('a read across a tile boundary matches the layer', () => {
        const ctx = layer();
        const pixels = new LazyPixels(ctx, WIDTH, HEIGHT);

        expect(pixels.read(240, 20, 40, 30).data).toEqual(ctx.getImageData(240, 20, 40, 30).data);
    });

    it('pixels beyond the layer edge are transparent', () => {
        const pixels = new LazyPixels(layer(), WIDTH, HEIGHT);

        const corner = pixels.read(WIDTH - 2, HEIGHT - 2, 4, 4).data;

        expect(corner[(3 * 4 + 3) * 4 + 3]).toBe(0);
        expect(corner[3]).not.toBe(0);
    });

    /// Written pixels are the stroke's results so far; the layer stays untouched until release.
    it('written values are visible to the next read while the layer stays unchanged', () => {
        const ctx = layer();
        const before = ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
        const pixels = new LazyPixels(ctx, WIDTH, HEIGHT);
        const patch = pixels.read(250, 10, 12, 6);
        patch.data.fill(9);

        pixels.write(patch, 250, 10);

        expect(pixels.read(250, 10, 12, 6).data).toEqual(patch.data);
        expect(ctx.getImageData(0, 0, WIDTH, HEIGHT).data).toEqual(before);
    });

    it('each tile is read from the layer once', () => {
        const ctx = layer();
        const read = vi.spyOn(ctx, 'getImageData');
        const pixels = new LazyPixels(ctx, WIDTH, HEIGHT);

        pixels.read(240, 20, 40, 30);
        pixels.read(250, 40, 20, 20);

        expect(read).toHaveBeenCalledTimes(2);
    });
});
