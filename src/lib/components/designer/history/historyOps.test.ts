import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import {
    getDefaultToolOptions,
    type Assistant,
    type HistorySnapshot,
    type HistorySource,
    type Layer,
    type PixelRect,
    type SelectionData,
    type SmartObjectData,
    type TextLayerData
} from '#lib/types/designer.js';
import { newSmartFilter, newSmartObject, sharedSurface } from '../smartObjects';
import { createDesignerClipboard } from '../clipboard.svelte';
import { createDocumentOps, type DocumentOps } from '../documentOps';
import { newText } from '../vectorOptions';
import { installFakeCanvas, type FakeContext } from './fakeCanvas';
import { createHistoryOps, type HistoryOps } from './historyOps';
import { TILE_SIZE } from './tiles';
import { layerPixelRevision } from '../pixelRevisions';
import { LinkedFollowers } from '../tools/linkedLayers';
import {
    addAdjustmentLayer,
    editLayerCorrection,
    resetLayerCorrection,
    toggleLayerMask
} from '../layerOps.svelte';
import { defaultAdjustment } from '../adjustments';
import { defaultFillOptions, fillDamage } from '../fill';
import { createMask, selectionFromMask, translateSelection } from '../selection';

installFakeCanvas();

const WIDTH = 1024;
const HEIGHT = 1024;
const FRAME_BYTES = WIDTH * HEIGHT * 4;
const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4;

let ops: HistoryOps;
let width = WIDTH;
let height = HEIGHT;

function newDocument(): void {
    width = WIDTH;
    height = HEIGHT;
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    ops = createHistoryOps({
        docSize: () => ({ width, height }),
        resizeDoc: (w, h) => {
            width = w;
            height = h;
        },
        composite: () => {},
        clearOverlay: () => {}
    });
    ops.syncMirror();
    ops.saveHistoryState('open');
}

function layerContext(layerId?: string): FakeContext {
    const layer = layerId
        ? designerStore.state.layers.find((l) => l.id === layerId)
        : designerStore.getActiveLayer();
    return layer!.canvas!.getContext('2d') as unknown as FakeContext;
}

/** Fills a uniform rectangle into the layer and marks it dirty. */
function paint(rect: PixelRect, value: number, layerId?: string): void {
    ops.markDirty(rect);
    const ctx = layerContext(layerId);
    const patch = ctx.createImageData(rect.width, rect.height);
    patch.data.fill(value);
    ctx.putImageData(patch, rect.x, rect.y);
}

function pixelAt(x: number, y: number, layerId?: string): number {
    return layerContext(layerId).getImageData(x, y, 1, 1).data[0];
}

function documentOps(): DocumentOps {
    return createDocumentOps({
        docSize: () => ({ width, height }),
        mainCanvas: () => null,
        mainCtx: () => null,
        resizeDoc: (w, h) => {
            width = w;
            height = h;
        },
        composite: () => {},
        markDirty: ops.markDirty,
        saveHistory: ops.saveHistoryState,
        commitSelection: ops.commitSelection,
        discardStep: ops.discardStep,
        beginPreview: () => {},
        endPreview: () => {},
        newLayerName: () => 'Layer',
        showSelectionPreview: () => {},
        clipboard: createDesignerClipboard()
    });
}

function currentIndex(): number {
    return designerStore.state.historyIndex;
}

function undo(): void {
    ops.applyTransition(currentIndex(), currentIndex() - 1);
    designerStore.goToHistory(currentIndex() - 1);
}

function redo(): void {
    ops.applyTransition(currentIndex(), currentIndex() + 1);
    designerStore.goToHistory(currentIndex() + 1);
}

beforeAll(installFakeCanvas);
beforeEach(newDocument);

describe('history step weight', () => {
    it('a stroke costs the touched tiles, not the whole frame', () => {
        paint({ x: 4, y: 4, width: 8, height: 8 }, 200);
        ops.saveHistoryState('brush');

        expect(designerStore.state.historyMemoryBytes).toBe(TILE_BYTES * 2);
        expect(designerStore.state.historyMemoryBytes).toBeLessThan(FRAME_BYTES);
    });

    it('the first step stores no pixels: there is nothing to undo it to', () => {
        expect(designerStore.state.historyMemoryBytes).toBe(0);
    });

    it('an edit covering almost the whole frame is described by a snapshot, not by a hundred tiles', () => {
        paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 90);
        ops.saveHistoryState('fill');

        expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES * 2);
    });

    it('consecutive full-frame edits share the frame between adjacent steps', () => {
        paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 90);
        ops.saveHistoryState('fill');
        paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 40);
        ops.saveHistoryState('fill');

        expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES * 3);
        undo();
        expect(pixelAt(5, 5)).toBe(90);
    });

    it('a new first step after eviction releases its pixels', () => {
        const limit = settingsStore.state.designer.historyLimit;
        settingsStore.state.designer.historyLimit = 5;
        try {
            for (let step = 1; step <= 5; step++) {
                paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, step * 10);
                ops.saveHistoryState('fill');
            }
        } finally {
            settingsStore.state.designer.historyLimit = limit;
        }

        expect(designerStore.state.history).toHaveLength(5);
        expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES * 5);
        undo();
        expect(pixelAt(5, 5)).toBe(40);
    });

    it('a step without a pixel edit costs nothing', () => {
        designerStore.setLayerName(designerStore.state.activeLayerId!, 'Layer');
        ops.saveHistoryState('layerRename', { layerIds: [] });

        expect(designerStore.state.historyMemoryBytes).toBe(0);
    });

    it('selection masks the document no longer holds count once each', () => {
        const select = (coverage: number) =>
            ops.commitSelection(
                selectionFromMask(createMask(WIDTH, HEIGHT, coverage), true),
                'selectionMask'
            );
        select(255);
        expect(designerStore.state.historyMemoryBytes).toBe(0);

        select(128);
        select(64);
        expect(designerStore.state.historyMemoryBytes).toBe(WIDTH * HEIGHT * 2);

        designerStore.setSelection(null);
        ops.saveHistoryState('deselect', { layerIds: [] });
        expect(designerStore.state.historyMemoryBytes).toBe(WIDTH * HEIGHT * 3);
    });

    it('evicting a step removes its whole weight', () => {
        paint({ x: 4, y: 4, width: 8, height: 8 }, 10);
        ops.saveHistoryState('brush');
        const afterFirst = designerStore.state.historyMemoryBytes;

        paint({ x: 600, y: 600, width: 8, height: 8 }, 20);
        ops.saveHistoryState('brush');
        expect(designerStore.state.historyMemoryBytes).toBe(afterFirst * 2);

        undo();
        paint({ x: 700, y: 700, width: 8, height: 8 }, 30);
        ops.saveHistoryState('brush');
        expect(designerStore.state.historyMemoryBytes).toBe(afterFirst * 2);
    });
});

