import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { PixelRect } from '#lib/types/designer.js';
import { sameGlobalLight } from '../layerStyleFormat';
import { installFakeCanvas } from './fakeCanvas';
import { createHistoryOps, type HistoryOps } from './historyOps';

installFakeCanvas();

const WIDTH = 64;
const HEIGHT = 64;

let ops: HistoryOps;

function newDocument(): void {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    ops = createHistoryOps({
        docSize: () => ({ width: WIDTH, height: HEIGHT }),
        resizeDoc: () => {},
        composite: () => {},
        clearOverlay: () => {}
    });
    ops.syncMirror();
    ops.saveHistoryState('open');
}

/** A stroke on the active layer, closed by a history step. */
function stroke(value: number): void {
    const rect: PixelRect = { x: 4, y: 4, width: 4, height: 4 };
    ops.markDirty(rect);
    const ctx = designerStore.getActiveLayer()!.canvas!.getContext('2d')!;
    const patch = ctx.createImageData(rect.width, rect.height);
    patch.data.fill(value);
    ctx.putImageData(patch, rect.x, rect.y);
    ops.saveHistoryState('brush');
}

function travel(to: number): void {
    ops.applyTransition(designerStore.state.historyIndex, to);
    designerStore.goToHistory(to);
}

function undo(): void {
    travel(designerStore.state.historyIndex - 1);
}

function redo(): void {
    travel(designerStore.state.historyIndex + 1);
}

function save(): void {
    designerStore.markSaved(designerStore.state.revision);
}

beforeAll(installFakeCanvas);
beforeEach(newDocument);

