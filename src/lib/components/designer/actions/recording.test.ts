import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { createDesignerClipboard } from '../clipboard.svelte';
import { createDocumentOps, type DocumentOps } from '../documentOps';
import { defaultAdjustment } from '../adjustments';
import * as layerOps from '../layerOps.svelte';
import { findAction, readActionSets, storedActionSets, type ActionRef } from './actionSets';
import { playSteps, type PlaybackHost } from './playback';
import { recordOnceDone, recorder } from './recorder.svelte';
import { newUserPatternId, registerUserPattern } from '../patterns';
import { isReadable, readStep, recordStep } from './steps';
import {
    claimDesignerForBatch,
    releaseDesignerFromBatch
} from '#lib/services/action-batch.svelte.js';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));

installFakeCanvas();

const WIDTH = 40;
const HEIGHT = 20;
const REF: ActionRef = { setId: 'set', actionId: 'action' };

let ops: DocumentOps;
let width = WIDTH;
let height = HEIGHT;
const history = vi.fn();

/** Document with recognisable pixels: the red channel grows left to right. */
function newDocument(): void {
    width = WIDTH;
    height = HEIGHT;
    designerStore.activate('', WIDTH, HEIGHT);
    const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    for (let i = 0; i < WIDTH * HEIGHT; i++) {
        data.set([(i % WIDTH) * 6, 40, 200, 255], i * 4);
    }
    const picture = new OffscreenCanvas(WIDTH, HEIGHT);
    picture
        .getContext('2d')!
        .putImageData({ data, width: WIDTH, height: HEIGHT } as ImageData, 0, 0);
    designerStore.initLayers(WIDTH, HEIGHT, picture, 'Background');
    ops = createDocumentOps({
        docSize: () => ({ width, height }),
        mainCanvas: () => null,
        mainCtx: () => null,
        resizeDoc: (w, h) => {
            width = w;
            height = h;
            designerStore.setCanvasSize(w, h);
        },
        composite: () => {},
        markDirty: () => {},
        saveHistory: history,
        commitSelection: (selection) => designerStore.setSelection(selection),
        discardStep: () => {},
        beginPreview: () => {},
        endPreview: () => {},
        newLayerName: () => 'Layer',
        showSelectionPreview: () => {},
        clipboard: createDesignerClipboard()
    });
}

function host(): PlaybackHost {
    return {
        ops,
        history,
        save: async () => true,
        exportImage: async () => true
    };
}

/** Document state without random ids: what the user sees and what is written to a file. */
function documentShape() {
    const state = designerStore.state;
    return {
        size: [state.canvasWidth, state.canvasHeight],
        selection: state.selection && {
            bounds: state.selection.bounds,
            inverted: state.selection.inverted ?? false
        },
        layers: state.layers.map((layer) => ({
            name: layer.name,
            kind: layer.kind,
            adjustment: layer.adjustment,
            style: layer.style,
            pixels: layer.canvas
                ? Array.from(
                      layer.canvas
                          .getContext('2d')
                          ?.getImageData(0, 0, layer.canvas.width, layer.canvas.height).data ?? []
                  )
                : null
        }))
    };
}

function recordedSteps() {
    return findAction(readActionSets(settingsStore.state.designer.actionSets), REF)?.steps ?? [];
}

beforeAll(() => {
    addMessages('en', en);
    init({ fallbackLocale: 'en', initialLocale: 'en' });
});

beforeEach(() => {
    settingsStore.updateDesigner({
        actionSets: storedActionSets([
            {
                id: REF.setId,
                name: 'Set',
                actions: [{ id: REF.actionId, name: 'Action', steps: [] }]
            }
        ])
    });
    recorder.stop();
    history.mockClear();
    newDocument();
});

