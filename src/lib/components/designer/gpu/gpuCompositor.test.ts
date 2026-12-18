import { describe, it, expect } from 'vitest';
import { FakeCanvas, installFakeCanvas } from '../history/fakeCanvas';
import { GpuCompositor } from './gpuCompositor';
import type { Surface } from './gpuDevice';

installFakeCanvas();

/** Compositor with a finished 6000×4000 frame over a device that only tracks its planes. */
function compositorOver(download: () => void) {
    const sizes: number[][] = [];
    const live = new Set<Surface>();
    const device = {
        width: 6000,
        height: 4000,
        gl: { RGBA8: 1 },
        plane: (width: number, height: number) => {
            const surface = {} as Surface;
            sizes.push([width, height]);
            live.add(surface);
            return surface;
        },
        discard: (surface: Surface) => live.delete(surface),
        pass: () => {},
        download
    };
    const compositor = Object.create(GpuCompositor.prototype) as GpuCompositor;
    Object.assign(compositor, { device, result: { texture: {} } });
    return { compositor, sizes, live };
}

describe('downscaled copy of the last frame', () => {
    it('uses buffers of its own size and frees them', () => {
        const { compositor, sizes, live } = compositorOver(() => {});

        expect(compositor.thumbnail(512, 341)).toBeInstanceOf(FakeCanvas);

        expect(sizes).toEqual([
            [512, 341],
            [512, 341]
        ]);
        expect(live.size).toBe(0);
    });

    it('frees the buffers when reading fails', () => {
        const { compositor, live } = compositorOver(() => {
            throw new Error('readPixels failed');
        });

        expect(() => compositor.thumbnail(512, 341)).toThrow('readPixels failed');
        expect(live.size).toBe(0);
    });
});