describe('saved state and history', () => {
    it('an opened document is saved, an edit changes that', () => {
        expect(designerStore.state.hasUnsavedChanges).toBe(false);

        stroke(10);

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });

    it('a selection step changes the document, and undoing it restores the saved state', () => {
        ops.commitSelection(
            {
                type: 'rectangle',
                bounds: { x: 2, y: 2, width: 8, height: 8 },
                feather: 0,
                antiAlias: true
            },
            'selectRectangle'
        );
        expect(designerStore.state.hasUnsavedChanges).toBe(true);

        undo();
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('Undo after saving returns to the unsaved state', () => {
        stroke(10);
        save();

        undo();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });

    it('returning to the saved step is saved again', () => {
        stroke(10);
        stroke(20);
        save();

        undo();
        undo();
        redo();
        redo();

        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('undoing an edit made after saving returns to the saved state', () => {
        stroke(10);
        save();
        stroke(20);

        undo();

        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('a new branch discards the saved step, and it can no longer be returned to', () => {
        stroke(10);
        save();
        undo();

        stroke(30);
        undo();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
        expect(designerStore.canRedo).toBe(true);
        redo();
        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });

    it('the saved step is still recognized after old steps are evicted', () => {
        for (let step = 0; step < 45; step++) stroke(step);
        save();
        const savedIndex = designerStore.state.historyIndex;

        for (let step = 0; step < 10; step++) stroke(100 + step);
        const evicted = savedIndex + 10 - designerStore.state.historyIndex;
        for (let step = 0; step < 10; step++) undo();

        expect(evicted).toBeGreaterThan(0);
        expect(designerStore.state.historyIndex).toBe(savedIndex - evicted);
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('a write during which the document was edited does not mark it as saved', () => {
        stroke(10);
        const written = designerStore.state.revision;
        stroke(20);

        designerStore.markSaved(written);

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
        undo();
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('after an edit that bypasses history no step matches the written state', () => {
        stroke(10);
        save();
        undo();

        designerStore.markUnsaved();
        redo();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });

    it('a restored draft is not saved even on its first step', () => {
        const document = {
            canvasWidth: WIDTH,
            canvasHeight: HEIGHT,
            layers: designerStore.state.layers,
            layerGroups: [],
            activeLayerId: designerStore.state.activeLayerId,
            layerCounter: 1,
            guides: [],
            assistants: [],
            globalLight: { angle: 120, altitude: 30 },
            selection: null,
            samplingArea: null,
            savedSelections: [],
            paths: [],
            foregroundColor: '#000000',
            backgroundColor: '#FFFFFF',
            sourcePath: null
        };
        designerStore.installDocument(document, {
            imagePath: null,
            projectPath: null,
            saved: false
        });
        ops.reset();
        ops.syncMirror();
        ops.saveHistoryState('open');
        stroke(10);

        undo();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });
});

describe('edits without a history step', () => {
    function addAdjustmentLayer(): string {
        designerStore.addAdjustmentLayer({ kind: 'posterize', levels: 4 }, 'Posterize');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        return designerStore.state.activeLayerId!;
    }

    it('a layer property changed outside a step is rolled back by history navigation', () => {
        const layerId = designerStore.state.activeLayerId!;
        stroke(10);
        save();

        designerStore.setLayerVisibility(layerId, false);
        expect(designerStore.state.hasUnsavedChanges).toBe(true);
        undo();
        redo();

        expect(designerStore.getActiveLayer()?.visible).toBe(true);
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('a deferred selection is not removed by history navigation', () => {
        stroke(10);
        save();
        const before = designerStore.contentKey;

        designerStore.saveSelection('Channel', {
            width: WIDTH,
            height: HEIGHT,
            data: new Uint8Array(WIDTH * HEIGHT)
        });
        undo();
        redo();

        expect(designerStore.state.savedSelections).toHaveLength(1);
        expect(designerStore.state.hasUnsavedChanges).toBe(true);
        expect(designerStore.contentKey, 'a draft written before lacks the channel').not.toBe(
            before
        );
    });

    it('resetting the marked sampling area is a document edit', () => {
        designerStore.ensureSamplingArea();
        save();

        designerStore.clearSamplingArea();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });

    it('a reset without a marked area does not change the document', () => {
        designerStore.clearSamplingArea();

        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('cancelling a preview restores the saved state', () => {
        const layerId = addAdjustmentLayer();
        save();

        const revert = designerStore.beginPreview();
        designerStore.setLayerAdjustment(layerId, { kind: 'posterize', levels: 8 });
        expect(designerStore.state.hasUnsavedChanges).toBe(true);
        designerStore.setLayerAdjustment(layerId, { kind: 'posterize', levels: 4 });
        revert();

        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('light restored by cancelling the style dialog is recognized as unchanged', () => {
        save();
        const before = designerStore.state.globalLight;

        const revert = designerStore.beginPreview();
        designerStore.setGlobalLight({ ...before, angle: 45 });
        designerStore.setGlobalLight(before);

        expect(sameGlobalLight(designerStore.state.globalLight, before)).toBe(true);
        revert();
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('a write in the middle of a preview does not make cancelling it count as saved', () => {
        const layerId = addAdjustmentLayer();
        save();

        const revert = designerStore.beginPreview();
        designerStore.setLayerAdjustment(layerId, { kind: 'posterize', levels: 8 });
        save();
        designerStore.setLayerAdjustment(layerId, { kind: 'posterize', levels: 4 });
        revert();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });

    it('a preview closed by a step remains an edit', () => {
        const layerId = addAdjustmentLayer();
        save();

        designerStore.beginPreview();
        designerStore.setLayerAdjustment(layerId, { kind: 'posterize', levels: 8 });
        ops.saveHistoryState('layerAdjustment', { layerIds: [] });

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
        undo();
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
    });

    it('rolling back a preview after history navigation does not replace the revision', () => {
        stroke(10);
        const layerId = addAdjustmentLayer();
        save();

        const revert = designerStore.beginPreview();
        designerStore.setLayerAdjustment(layerId, { kind: 'posterize', levels: 8 });
        undo();
        revert();

        expect(designerStore.state.hasUnsavedChanges).toBe(true);
    });
});

describe('document busy state', () => {
    it('a second long operation does not start while the first is running', () => {
        const release = designerStore.beginProcessing();

        expect(release).not.toBeNull();
        expect(designerStore.beginProcessing()).toBeNull();
        release?.();
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('a repeated release does not clear the busy state of another operation', () => {
        const first = designerStore.beginProcessing();
        first?.();
        const second = designerStore.beginProcessing();

        first?.();

        expect(second).not.toBeNull();
        expect(designerStore.state.isProcessing).toBe(true);
        second?.();
    });
});