describe('undo and redo', () => {
    it('restore the previous pixels and put them back', () => {
        paint({ x: 10, y: 10, width: 4, height: 4 }, 128);
        ops.saveHistoryState('brush');
        expect(pixelAt(11, 11)).toBe(128);

        undo();
        expect(pixelAt(11, 11)).toBe(0);

        redo();
        expect(pixelAt(11, 11)).toBe(128);
    });

    it('restore the outermost column and row of a tile', () => {
        const edge = TILE_SIZE - 1;
        paint({ x: edge - 3, y: edge - 3, width: 4, height: 4 }, 128);
        ops.saveHistoryState('brush');

        undo();
        expect([pixelAt(edge, edge), pixelAt(edge, edge - 3), pixelAt(edge - 3, edge)]).toEqual([
            0, 0, 0
        ]);

        redo();
        expect([pixelAt(edge, edge), pixelAt(edge, edge - 3), pixelAt(edge - 3, edge)]).toEqual([
            128, 128, 128
        ]);
    });

    it('restore an edit across a tile boundary on both sides of it', () => {
        const rect = { x: TILE_SIZE - 2, y: TILE_SIZE - 2, width: 4, height: 4 };
        const corners = (): number[] => [
            pixelAt(TILE_SIZE - 1, TILE_SIZE - 1),
            pixelAt(TILE_SIZE, TILE_SIZE - 1),
            pixelAt(TILE_SIZE - 1, TILE_SIZE),
            pixelAt(TILE_SIZE, TILE_SIZE)
        ];
        paint(rect, 128);
        ops.saveHistoryState('brush');

        undo();
        expect(corners()).toEqual([0, 0, 0, 0]);

        redo();
        expect(corners()).toEqual([128, 128, 128, 128]);
    });

    it('restore the edge a content-aware fill grows into the next tile', () => {
        const selection: SelectionData = {
            type: 'rectangle',
            bounds: { x: TILE_SIZE - 32, y: 0, width: 32, height: 16 },
            feather: 0,
            antiAlias: true
        };
        const options = { ...defaultFillOptions(), contents: 'contentAware' as const };
        ops.markDirty(fillDamage(selection, WIDTH, HEIGHT, options));
        const ctx = layerContext();
        const filled = ctx.createImageData(32 + options.expand, 16);
        filled.data.fill(200);
        ctx.putImageData(filled, TILE_SIZE - 32, 0);
        ops.saveHistoryState('fill');

        undo();
        expect(pixelAt(TILE_SIZE + options.expand - 1, 8)).toBe(0);
        redo();
        expect(pixelAt(TILE_SIZE + options.expand - 1, 8)).toBe(200);
    });

    it('leave the pixels of a layer the step did not touch', () => {
        paint({ x: 10, y: 10, width: 4, height: 4 }, 70);
        ops.saveHistoryState('brush');
        const background = designerStore.state.activeLayerId!;

        designerStore.addLayer('Layer 2');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        paint({ x: 500, y: 500, width: 4, height: 4 }, 140);
        ops.saveHistoryState('brush');

        const untouched = designerStore.state.layers.find((l) => l.id === background)!.canvas;
        undo();

        expect(pixelAt(11, 11, background)).toBe(70);
        expect(designerStore.state.layers.find((l) => l.id === background)!.canvas).toBe(untouched);
    });

    it('bump the pixel revision only for rewritten layers', () => {
        const background = designerStore.state.activeLayerId!;
        designerStore.addLayer('Layer 2');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        const added = designerStore.state.activeLayerId!;
        const before = [layerPixelRevision(background), layerPixelRevision(added)];

        paint({ x: 10, y: 10, width: 4, height: 4 }, 90);
        ops.saveHistoryState('brush');
        expect(layerPixelRevision(background)).toBe(before[0]);
        expect(layerPixelRevision(added)).not.toBe(before[1]);

        const afterStroke = layerPixelRevision(added);
        undo();
        expect(layerPixelRevision(background)).toBe(before[0]);
        expect(layerPixelRevision(added)).not.toBe(afterStroke);
    });

    it('step over several edits at once', () => {
        paint({ x: 10, y: 10, width: 4, height: 4 }, 11);
        ops.saveHistoryState('brush');
        paint({ x: 20, y: 20, width: 4, height: 4 }, 22);
        ops.saveHistoryState('brush');
        paint({ x: 30, y: 30, width: 4, height: 4 }, 33);
        ops.saveHistoryState('brush');

        ops.applyTransition(3, 0);
        designerStore.goToHistory(0);

        expect(pixelAt(11, 11)).toBe(0);
        expect(pixelAt(21, 21)).toBe(0);
        expect(pixelAt(31, 31)).toBe(0);

        ops.applyTransition(0, 3);
        designerStore.goToHistory(3);

        expect(pixelAt(11, 11)).toBe(11);
        expect(pixelAt(21, 21)).toBe(22);
        expect(pixelAt(31, 31)).toBe(33);
    });

    it('after a full-frame edit the next stroke is undone correctly', () => {
        paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 60);
        ops.saveHistoryState('fill');

        paint({ x: 10, y: 10, width: 4, height: 4 }, 200);
        ops.saveHistoryState('brush');
        expect(pixelAt(11, 11)).toBe(200);

        undo();
        expect(pixelAt(11, 11)).toBe(60);

        undo();
        expect(pixelAt(11, 11)).toBe(0);
    });

    it('restore a filter applied within a selection, and the step costs the tiles of its bounds', async () => {
        const whole = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        const texture = layerContext().createImageData(WIDTH, HEIGHT);
        for (let i = 0; i < texture.data.length; i++) {
            texture.data[i] = i % 4 === 3 ? 255 : (i * 37 + (i >> 12)) % 256;
        }
        ops.markDirty(whole);
        layerContext().putImageData(texture, 0, 0);
        ops.saveHistoryState('fill');
        const around = (): number[] =>
            Array.from(layerContext().getImageData(270, 270, 80, 80).data);
        const before = around();

        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 300, y: 300, width: 20, height: 20 },
            feather: 4,
            antiAlias: true
        });
        const commands = documentOps();
        commands.beginAdjustment();
        await commands.commitAdjustment({ kind: 'gaussianBlur', radius: 3 });
        const after = around();

        expect(after).not.toEqual(before);
        expect(designerStore.state.history.at(-1)?.memoryBytes).toBe(TILE_BYTES * 2);
        undo();
        expect(around()).toEqual(before);
        redo();
        expect(around()).toEqual(after);
    });

    it('restore the selection together with the pixels', () => {
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 1, y: 1, width: 5, height: 5 },
            feather: 0,
            antiAlias: true
        });
        paint({ x: 1, y: 1, width: 5, height: 5 }, 99);
        ops.saveHistoryState('delete');
        designerStore.clearSelection();

        undo();
        expect(designerStore.state.selection).toBeNull();

        redo();
        expect(designerStore.state.selection?.bounds.width).toBe(5);
    });
});

