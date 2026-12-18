import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { PixelRect, SelectionData } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from './history/historyOps';
import {
    clampTimelapseValue,
    playTimelapse,
    timelapseDelays,
    timelapseDoneMessage,
    timelapseSize,
    timelapseSteps,
    type TimelapseRecorder
} from './timelapse';

// Timelapse walks the live document's history, so after recording, cancel or an encoder failure
// the document, redo branch, selection, layer choice and saved mark must all be restored.

installFakeCanvas();

const WIDTH = 64;
const HEIGHT = 64;
const SPOT: PixelRect = { x: 4, y: 4, width: 4, height: 4 };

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

function stroke(value: number): void {
    ops.markDirty(SPOT);
    const ctx = designerStore.getActiveLayer()!.canvas!.getContext('2d')!;
    const patch = ctx.createImageData(SPOT.width, SPOT.height);
    patch.data.fill(value);
    ctx.putImageData(patch, SPOT.x, SPOT.y);
    ops.saveHistoryState('brush');
}

function spotValue(): number {
    const background = designerStore.state.layers[0];
    return background.canvas!.getContext('2d')!.getImageData(SPOT.x, SPOT.y, 1, 1).data[0];
}

function undo(): void {
    const index = designerStore.state.historyIndex;
    ops.applyTransition(index, index - 1);
    designerStore.goToHistory(index - 1);
}

const frame: SelectionData = {
    type: 'rectangle',
    bounds: { x: 2, y: 2, width: 8, height: 8 },
    feather: 0,
    antiAlias: true
};

/** Recorder that remembers the spot value in each frame. */
function recorder(overrides: Partial<TimelapseRecorder> = {}) {
    const frames: number[] = [];
    const run: TimelapseRecorder = {
        travel: (from, to) => ops.applyTransition(from, to),
        capture: () => new Uint8ClampedArray([spotValue()]),
        send: async (pixels) => {
            frames.push(pixels[0]);
        },
        progress: () => {},
        cancelled: () => false,
        ...overrides
    };
    return { run, frames };
}

beforeAll(installFakeCanvas);
beforeEach(newDocument);

describe('timelapse frames', () => {
    it('skip steps that did not change the flattened document', () => {
        stroke(10);
        ops.commitSelection(frame, 'selectRectangle');
        stroke(20);
        designerStore.setLayerName(designerStore.state.layers[0].id, 'Background');
        ops.saveHistoryState('rename', { layerIds: [] });

        const history = designerStore.state.history;
        const current = designerStore.state.historyIndex;

        expect(timelapseSteps(history, current, { skipIdle: true, maxFrames: 100 })).toEqual([
            0, 1, 3
        ]);
        expect(timelapseSteps(history, current, { skipIdle: false, maxFrames: 100 })).toEqual([
            0, 1, 2, 3, 4
        ]);
    });

    it('end at the current step, not at the last one in the redo branch', () => {
        stroke(10);
        stroke(20);
        undo();

        const { history, historyIndex } = designerStore.state;
        expect(timelapseSteps(history, historyIndex, { skipIdle: true, maxFrames: 100 })).toEqual([
            0, 1
        ]);
    });

    it('are thinned evenly, keeping the original and the result', () => {
        for (let value = 1; value <= 9; value++) stroke(value * 10);

        const { history, historyIndex } = designerStore.state;
        expect(timelapseSteps(history, historyIndex, { skipIdle: true, maxFrames: 4 })).toEqual([
            0, 3, 6, 9
        ]);
    });

    it('are scaled down to the long side but never enlarged', () => {
        expect(timelapseSize(4000, 3000, 1080)).toEqual({ width: 1080, height: 810 });
        expect(timelapseSize(600, 900, 1080)).toEqual({ width: 600, height: 900 });
    });

    it('run at the frame rate and the last one is held longer', () => {
        expect(timelapseDelays(3, { fps: 10, holdSeconds: 2.5 })).toEqual([100, 100, 2500]);
        expect(timelapseDelays(2, { fps: 4, holdSeconds: 0 })).toEqual([250, 250]);
    });

    it('last a whole second per second of frames at any rate', () => {
        for (const fps of [24, 30, 48]) {
            const delays = timelapseDelays(fps * 2, { fps, holdSeconds: 0 });
            expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(2000);
        }
    });

    it('take a number from the dialog field within the parameter limits', () => {
        expect(clampTimelapseValue('fps', '120')).toBe(50);
        expect(clampTimelapseValue('maxFrames', '12.6')).toBe(13);
        expect(clampTimelapseValue('holdSeconds', '1.5')).toBe(1.5);
        expect(clampTimelapseValue('longSide', '')).toBeNull();
    });
});