describe('recording and playback', () => {
    it('playing back a recording produces the same document as manual commands', async () => {
        recorder.start(REF);
        ops.resampleDocument({ width: 30, height: 16, smooth: false });
        ops.transformDocument({ flipX: true });
        ops.beginAdjustment();
        ops.commitAdjustment({ kind: 'invert' });
        layerOps.addAdjustmentLayer(defaultAdjustment('posterize'), history);
        layerOps.addLayer(history);
        ops.selectAll();
        ops.invertSelection();
        ops.deselect();
        ops.cropDocument({ x: 2, y: 3, width: 20, height: 10 });
        layerOps.flattenImage(history);
        recorder.stop();
        const manual = documentShape();
        const steps = recordedSteps();

        newDocument();
        const outcome = await playSteps(steps, host());

        expect(steps.map((step) => step.command?.kind)).toEqual([
            'imageSize',
            'flip',
            'correctPixels',
            'addCorrectionLayer',
            'newLayer',
            'selectAll',
            'invertSelection',
            'deselect',
            'crop',
            'flatten'
        ]);
        expect(outcome).toEqual({ status: 'done' });
        expect(manual.size).toEqual([20, 10]);
        expect(manual.layers.map((layer) => layer.kind)).toEqual(['raster']);
        expect(new Set(manual.layers[0].pixels).size).toBeGreaterThan(2);
        expect(documentShape()).toEqual(manual);
    });

    it('a 90° rotation from the rotation dialog is recorded as one step', () => {
        recorder.start(REF);

        ops.rotateDocument({ angle: 90, smooth: true });

        expect(recordedSteps().map((step) => step.command)).toEqual([
            { kind: 'rotate', angle: 90, smooth: true }
        ]);
    });

    it('a new adjustment layer is recorded as one step with the parameters accepted in the dialog', () => {
        recorder.start(REF);
        const posterize = { kind: 'posterize' as const, levels: 6 };

        layerOps.beginAdjustmentLayer(defaultAdjustment('posterize'))?.cancel();
        layerOps.beginAdjustmentLayer(defaultAdjustment('posterize'))?.commit(posterize, history);

        expect(recordedSteps().map((step) => step.command)).toEqual([
            { kind: 'addCorrectionLayer', correction: posterize }
        ]);
    });

    it('live editing of a new layer is recorded as one creation step with the latest settings', () => {
        recorder.start(REF);

        const layerId = layerOps.addAdjustmentLayer(defaultAdjustment('posterize'), history);
        for (const levels of [5, 6, 7]) {
            layerOps.editLayerCorrection(layerId ?? '', { kind: 'posterize', levels }, history);
        }

        expect(recordedSteps().map((step) => step.command)).toEqual([
            { kind: 'addCorrectionLayer', correction: { kind: 'posterize', levels: 7 } }
        ]);
    });

    it('layer edits are merged while no other command comes between them', () => {
        const layerId = layerOps.addAdjustmentLayer(defaultAdjustment('posterize'), history);
        recorder.start(REF);

        layerOps.editLayerCorrection(layerId ?? '', { kind: 'posterize', levels: 5 }, history);
        layerOps.editLayerCorrection(layerId ?? '', { kind: 'posterize', levels: 6 }, history);
        ops.selectAll();
        layerOps.editLayerCorrection(layerId ?? '', { kind: 'posterize', levels: 8 }, history);

        expect(recordedSteps().map((step) => step.command)).toEqual([
            { kind: 'setLayerCorrection', correction: { kind: 'posterize', levels: 6 } },
            { kind: 'selectAll' },
            { kind: 'setLayerCorrection', correction: { kind: 'posterize', levels: 8 } }
        ]);
        expect(history).toHaveBeenLastCalledWith('layerAdjustment', {
            layerIds: [],
            merge: `layerCorrection:${layerId}`
        });
    });

    it('a reset in Properties is recorded as its own step, and an edit after it is not merged with it', () => {
        const layerId = layerOps.addAdjustmentLayer(defaultAdjustment('posterize'), history);
        recorder.start(REF);

        layerOps.editLayerCorrection(layerId ?? '', { kind: 'posterize', levels: 9 }, history);
        layerOps.resetLayerCorrection(layerId ?? '', history);
        layerOps.editLayerCorrection(layerId ?? '', { kind: 'posterize', levels: 7 }, history);

        expect(recordedSteps().map((step) => step.command)).toEqual([
            { kind: 'setLayerCorrection', correction: { kind: 'posterize', levels: 9 } },
            { kind: 'setLayerCorrection', correction: defaultAdjustment('posterize') },
            { kind: 'setLayerCorrection', correction: { kind: 'posterize', levels: 7 } }
        ]);
        expect(history).toHaveBeenCalledWith('layerCorrectionReset', { layerIds: [] });
    });

    it('an adjustment layer takes its mask from the selection during playback, like a manual command', async () => {
        recorder.start(REF);
        layerOps.addAdjustmentLayer(defaultAdjustment('posterize'), history);
        recorder.stop();
        newDocument();
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 10, height: HEIGHT },
            feather: 0,
            antiAlias: true
        });

        await playSteps(recordedSteps(), host());

        const mask = designerStore.getActiveLayer()?.mask?.getContext('2d');
        expect(mask?.getImageData(5, 5, 1, 1).data[3]).toBe(255);
        expect(mask?.getImageData(30, 5, 1, 1).data[3]).toBe(0);
        expect(designerStore.state.selection).toBeNull();
    });

    it('playback in the middle of a recording does not record its own steps', async () => {
        recorder.start(REF);
        ops.selectAll();

        await playSteps(recordedSteps(), host());

        expect(recordedSteps()).toHaveLength(1);
    });

    it('a disabled step is skipped, and an inapplicable one stops the action', async () => {
        const correction = recordStep({ kind: 'correctPixels', correction: { kind: 'invert' } });

        const outcome = await playSteps(
            [
                { ...recordStep({ kind: 'selectAll' }), enabled: false },
                recordStep({ kind: 'addCorrectionLayer', correction: { kind: 'invert' } }),
                correction,
                recordStep({ kind: 'newLayer' })
            ],
            host()
        );

        expect(designerStore.state.selection).toBeNull();
        expect(outcome).toMatchObject({ status: 'failed', step: { id: correction.id } });
        expect(designerStore.state.layers.map((layer) => layer.kind)).toEqual([
            'raster',
            'adjustment'
        ]);
    });

    it('a crop past the edge of the document stops the action and is not recorded', async () => {
        const crop = recordStep({ kind: 'crop', x: 100, y: 0, width: 20, height: 10, angle: 0 });

        const outcome = await playSteps([crop, recordStep({ kind: 'newLayer' })], host());

        expect(outcome).toMatchObject({ status: 'failed', step: { id: crop.id } });
        expect(designerStore.state.layers).toHaveLength(1);

        recorder.start(REF);
        ops.cropDocument({ x: 100, y: 0, width: 20, height: 10 });
        expect(recordedSteps()).toEqual([]);
    });

    it('a step with a pattern the library has not given yet keeps its id and does not run', async () => {
        const id = newUserPatternId();
        const step = readStep(
            JSON.parse(
                JSON.stringify(
                    recordStep({
                        kind: 'addCorrectionLayer',
                        correction: { kind: 'patternFill', pattern: id, scale: 100 }
                    })
                )
            )
        );

        expect(step.command).toMatchObject({ correction: { pattern: id } });
        expect(await playSteps([step], host())).toMatchObject({ status: 'failed' });
        if (!isReadable(step)) throw new Error('the step was not read');
        const interactive = vi.fn(async () => true);
        expect(
            await playSteps([{ ...step, dialog: true }], { ...host(), interactive })
        ).toMatchObject({ status: 'failed' });
        expect(interactive).not.toHaveBeenCalled();

        const data = new Uint8ClampedArray(4);
        registerUserPattern({ id, name: 'Tile', tile: { width: 1, height: 1, data } });
        expect(await playSteps([step], host())).toEqual({ status: 'done' });
    });

    it('a save is recorded once it is done, and only into the recording it began in', () => {
        recorder.start(REF);
        const done = recordOnceDone();
        expect(recordedSteps()).toEqual([]);
        done({ kind: 'save' });
        expect(recordedSteps().map((step) => step.command)).toEqual([{ kind: 'save' }]);

        const late = recordOnceDone();
        recorder.start(REF);
        late({ kind: 'save' });
        expect(recordedSteps()).toHaveLength(1);
    });

    it('a batch does not take over the store of the open designer and closes its own document', () => {
        expect(claimDesignerForBatch()).toBe(false);

        designerStore.deactivate();
        expect(claimDesignerForBatch()).toBe(true);
        expect(claimDesignerForBatch()).toBe(false);
        designerStore.openDocument(8, 8, 'C:\\a.jpg');
        releaseDesignerFromBatch();

        expect(designerStore.state.active).toBe(false);
        expect(designerStore.state.imagePath).toBeNull();
        expect(claimDesignerForBatch()).toBe(true);
        releaseDesignerFromBatch();
    });

    it('a step from a newer version stops the action before it runs', async () => {
        const outcome = await playSteps(
            [{ id: 'new', command: null, raw: { version: 9 } }, ...recordedSteps()],
            host()
        );

        expect(outcome).toMatchObject({ status: 'unreadable' });
    });
});