describe('selection steps', () => {
    const frame: SelectionData = {
        type: 'rectangle',
        bounds: { x: 4, y: 4, width: 16, height: 16 },
        feather: 0,
        antiAlias: true
    };

    function bounds() {
        return designerStore.state.selection?.bounds ?? null;
    }

    afterEach(() => vi.useRealTimers());

    it('undoing a stroke keeps the selection, the next undo clears it', () => {
        ops.commitSelection(frame, 'selectRectangle');
        paint(frame.bounds, 200);
        ops.saveHistoryState('brush');

        for (let round = 0; round < 2; round++) {
            undo();
            expect(pixelAt(5, 5)).toBe(0);
            expect(bounds()).toEqual(frame.bounds);

            undo();
            expect(designerStore.state.selection).toBeNull();

            redo();
            expect(bounds()).toEqual(frame.bounds);
            expect(pixelAt(5, 5)).toBe(0);

            redo();
            expect(pixelAt(5, 5)).toBe(200);
            expect(bounds()).toEqual(frame.bounds);
        }
    });

    it('a step without pixels is recorded only if the selection changed', () => {
        ops.commitSelection(null, 'deselect');
        expect(designerStore.state.history).toHaveLength(1);

        ops.commitSelection(frame, 'selectRectangle');
        ops.commitSelection({ ...frame, bounds: { ...frame.bounds } }, 'selectRectangle');
        expect(designerStore.state.history).toHaveLength(2);
        expect(designerStore.state.history[1].memoryBytes).toBe(0);
    });

    it('selection menu commands are steps with their own labels', () => {
        const commands = documentOps();
        commands.deselect();
        commands.invertSelection();
        commands.selectAll();
        commands.selectAll();
        commands.invertSelection();
        commands.deselect();

        expect(designerStore.state.history.map((entry) => entry.action.key)).toEqual([
            'open',
            'selectAll',
            'invertSelection',
            'deselect'
        ]);
        undo();
        expect(designerStore.state.selection?.inverted).toBe(true);
        expect(bounds()).toEqual({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
    });

    it('dragging a marquee is one step for the result, checked against the recorded selection', () => {
        ops.commitSelection(frame, 'selectRectangle');
        designerStore.setSelection(translateSelection(frame, 2, 0));
        designerStore.setSelection(translateSelection(frame, 6, 0));
        ops.commitSelection(designerStore.state.selection, 'selectionMove');

        expect(designerStore.state.history).toHaveLength(3);
        undo();
        expect(bounds()).toEqual(frame.bounds);
    });

    it('arrow-key nudges are merged into one step', () => {
        vi.useFakeTimers();
        ops.commitSelection(frame, 'selectRectangle');
        vi.advanceTimersByTime(1000);
        for (let step = 0; step < 3; step++) {
            const current = designerStore.state.selection!;
            ops.commitSelection(translateSelection(current, 1, 0), 'selectionMove', 'nudge');
            vi.advanceTimersByTime(50);
        }

        expect(designerStore.state.history).toHaveLength(3);
        expect(bounds()?.x).toBe(7);
        undo();
        expect(bounds()).toEqual(frame.bounds);
    });

    it('a selection beyond the canvas edge is recorded clipped', () => {
        ops.commitSelection(translateSelection(frame, -10, 0), 'selectionMove');
        expect(bounds()).toEqual({ x: 0, y: 4, width: 10, height: 16 });

        ops.commitSelection(translateSelection(frame, -40, 0), 'selectionMove');
        expect(designerStore.state.selection).toBeNull();
        undo();
        expect(bounds()).toEqual({ x: 0, y: 4, width: 10, height: 16 });
    });
});

describe('layer composition', () => {
    it('undoing an add removes the layer, redo brings it back with its pixels', () => {
        designerStore.addLayer('Layer 2');
        const added = designerStore.state.activeLayerId!;
        paint({ x: 40, y: 40, width: 4, height: 4 }, 55);
        ops.saveHistoryState('layerAdd', { layerIds: [] });

        expect(designerStore.state.layers).toHaveLength(2);

        undo();
        expect(designerStore.state.layers).toHaveLength(1);

        redo();
        expect(designerStore.state.layers).toHaveLength(2);
        expect(pixelAt(41, 41, added)).toBe(55);
    });

    it('undoing a delete brings back the layer with its pixels', () => {
        designerStore.addLayer('Layer 2');
        const added = designerStore.state.activeLayerId!;
        paint({ x: 40, y: 40, width: 4, height: 4 }, 77);
        ops.saveHistoryState('layerAdd', { layerIds: [] });

        designerStore.removeLayer(added);
        ops.saveHistoryState('layerDelete', { layerIds: [] });
        expect(designerStore.state.layers).toHaveLength(1);

        undo();
        expect(designerStore.state.layers).toHaveLength(2);
        expect(pixelAt(41, 41, added)).toBe(77);
    });

    it('redoing an add brings back the adjustment layer', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');
        const added = designerStore.state.activeLayerId!;
        ops.saveHistoryState('layerAdd', { layerIds: [] });

        undo();
        expect(designerStore.state.layers).toHaveLength(1);

        redo();
        const restored = designerStore.state.layers.find((l) => l.id === added);
        expect(restored?.kind).toBe('adjustment');
        expect(restored?.adjustment).toEqual({ kind: 'invert' });
        expect(designerStore.state.activeLayerId).toBe(added);
    });

    it('undoing a delete brings back the adjustment layer', () => {
        designerStore.addAdjustmentLayer({ kind: 'desaturate' }, 'Desaturate');
        const added = designerStore.state.activeLayerId!;
        ops.saveHistoryState('layerAdd', { layerIds: [] });

        designerStore.removeLayer(added);
        ops.saveHistoryState('layerDelete', { layerIds: [] });
        expect(designerStore.state.layers).toHaveLength(1);

        undo();
        const restored = designerStore.state.layers.find((l) => l.id === added);
        expect(restored?.kind).toBe('adjustment');
        expect(restored?.adjustment).toEqual({ kind: 'desaturate' });

        redo();
        expect(designerStore.state.layers).toHaveLength(1);
    });

    it('an effect made of several adjustment layers is undone and redone as a whole', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');
        designerStore.addAdjustmentLayer({ kind: 'posterize', levels: 4 }, 'Posterize');
        const vignette = designerStore.state.activeLayerId!;
        designerStore.addLayerMask(vignette);
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        const order = designerStore.state.layers.map((l) => l.id);

        undo();
        expect(designerStore.state.layers).toHaveLength(1);

        redo();
        expect(designerStore.state.layers.map((l) => l.id)).toEqual(order);
        const masked = designerStore.state.layers.find((l) => l.id === vignette);
        expect(masked?.mask).not.toBeNull();
        expect(masked?.canvas).toBeNull();
    });

    it('undoing a delete returns the layer to its group', () => {
        designerStore.addLayer('Layer 2');
        const added = designerStore.state.activeLayerId!;
        const group = designerStore.addLayerGroup('Group');
        designerStore.assignLayerToGroup(added, group.id);
        ops.saveHistoryState('layerGroup', { layerIds: [] });

        designerStore.removeLayer(added);
        ops.saveHistoryState('layerDelete', { layerIds: [] });

        undo();
        expect(designerStore.state.layers.find((l) => l.id === added)?.groupId).toBe(group.id);
    });

    it('undo restores the layer order', () => {
        designerStore.addLayer('Layer 2');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        const order = designerStore.state.layers.map((l) => l.id);

        designerStore.moveLayer(order[1], 'down');
        ops.saveHistoryState('layerOrder', { layerIds: [] });
        expect(designerStore.state.layers.map((l) => l.id)).toEqual([order[1], order[0]]);

        undo();
        expect(designerStore.state.layers.map((l) => l.id)).toEqual(order);
    });
});

