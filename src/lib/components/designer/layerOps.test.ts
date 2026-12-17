import { describe, it, expect, beforeAll, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { CanvasContextError } from './canvas2d';
import { installFakeCanvas, withContextLimit } from './history/fakeCanvas';
import { DEFAULT_LAYER_STYLE, withEffect } from './layerStyleFormat';
import {
    beginAdjustmentLayer,
    clearLayerStyle,
    copiedStyle,
    copyLayerStyle,
    flattenImage,
    mergeSelectedBlocker,
    mergeSelectedLayers,
    mergeVisibleLayers,
    pasteLayerStyle,
    stampVisibleLayers,
    type HistoryPush
} from './layerOps.svelte';

installFakeCanvas();

function documentWithStyle() {
    designerStore.activate('', 8, 8);
    designerStore.initLayers(8, 8, undefined, 'bg');
    const source = designerStore.state.activeLayerId ?? '';
    const style = withEffect(DEFAULT_LAYER_STYLE, 'satin', { enabled: true });
    designerStore.setLayerStyle(source, style);
    designerStore.addLayer('target');
    const target = designerStore.state.activeLayerId ?? '';
    designerStore.addAdjustmentLayer({ kind: 'invert' }, 'invert');
    const adjustment = designerStore.state.activeLayerId ?? '';
    return { source, target, adjustment, style };
}

const layerOf = (id: string) => designerStore.state.layers.find((layer) => layer.id === id);

describe('layer style clipboard', () => {
    it('paste applies to the selected layers except adjustment layers, in one step', () => {
        const { source, target, adjustment, style } = documentWithStyle();
        copyLayerStyle(source);
        designerStore.toggleLayerSelection(target);
        const history = vi.fn();

        pasteLayerStyle(layerOf(target)!, history);

        expect(copiedStyle()).toEqual(style);
        expect(layerOf(target)?.style).toEqual(style);
        expect(layerOf(adjustment)?.style).toBeNull();
        expect(history).toHaveBeenCalledTimes(1);
    });

    it('clearing a layer without a style writes no step', () => {
        const { target } = documentWithStyle();
        designerStore.setActiveLayer(target);
        const history = vi.fn();

        clearLayerStyle(layerOf(target)!, history);

        expect(history).not.toHaveBeenCalled();
    });
});

describe('new adjustment layer', () => {
    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    it('cancelling the dialog removes the layer and the "modified" mark', () => {
        const { target } = documentWithStyle();
        designerStore.setActiveLayer(target);
        designerStore.markSaved(designerStore.state.revision);
        const layersBefore = designerStore.state.layers.map((layer) => layer.id);

        const pending = beginAdjustmentLayer({ kind: 'invert' });
        pending?.cancel();

        expect(designerStore.state.layers.map((layer) => layer.id)).toEqual(layersBefore);
        expect(designerStore.state.activeLayerId).toBe(target);
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('the dialog opens over a mask made from the selection, and cancelling restores the selection', () => {
        const { target } = documentWithStyle();
        designerStore.setActiveLayer(target);
        const selection = {
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 4, height: 8 },
            feather: 0,
            antiAlias: true
        } as const;
        designerStore.setSelection(selection);

        const pending = beginAdjustmentLayer({ kind: 'posterize', levels: 4 });
        const mask = layerOf(pending?.layerId ?? '')?.mask?.getContext('2d');
        expect(mask?.getImageData(1, 1, 1, 1).data[3]).toBe(255);
        expect(mask?.getImageData(6, 1, 1, 1).data[3]).toBe(0);
        expect(designerStore.state.selection).toBeNull();

        pending?.cancel();

        expect(designerStore.state.selection).toEqual(selection);
    });

    it('confirming applies the accepted adjustment and writes one add step', () => {
        const { target } = documentWithStyle();
        designerStore.setActiveLayer(target);
        const history = vi.fn();

        const pending = beginAdjustmentLayer({ kind: 'posterize', levels: 4 });
        pending?.commit({ kind: 'posterize', levels: 6 }, history);

        expect(layerOf(pending?.layerId ?? '')?.adjustment).toEqual({
            kind: 'posterize',
            levels: 6
        });
        expect(history).toHaveBeenCalledExactlyOnceWith('layerAdd', { layerIds: [] });
    });
});

/** Adds a layer with one painted cell and returns its ID. */
function paintedLayer(name: string, x: number, color: string): string {
    designerStore.addLayer(name);
    const id = designerStore.state.activeLayerId ?? '';
    const ctx = layerOf(id)?.canvas?.getContext('2d');
    if (ctx) {
        ctx.fillStyle = color;
        ctx.fillRect(x, 0, 1, 1);
    }
    return id;
}

function documentWithStripes() {
    designerStore.activate('', 4, 1);
    designerStore.initLayers(4, 1, undefined, 'bg');
    const background = designerStore.state.activeLayerId ?? '';
    const red = paintedLayer('red', 0, '#ff0000');
    const green = paintedLayer('green', 1, '#00ff00');
    const blue = paintedLayer('blue', 2, '#0000ff');
    return { background, red, green, blue };
}

function pixel(layerId: string, x: number): number[] {
    const ctx = layerOf(layerId)?.canvas?.getContext('2d');
    return [...(ctx?.getImageData(x, 0, 1, 1).data ?? [])];
}

describe('merging layers', () => {
    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    it('selected layers merge into the topmost of them, other layers are untouched', () => {
        const { background, red, green, blue } = documentWithStripes();
        designerStore.setActiveLayer(red);
        designerStore.toggleLayerSelection(blue);
        designerStore.setLayerOpacity(red, 50);
        const history = vi.fn();

        mergeSelectedLayers(history);

        expect(designerStore.state.layers.map((layer) => layer.id)).toEqual([
            background,
            green,
            blue
        ]);
        expect(pixel(blue, 0)).toEqual([255, 0, 0, 128]);
        expect(pixel(blue, 2)).toEqual([0, 0, 255, 255]);
        expect(layerOf(blue)?.opacity).toBe(100);
        expect(history).toHaveBeenCalledWith('layerMerge', { layerIds: [blue] });
    });

    it('selected layers from different groups do not merge', () => {
        const { red, blue } = documentWithStripes();
        const group = designerStore.addLayerGroup('g');
        designerStore.assignLayerToGroup(blue, group.id);
        designerStore.setActiveLayer(red);
        designerStore.toggleLayerSelection(blue);

        expect(mergeSelectedBlocker()).toBe('group');
    });

    it('visible layers merge into the bottom visible one, hidden ones remain', () => {
        const { background, green } = documentWithStripes();
        designerStore.setLayerVisibility(green, false);
        const history = vi.fn();

        mergeVisibleLayers(history);

        expect(designerStore.state.layers.map((layer) => layer.id)).toEqual([background, green]);
        expect(pixel(background, 0)).toEqual([255, 0, 0, 255]);
        expect(pixel(background, 1)).toEqual([0, 0, 0, 0]);
        expect(pixel(background, 2)).toEqual([0, 0, 255, 255]);
        expect(history).toHaveBeenCalledWith('layerMerge', { layerIds: [background] });
    });

    it.each([
        ['flatten', (history: HistoryPush) => flattenImage(history)],
        ['merge visible', (history: HistoryPush) => mergeVisibleLayers(history)],
        ['merge selected', (history: HistoryPush) => mergeSelectedLayers(history)]
    ])('%s without a 2D context leaves the document unchanged', (_name, merge) => {
        const { red, blue } = documentWithStripes();
        designerStore.setActiveLayer(red);
        designerStore.toggleLayerSelection(blue);
        const before = designerStore.state.layers;
        const history = vi.fn();

        expect(() => withContextLimit(0, () => merge(history))).toThrow(CanvasContextError);

        expect(designerStore.state.layers).toBe(before);
        expect(pixel(red, 0)).toEqual([255, 0, 0, 255]);
        expect(history).not.toHaveBeenCalled();
    });

    it('stamp visible puts the visible content on a new layer above the active one', () => {
        const { red, green } = documentWithStripes();
        designerStore.setActiveLayer(red);
        const history = vi.fn();

        stampVisibleLayers(history);

        const layers = designerStore.state.layers;
        const stamp = designerStore.state.activeLayerId ?? '';
        expect(layers).toHaveLength(5);
        expect(layers[2].id).toBe(stamp);
        expect(pixel(stamp, 0)).toEqual([255, 0, 0, 255]);
        expect(pixel(stamp, 1)).toEqual([0, 255, 0, 255]);
        expect(pixel(green, 1)).toEqual([0, 255, 0, 255]);
        expect(history).toHaveBeenCalledWith('layerStamp', { layerIds: [] });
    });
});