describe('published timelapse', () => {
    it('names the file only when the recording went to another name', () => {
        expect(
            timelapseDoneMessage({ path: 'C:\\art\\cat_timelapse.gif', renamed: false }, '2 MB')
        ).toEqual({ key: 'designer.timelapse.done', values: { size: '2 MB' } });
        expect(
            timelapseDoneMessage({ path: 'C:\\art\\cat_timelapse (2).gif', renamed: true }, '2 MB')
        ).toEqual({
            key: 'designer.timelapse.doneRenamed',
            values: { name: 'cat_timelapse (2).gif', size: '2 MB' }
        });
    });
});

describe('history playback', () => {
    /** Document with a redo branch, a selection and two selected layers. */
    function prepared() {
        const background = designerStore.state.layers[0].id;
        stroke(10);
        stroke(20);
        ops.commitSelection(frame, 'selectRectangle');
        designerStore.addLayer('Layer 2');
        ops.saveHistoryState('layerAdd', { layerIds: [] });
        designerStore.setActiveLayer(background);
        stroke(30);
        undo();
        designerStore.toggleLayerSelection(background);
        designerStore.markSaved(designerStore.state.revision);
        return {
            index: designerStore.state.historyIndex,
            length: designerStore.state.history.length,
            revision: designerStore.state.revision,
            active: designerStore.state.activeLayerId,
            selected: [...designerStore.state.selectedLayerIds],
            spot: spotValue()
        };
    }

    function expectUntouched(before: ReturnType<typeof prepared>): void {
        expect(designerStore.state.historyIndex).toBe(before.index);
        expect(designerStore.state.history).toHaveLength(before.length);
        expect(designerStore.state.revision).toBe(before.revision);
        expect(designerStore.state.hasUnsavedChanges).toBe(false);
        expect(designerStore.state.activeLayerId).toBe(before.active);
        expect(designerStore.state.selectedLayerIds).toEqual(before.selected);
        expect(designerStore.state.selection?.bounds).toEqual(frame.bounds);
        expect(spotValue()).toBe(before.spot);
    }

    it('captures every step and restores the document as it was', async () => {
        const before = prepared();
        const { history, historyIndex } = designerStore.state;
        const steps = timelapseSteps(history, historyIndex, { skipIdle: false, maxFrames: 100 });
        const { run, frames } = recorder();

        const done = await playTimelapse(
            steps,
            timelapseDelays(steps.length, { fps: 10, holdSeconds: 1 }),
            run
        );

        expect(done).toBe(true);
        expect(frames).toEqual([0, 10, 20, 20, 20]);
        expectUntouched(before);
    });

    it('after cancelling it restores the document from the middle of the history', async () => {
        const before = prepared();
        const steps = [0, 1, 2, 3, 4];
        let sent = 0;
        const { run, frames } = recorder({
            send: async () => {
                sent += 1;
            },
            cancelled: () => sent >= 2
        });

        const done = await playTimelapse(
            steps,
            timelapseDelays(steps.length, { fps: 10, holdSeconds: 1 }),
            run
        );

        expect(done).toBe(false);
        expect(sent).toBe(2);
        expect(frames).toEqual([]);
        expectUntouched(before);
    });

    it('when the encoder fails it restores the document and propagates the failure', async () => {
        const before = prepared();
        const steps = [0, 1, 2, 3, 4];
        const { run } = recorder({
            send: async () => {
                throw new Error('disk full');
            }
        });

        await expect(
            playTimelapse(steps, timelapseDelays(steps.length, { fps: 10, holdSeconds: 1 }), run)
        ).rejects.toThrow('disk full');
        expectUntouched(before);
    });
});