describe('merging slider steps', () => {
    function drag(layerId: string, values: number[]): void {
        for (const value of values) {
            designerStore.setLayerOpacity(layerId, value);
            ops.saveHistoryState('layerOpacity', {
                layerIds: [],
                merge: `layerOpacity:${layerId}`
            });
        }
    }

    function opacity(layerId: string): number | undefined {
        return designerStore.state.layers.find((l) => l.id === layerId)?.opacity;
    }

    afterEach(() => vi.useRealTimers());

    it('a drag is one step, and undo right after it restores the previous value', () => {
        const layerId = designerStore.state.activeLayerId!;
        drag(layerId, [80, 60, 40]);
        expect(designerStore.state.history).toHaveLength(2);

        undo();
        expect(opacity(layerId)).toBe(100);

        redo();
        expect(opacity(layerId)).toBe(40);
    });

    it('a drag after an undo is not merged with the undone step', () => {
        const layerId = designerStore.state.activeLayerId!;
        drag(layerId, [80]);
        undo();
        drag(layerId, [50]);

        expect(designerStore.state.history).toHaveLength(2);
        undo();
        expect(opacity(layerId)).toBe(100);
    });

    it('a different slider becomes a separate step', () => {
        const background = designerStore.state.activeLayerId!;
        designerStore.addLayer('Layer 2');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        const added = designerStore.state.activeLayerId!;
        drag(background, [70]);
        drag(added, [30]);

        undo();
        expect([opacity(background), opacity(added)]).toEqual([70, 100]);
    });

    it('resetting an adjustment is its own step and is merged neither with the slider before nor the slider after', () => {
        designerStore.addAdjustmentLayer({ kind: 'posterize', levels: 4 }, 'Posterize');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        const layerId = designerStore.state.activeLayerId!;
        const correction = () =>
            designerStore.state.layers.find((layer) => layer.id === layerId)?.adjustment;

        editLayerCorrection(layerId, { kind: 'posterize', levels: 9 }, ops.saveHistoryState);
        resetLayerCorrection(layerId, ops.saveHistoryState);
        editLayerCorrection(layerId, { kind: 'posterize', levels: 7 }, ops.saveHistoryState);

        expect(designerStore.state.history.map((entry) => entry.action.key)).toEqual([
            'open',
            'layerAdd',
            'layerAdjustment',
            'layerCorrectionReset',
            'layerAdjustment'
        ]);
        undo();
        expect(correction()).toEqual(defaultAdjustment('posterize'));
        undo();
        expect(correction()).toEqual({ kind: 'posterize', levels: 9 });
    });

    it('after a pause a drag starts a new step', () => {
        vi.useFakeTimers();
        const layerId = designerStore.state.activeLayerId!;
        drag(layerId, [80]);
        vi.advanceTimersByTime(1000);
        drag(layerId, [60]);

        undo();
        expect(opacity(layerId)).toBe(80);
    });
});

