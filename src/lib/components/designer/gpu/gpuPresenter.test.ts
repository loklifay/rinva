import { describe, it, expect, beforeEach, vi } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { GpuCompositor } from './gpuCompositor';
import { createGpuPresenter, memoryKey } from './gpuPresenter';

const MAX_SIZE = 128;

vi.mock('./gpuDevice', () => ({
    GpuDevice: class {
        maxSize = MAX_SIZE;
        gl: unknown;
        constructor(gl: unknown) {
            this.gl = gl;
        }
        warm() {}
    }
}));

installFakeCanvas();

describe('a document larger than the GPU accepts', () => {
    it('frees the previous frame and composites on the GPU again once it fits', () => {
        const render = vi.spyOn(GpuCompositor.prototype, 'render').mockImplementation(() => {});
        const unload = vi.spyOn(GpuCompositor.prototype, 'unload').mockImplementation(() => {});
        const gl = { drawingBufferWidth: 64, drawingBufferHeight: 64 };
        const canvas = { getContext: () => gl, addEventListener: () => {} };
        const presenter = createGpuPresenter(canvas as unknown as HTMLCanvasElement, {
            onRestored: () => {},
            onLost: () => {}
        });

        expect(presenter.render(64, 64, {})).toBe(true);
        expect(unload).not.toHaveBeenCalled();
        expect(presenter.render(MAX_SIZE + 1, 64, {})).toBe(false);
        expect(unload).toHaveBeenCalledTimes(1);
        expect(presenter.render(64, 64, {})).toBe(true);

        render.mockRestore();
        unload.mockRestore();
    });
});

describe('video memory overflow key', () => {
    let layerId: string;

    beforeEach(() => {
        designerStore.activate('', 64, 64);
        designerStore.initLayers(64, 64, undefined, 'Background');
        layerId = designerStore.state.activeLayerId ?? '';
        designerStore.addLayerMask(layerId);
    });

    const key = () => memoryKey(64, 64, 1024);

    it('changes when a mask stops clipping its layer', () => {
        const before = key();

        designerStore.toggleLayerMask(layerId);

        expect(key()).not.toBe(before);
    });

    it('changes when the mask itself is shown', () => {
        const before = key();

        designerStore.toggleMaskVisible(layerId);

        expect(key()).not.toBe(before);
    });

    it('stays the same when layer pixels or mask density change', () => {
        const before = key();

        designerStore.getActiveLayer()?.canvas?.getContext('2d')?.fillRect(0, 0, 8, 8);
        designerStore.setLayerMaskProperties(layerId, { density: 50 });

        expect(key()).toBe(before);
    });
});
