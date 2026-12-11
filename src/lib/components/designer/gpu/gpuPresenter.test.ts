import { describe, it, expect, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { memoryKey } from './gpuPresenter';

installFakeCanvas();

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