describe('merging steps with pixels', () => {
    function stroke(rect: PixelRect, value: number): void {
        paint(rect, value);
        ops.saveHistoryState('move', { merge: 'move:layer' });
    }

    it('a series is one step: "before" from the first edit, "after" from the last', () => {
        stroke({ x: 4, y: 4, width: 8, height: 8 }, 10);
        stroke({ x: 600, y: 600, width: 8, height: 8 }, 20);
        stroke({ x: 4, y: 4, width: 8, height: 8 }, 30);

        expect(designerStore.state.history).toHaveLength(2);
        expect(designerStore.state.historyMemoryBytes).toBe(TILE_BYTES * 4);
        undo();
        expect([pixelAt(5, 5), pixelAt(601, 601)]).toEqual([0, 0]);
        redo();
        expect([pixelAt(5, 5), pixelAt(601, 601)]).toEqual([30, 20]);
    });

    it('full-frame edits of a series hold one frame per side', () => {
        stroke({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 90);
        stroke({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 40);

        expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES * 2);
        undo();
        expect(pixelAt(5, 5)).toBe(0);
    });

    it('tiles and a full frame are not merged', () => {
        stroke({ x: 4, y: 4, width: 8, height: 8 }, 10);
        stroke({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, 40);

        expect(designerStore.state.history).toHaveLength(3);
        undo();
        expect(pixelAt(5, 5)).toBe(10);
    });
});

describe('vector layers', () => {
    const TEXT: TextLayerData = {
        ...newText(getDefaultToolOptions(), '#000000', 10, 10, null),
        text: 'Hello'
    };

    function addText(): string {
        designerStore.addVectorLayer('Hello', { kind: 'text', text: TEXT });
        ops.saveHistoryState('text', { layerIds: [] });
        return designerStore.state.activeLayerId!;
    }

    function layer(id: string): Layer | undefined {
        return designerStore.state.layers.find((item) => item.id === id);
    }

    it('a text edit is undone and redone without storing pixels', () => {
        const id = addText();
        designerStore.setLayerText(id, { ...TEXT, text: 'Bye', size: 48 });
        ops.saveHistoryState('textEdit', { layerIds: [] });

        expect(designerStore.state.historyMemoryBytes).toBe(0);

        undo();
        expect(layer(id)?.text).toEqual(TEXT);

        redo();
        expect(layer(id)?.text).toMatchObject({ text: 'Bye', size: 48 });
    });

    it('redoing an add brings back the text layer', () => {
        const id = addText();

        undo();
        expect(layer(id)).toBeUndefined();

        redo();
        expect(layer(id)).toMatchObject({ kind: 'text', text: TEXT, canvas: null });
    });

    it('undoing rasterization brings back the vector layer', () => {
        const id = addText();
        designerStore.rasterizeLayer(id);
        ops.saveHistoryState('layerRasterize', { layerIds: [id] });
        expect(layer(id)?.kind).toBe('raster');

        undo();
        expect(layer(id)).toMatchObject({ kind: 'text', text: TEXT, canvas: null });

        redo();
        expect(layer(id)).toMatchObject({ kind: 'raster', text: null });
        expect(layer(id)?.canvas).not.toBeNull();
    });
});

describe('smart objects', () => {
    const SOURCE_BYTES = 256 * 128 * 4;

    function addSmart(): string {
        designerStore.addVectorLayer('Object', {
            kind: 'smart',
            smart: newSmartObject(new OffscreenCanvas(256, 128), [1, 0, 0, 1, 10, 20])
        });
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        return designerStore.state.activeLayerId!;
    }

    function smartOf(id: string): SmartObjectData {
        const smart = designerStore.state.layers.find((item) => item.id === id)?.smart;
        if (!smart) throw new Error('no smart object');
        return smart;
    }

    it('filters and the matrix are undone and redone without copying the source', () => {
        const id = addSmart();
        const source = smartOf(id).source;
        const blur = newSmartFilter({ kind: 'gaussianBlur', radius: 3 });
        designerStore.setLayerSmart(id, { ...smartOf(id), filters: [blur] });
        ops.saveHistoryState('smartFilter', { layerIds: [] });
        designerStore.setLayerSmart(id, { ...smartOf(id), transform: [0.5, 0, 0, 0.5, 0, 0] });
        ops.saveHistoryState('transform', { layerIds: [] });

        expect(designerStore.state.historyMemoryBytes).toBe(0);

        undo();
        undo();
        expect(smartOf(id)).toMatchObject({ filters: [], transform: [1, 0, 0, 1, 10, 20] });
        expect(smartOf(id).source).toBe(source);

        redo();
        redo();
        expect(smartOf(id)).toMatchObject({ filters: [blur], transform: [0.5, 0, 0, 0.5, 0, 0] });
        expect(smartOf(id).source).toBe(source);
    });

    it('replacing the content counts a source the document released into the history', () => {
        const id = addSmart();
        const before = smartOf(id).source;
        designerStore.setLayerSmart(id, {
            ...smartOf(id),
            source: sharedSurface(new OffscreenCanvas(64, 64))
        });
        ops.saveHistoryState('smartReplace', { layerIds: [] });

        expect(designerStore.state.historyMemoryBytes).toBe(SOURCE_BYTES);

        undo();
        expect(smartOf(id).source).toBe(before);
        expect(designerStore.state.historyMemoryBytes).toBe(64 * 64 * 4);
    });

    it('undoing rasterization brings back the smart object with the same source', () => {
        const id = addSmart();
        const smart = smartOf(id);
        designerStore.rasterizeLayer(id);
        ops.saveHistoryState('layerRasterize', { layerIds: [id] });
        expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES + SOURCE_BYTES);

        undo();
        expect(designerStore.state.layers.find((item) => item.id === id)).toMatchObject({
            kind: 'smart',
            smart,
            canvas: null
        });
    });
});

describe('layer groups', () => {
    function group(): string {
        const layerId = designerStore.state.activeLayerId!;
        const created = designerStore.addLayerGroup('Group');
        designerStore.assignLayerToGroup(layerId, created.id);
        ops.saveHistoryState('layerGroup', { layerIds: [] });
        return created.id;
    }

    it('undoing grouping removes the group and membership, redo brings them back', () => {
        const layerId = designerStore.state.activeLayerId!;
        const groupId = group();

        undo();
        expect(designerStore.state.layerGroups).toEqual([]);
        expect(designerStore.getActiveLayer()?.groupId).toBeNull();

        redo();
        expect(designerStore.state.layerGroups.map((g) => g.id)).toEqual([groupId]);
        expect(designerStore.state.layers.find((l) => l.id === layerId)?.groupId).toBe(groupId);
    });

    it('undoing ungrouping brings back the group', () => {
        const groupId = group();
        designerStore.removeLayerGroup(groupId);
        ops.saveHistoryState('layerGroup', { layerIds: [] });

        undo();
        expect(designerStore.state.layerGroups.map((g) => g.id)).toEqual([groupId]);
        expect(designerStore.getActiveLayer()?.groupId).toBe(groupId);
    });

    it('undo restores the group visibility', () => {
        const groupId = group();
        designerStore.setGroupVisibility(groupId, false);
        ops.saveHistoryState('layerVisibility', { layerIds: [] });

        undo();
        expect(designerStore.state.layerGroups[0].visible).toBe(true);
    });

    it('history navigation does not expand a collapsed group', () => {
        const groupId = group();
        designerStore.setGroupVisibility(groupId, false);
        ops.saveHistoryState('layerVisibility', { layerIds: [] });
        designerStore.toggleGroupCollapsed(groupId);

        undo();
        expect(designerStore.state.layerGroups[0].collapsed).toBe(true);
    });
});

describe('global light', () => {
    beforeEach(newDocument);

    it('undo restores the previous light, redo the new one', () => {
        designerStore.setGlobalLight({ angle: 30, altitude: 45 });
        ops.saveHistoryState('layerStyle', { layerIds: [] });

        undo();
        expect(designerStore.state.globalLight).toEqual({ angle: 120, altitude: 30 });
        redo();
        expect(designerStore.state.globalLight).toEqual({ angle: 30, altitude: 45 });
    });
});

describe('mask properties', () => {
    it('undo restores the previous density and feather without storing pixels', () => {
        const layerId = designerStore.state.activeLayerId ?? '';
        designerStore.addLayerMask(layerId);
        ops.saveHistoryState('layerMask', { layerIds: [layerId] });
        designerStore.setLayerMaskProperties(layerId, { density: 30, feather: 8 });
        ops.saveHistoryState('maskProperties', { layerIds: [] });

        const properties = () => {
            const layer = designerStore.getActiveLayer();
            return [layer?.maskDensity, layer?.maskFeather];
        };
        expect(designerStore.state.history.at(-1)?.memoryBytes).toBe(0);
        undo();
        expect(properties()).toEqual([100, 0]);
        redo();
        expect(properties()).toEqual([30, 8]);
    });
});

describe('quick mask', () => {
    it('undoing exit restores the mode, undoing entry restores the previous selection without the mode', () => {
        const before = designerStore.state.selection;
        const filmed = selectionFromMask(createMask(WIDTH, HEIGHT, 255), true);
        designerStore.setSelection(filmed);
        designerStore.setQuickMask(true);
        ops.saveHistoryState('quickMaskOn', { layerIds: [] });
        designerStore.setQuickMask(false);
        ops.saveHistoryState('quickMaskOff', { layerIds: [] });

        undo();
        expect(designerStore.state.quickMask).toBe(true);
        expect(designerStore.state.selection).toBe(filmed);
        undo();
        expect(designerStore.state.quickMask).toBe(false);
        expect(designerStore.state.selection).toBe(before);
        redo();
        expect(designerStore.state.quickMask).toBe(true);
    });
});

describe('selection into the mask of a new layer', () => {
    const area = { x: 10, y: 10, width: 20, height: 20 };

    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    function select(): void {
        designerStore.setSelection({
            type: 'rectangle',
            bounds: area,
            feather: 0,
            antiAlias: true
        });
        ops.saveHistoryState('selection', { layerIds: [] });
    }

    function maskAlpha(layerId: string, x: number, y: number): number | undefined {
        const mask = designerStore.state.layers.find((layer) => layer.id === layerId)?.mask;
        return mask?.getContext('2d')?.getImageData(x, y, 1, 1).data[3];
    }

    it('an adjustment layer gets a mask from the selection, and undo restores the selection without the layer', () => {
        select();

        addAdjustmentLayer({ kind: 'invert' }, ops.saveHistoryState);
        const added = designerStore.state.activeLayerId ?? '';
        expect(maskAlpha(added, 15, 15)).toBe(255);
        expect(maskAlpha(added, 5, 5)).toBe(0);
        expect(designerStore.state.selection).toBeNull();

        undo();
        expect(designerStore.state.layers).toHaveLength(1);
        expect(designerStore.state.selection?.bounds).toEqual(area);

        redo();
        expect(maskAlpha(added, 15, 15)).toBe(255);
        expect(maskAlpha(added, 5, 5)).toBe(0);
        expect(designerStore.state.selection).toBeNull();
    });

    it('from quick mask the layer takes its coverage and leaves the mode in the same step', () => {
        select();
        designerStore.setQuickMask(true);
        ops.saveHistoryState('quickMaskOn', { layerIds: [] });

        addAdjustmentLayer({ kind: 'invert' }, ops.saveHistoryState);
        const added = designerStore.state.activeLayerId ?? '';
        expect(maskAlpha(added, 15, 15)).toBe(255);
        expect(maskAlpha(added, 5, 5)).toBe(0);
        expect(designerStore.state.quickMask).toBe(false);

        undo();
        expect(designerStore.state.quickMask).toBe(true);
        expect(designerStore.state.selection?.bounds).toEqual(area);
    });

    it('a new layer mask reveals the selected area and clears the selection in the same step', () => {
        const layerId = designerStore.state.activeLayerId ?? '';
        select();

        toggleLayerMask(layerId, ops.saveHistoryState);
        expect(maskAlpha(layerId, 15, 15)).toBe(255);
        expect(maskAlpha(layerId, 5, 5)).toBe(0);
        expect(designerStore.state.selection).toBeNull();

        undo();
        expect(designerStore.getActiveLayer()?.mask).toBeNull();
        expect(designerStore.state.selection?.bounds).toEqual(area);
    });

    it('adding and deleting a mask are undone and redone even when a tile was marked before', () => {
        const layerId = designerStore.state.activeLayerId ?? '';
        select();

        ops.markDirty(area);
        toggleLayerMask(layerId, ops.saveHistoryState);
        undo();
        expect(designerStore.getActiveLayer()?.mask).toBeNull();
        redo();
        expect(maskAlpha(layerId, 15, 15)).toBe(255);

        ops.markDirty(area);
        toggleLayerMask(layerId, ops.saveHistoryState);
        undo();
        expect(maskAlpha(layerId, 15, 15)).toBe(255);
        expect(maskAlpha(layerId, 5, 5)).toBe(0);
        redo();
        expect(designerStore.getActiveLayer()?.mask).toBeNull();
    });
});

describe('linked layers', () => {
    function linkedPair(): [string, string] {
        const background = designerStore.state.activeLayerId!;
        designerStore.addLayer('Linked');
        const linked = designerStore.state.activeLayerId!;
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        designerStore.linkLayers([background, linked]);
        ops.saveHistoryState('layerLink', { layerIds: [] });
        return [background, linked];
    }

    function linkOf(layerId: string): string | null | undefined {
        return designerStore.state.layers.find((layer) => layer.id === layerId)?.linkId;
    }

    it('undoing linking breaks the link, redo restores it', () => {
        const [background, linked] = linkedPair();
        const linkId = linkOf(background);
        expect(linkId).toBeTruthy();
        expect(linkOf(linked)).toBe(linkId);

        undo();
        expect(linkOf(background)).toBeNull();
        expect(linkOf(linked)).toBeNull();

        redo();
        expect(linkOf(background)).toBe(linkId);
        expect(linkOf(linked)).toBe(linkId);
    });

    it('moving a linked layer is undone together with moving the active one', () => {
        const [background, linked] = linkedPair();
        paint({ x: 0, y: 0, width: 4, height: 4 }, 200, linked);
        ops.saveHistoryState('paint', { layerIds: [linked] });
        designerStore.setActiveLayer(background);

        const followers = LinkedFollowers.begin(background, WIDTH, HEIGHT);
        followers?.follow([1, 0, 0, 1, 100, 0]);
        ops.saveHistoryState('move', { layerIds: [] });
        expect(pixelAt(101, 1, linked)).toBe(200);
        expect(pixelAt(1, 1, linked)).toBe(0);

        undo();
        expect(pixelAt(1, 1, linked)).toBe(200);
        expect(pixelAt(101, 1, linked)).toBe(0);

        redo();
        expect(pixelAt(101, 1, linked)).toBe(200);
    });
});

describe('guides', () => {
    function guides(): { orientation: string; position: number }[] {
        return designerStore.state.guides.map((guide) => ({
            orientation: guide.orientation,
            position: guide.position
        }));
    }

    function addGuide(orientation: 'horizontal' | 'vertical', position: number): void {
        designerStore.addGuide(orientation, position);
        ops.saveHistoryState('guideAdd', { layerIds: [] });
    }

    it('undoing a rotation puts the guides back in place', () => {
        addGuide('vertical', 20);

        documentOps().transformDocument({ quarterTurns: 1 });
        expect(guides()).toEqual([{ orientation: 'horizontal', position: 20 }]);

        undo();
        expect(guides()).toEqual([{ orientation: 'vertical', position: 20 }]);

        redo();
        expect(guides()).toEqual([{ orientation: 'horizontal', position: 20 }]);
    });

    it('undoing a crop also restores the guides that fell outside the frame', () => {
        addGuide('vertical', 100);
        addGuide('horizontal', 900);

        documentOps().cropDocument({ x: 50, y: 0, width: 500, height: 500 });
        expect(guides()).toEqual([{ orientation: 'vertical', position: 50 }]);

        undo();
        expect(guides()).toEqual([
            { orientation: 'vertical', position: 100 },
            { orientation: 'horizontal', position: 900 }
        ]);
    });

    it('undo removes a placed guide', () => {
        addGuide('horizontal', 300);

        undo();
        expect(guides()).toEqual([]);
    });

    it('a crop transforms the drawing assistants, and undo restores them', () => {
        const focal: Assistant = { id: 'focal', kind: 'focal', points: [{ x: 120, y: 40 }] };
        designerStore.setAssistants([focal]);
        ops.saveHistoryState('assistantAdd', { layerIds: [] });

        documentOps().cropDocument({ x: 50, y: 0, width: 500, height: 500 });
        expect(designerStore.state.assistants[0].points).toEqual([{ x: 70, y: 40 }]);

        undo();
        expect(designerStore.state.assistants).toEqual([focal]);

        undo();
        expect(designerStore.state.assistants).toEqual([]);
    });
});

describe('mask of a layer without its own pixels', () => {
    it('a stroke on it is undone and redone', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');
        const id = designerStore.state.activeLayerId!;
        designerStore.addLayerMask(id);
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        designerStore.setLayerName(id, 'Renamed');
        ops.saveHistoryState('layerRename', { layerIds: [] });
        const coverage = () => {
            const mask = designerStore.getActiveLayer()?.mask?.getContext('2d');
            return mask?.getImageData(5, 5, 1, 1).data[3];
        };

        ops.markDirty({ x: 0, y: 0, width: 10, height: 10 }, 'mask');
        designerStore.getActiveLayer()?.mask?.getContext('2d')?.clearRect(0, 0, 10, 10);
        ops.saveHistoryState('maskPaint');
        expect(coverage()).toBe(0);

        undo();
        expect(coverage()).toBe(255);

        redo();
        expect(coverage()).toBe(0);
    });
});

describe('content-aware fill sampling area', () => {
    it.each([
        ['a flip', { flipX: true }],
        ['a half turn', { quarterTurns: 2 }]
    ])('%s of the document unsets it, and undo brings it back', (_name, transform) => {
        const area = designerStore.ensureSamplingArea();

        documentOps().transformDocument(transform);
        expect(designerStore.getSamplingArea()).toBeNull();

        undo();
        expect(designerStore.getSamplingArea()).toBe(area);
    });

    it('an area marked after a flip does not outlive undoing it', () => {
        documentOps().transformDocument({ flipX: true });
        const area = designerStore.ensureSamplingArea();

        undo();
        expect(designerStore.getSamplingArea()).toBeNull();

        redo();
        expect(designerStore.getSamplingArea()).toBe(area);
    });
});

function snapshot(name: string): HistorySnapshot {
    const taken = ops.captureSnapshot(name);
    designerStore.addHistorySnapshot(taken);
    return taken;
}

describe('history snapshots', () => {
    const SPOT = { x: 10, y: 10, width: 4, height: 4 };

    it('going to a snapshot restores the document as a new step, and undoing it restores the edits made after the snapshot', () => {
        const background = designerStore.state.activeLayerId!;
        paint(SPOT, 100);
        ops.saveHistoryState('brush');
        const taken = snapshot('Before edits');
        paint(SPOT, 30);
        ops.saveHistoryState('brush');
        designerStore.addLayer('New');
        ops.saveHistoryState('layerAdd', { layerIds: [] });

        ops.restoreSnapshot(taken);

        expect(pixelAt(11, 11, background)).toBe(100);
        expect(designerStore.state.layers.map((layer) => layer.id)).toEqual([background]);
        expect(designerStore.state.history.at(-1)?.action).toEqual({
            key: 'snapshotRestore',
            values: { name: 'Before edits' }
        });

        undo();
        expect(pixelAt(11, 11, background)).toBe(30);
        expect(designerStore.state.layers).toHaveLength(2);
    });

    it('a layer unchanged since the snapshot is not rewritten by the jump', () => {
        const taken = snapshot('Clean');
        designerStore.setLayerName(designerStore.state.activeLayerId!, 'Renamed');
        ops.saveHistoryState('layerRename', { layerIds: [] });

        ops.restoreSnapshot(taken);

        const step = designerStore.state.history.at(-1);
        const pixels = Object.values(step?.layerSnapshots ?? {}).map((layer) => layer.pixels);
        expect(pixels).toEqual([{ kind: 'unchanged' }]);
        expect(designerStore.getActiveLayer()?.name).toBe('Background');
    });

    it('a second snapshot without edits shares buffers with the first and adds no memory', () => {
        const first = snapshot('First');
        const used = designerStore.state.historyMemoryBytes;

        const second = snapshot('Second');

        const id = designerStore.state.activeLayerId!;
        expect(second.layers[id].surfaces.image).toBe(first.layers[id].surfaces.image);
        expect(designerStore.state.historyMemoryBytes).toBe(used);
        expect(used).toBe(FRAME_BYTES);
    });

    it('snapshot buffers count toward the memory limit and crowd out steps, but the snapshot itself is not evicted', () => {
        const budget = settingsStore.state.designer.historyMemoryLimitMb;
        settingsStore.state.designer.historyMemoryLimitMb = (FRAME_BYTES * 7) / (1024 * 1024);
        try {
            const taken = snapshot('Source');
            for (let step = 1; step <= 10; step++) {
                paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, step * 10);
                ops.saveHistoryState('fill');
            }

            // Six full-frame fill steps hold six frames, the seventh is the snapshot.
            expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES * 7);
            expect(designerStore.state.history).toHaveLength(6);
            expect(designerStore.state.historySnapshots).toEqual([taken]);

            designerStore.removeHistorySnapshot(taken.id);
            expect(designerStore.state.historyMemoryBytes).toBe(FRAME_BYTES * 6);
        } finally {
            settingsStore.state.designer.historyMemoryLimitMb = budget;
        }
    });

    it('a snapshot taken after an undo drops the farthest redo steps, and redo still matches the pixels', () => {
        const fills = [10, 20, 30, 40, 50, 60, 70];
        for (const value of fills) {
            paint({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, value);
            ops.saveHistoryState('fill');
        }
        for (let step = 0; step < 6; step++) undo();
        const budget = settingsStore.state.designer.historyMemoryLimitMb;
        settingsStore.state.designer.historyMemoryLimitMb = 1;
        try {
            snapshot('Early');
        } finally {
            settingsStore.state.designer.historyMemoryLimitMb = budget;
        }

        expect(designerStore.state.history).toHaveLength(5);
        expect(designerStore.state.historyIndex).toBe(0);
        expect(pixelAt(5, 5)).toBe(10);
        redo();
        expect(pixelAt(5, 5)).toBe(20);
        redo();
        expect(pixelAt(5, 5)).toBe(30);
        undo();
        expect(pixelAt(5, 5)).toBe(20);
    });
});

describe('history brush source', () => {
    const SPOT = { x: 10, y: 10, width: 4, height: 4 };

    function sourcePixel(source: HistorySource | null, layerId: string): number | string {
        const found = ops.sourcePixels(source, layerId);
        if (found.kind !== 'ready') return found.kind;
        return found.image.getContext('2d')!.getImageData(11, 11, 1, 1).data[0];
    }

    it('builds the layer as it was at the chosen step without touching the document', () => {
        const background = designerStore.state.activeLayerId!;
        paint(SPOT, 100);
        ops.saveHistoryState('brush');
        paint(SPOT, 30);
        ops.saveHistoryState('brush');
        const middle = designerStore.state.history[1];

        expect(sourcePixel({ kind: 'step', entryId: middle.id }, background)).toBe(100);
        expect(sourcePixel(null, background)).toBe(0);
        expect(pixelAt(11, 11, background)).toBe(30);
    });

    it('after an undo a source ahead of the current step is built by replaying', () => {
        const background = designerStore.state.activeLayerId!;
        paint(SPOT, 100);
        ops.saveHistoryState('brush');
        const last = designerStore.state.history[1];
        undo();

        expect(sourcePixel({ kind: 'step', entryId: last.id }, background)).toBe(100);
    });

    it('takes the snapshot pixels', () => {
        const background = designerStore.state.activeLayerId!;
        paint(SPOT, 100);
        ops.saveHistoryState('brush');
        const taken = snapshot('Hundred');
        paint(SPOT, 30);
        ops.saveHistoryState('brush');

        expect(sourcePixel({ kind: 'snapshot', snapshotId: taken.id }, background)).toBe(100);
    });

    it('does not find a layer that was not in the source', () => {
        designerStore.addLayer('New');
        ops.saveHistoryState('layerAdd', { layerIds: [] });

        expect(sourcePixel(null, designerStore.state.activeLayerId!)).toBe('missing');
    });
});
