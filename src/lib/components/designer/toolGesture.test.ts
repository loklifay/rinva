import { describe, it, expect, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import {
    getDefaultToolOptions,
    type BrushPoint,
    type CanvasApi,
    type ToolType
} from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from './history/historyOps';
import { newShape } from './vectorOptions';
import { newSmartFilter, newSmartObject, activeSmartFilters } from './smartObjects';
import { translation } from './vectorLayers';
import { ToolGesture } from './toolGesture';
import { getTool, type ToolContext } from './tools';

installFakeCanvas();

const SIZE = 64;
const EVENT = { shiftKey: false, altKey: false, ctrlKey: false, button: 0 } as PointerEvent;

let ops: HistoryOps;
let lower = '';
let upper = '';

function surface(): CanvasRenderingContext2D {
    return new OffscreenCanvas(SIZE, SIZE).getContext('2d') as unknown as CanvasRenderingContext2D;
}

const overlay = surface();

function context(): ToolContext {
    const layerCtx = designerStore.getActiveLayer()?.canvas?.getContext('2d') ?? null;
    const main = surface();
    return {
        mainCtx: main,
        overlayCtx: overlay,
        chromeCtx: surface(),
        repaintChrome: () => {},
        refreshCursor: () => {},
        selectionCtx: surface(),
        samplingCtx: surface(),
        screenCtx: null,
        canvasWidth: SIZE,
        canvasHeight: SIZE,
        canvasApi: {
            saveHistoryState: ops.saveHistoryState,
            discardStep: ops.discardStep
        } as unknown as CanvasApi,
        activeLayerCtx: layerCtx,
        sampleCtx: () => layerCtx ?? main,
        compositeToMain: () => {},
        clipToSelection: () => false,
        docToScreen: (x, y) => ({ sx: x, sy: y }),
        screenToDoc: (x, y) => ({ x, y }),
        markDirty: (rect, target) => {
            if (target !== 'quickMask') ops.markDirty(rect, target);
        },
        setLiveStroke: () => {},
        quickMaskCtx: null,
        commitQuickMask: () => {}
    };
}

function at(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function press(type: ToolType, x: number, y: number): ToolGesture {
    const tool = getTool(type);
    if (!tool) throw new Error(`no ${type} tool`);
    designerStore.setTool(type);
    const gesture = new ToolGesture(tool, context, []);
    gesture.begin(at(x, y), EVENT);
    return gesture;
}

function alphaAt(layerId: string, x: number, y: number): number {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    const ctx = layer?.canvas?.getContext('2d');
    if (!ctx) throw new Error(`no canvas for ${layerId}`);
    return ctx.getImageData(x, y, 1, 1).data[3];
}

function fill(layerId: string, x: number, y: number): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    const ctx = layer?.canvas?.getContext('2d');
    if (!ctx) throw new Error(`no canvas for ${layerId}`);
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(x, y, 8, 8);
}

function travel(by: 1 | -1): void {
    const from = designerStore.state.historyIndex;
    ops.applyTransition(from, from + by);
    designerStore.goToHistory(from + by);
}

beforeEach(() => {
    settingsStore.state.designer.smartGuides = false;
    designerStore.activate('', SIZE, SIZE);
    designerStore.initLayers(SIZE, SIZE, undefined, 'Lower');
    designerStore.setToolOptions(getDefaultToolOptions());
    lower = designerStore.state.activeLayerId ?? '';
    designerStore.addLayer('Upper');
    upper = designerStore.state.activeLayerId ?? '';
    fill(lower, 4, 4);
    fill(upper, 40, 40);
    designerStore.setActiveLayer(lower);
    ops = createHistoryOps({
        docSize: () => ({ width: SIZE, height: SIZE }),
        resizeDoc: () => {},
        composite: () => {},
        clearOverlay: () => {}
    });
    ops.syncMirror();
    ops.saveHistoryState('open');
});

describe('layer switch during a gesture', () => {
    it('a move lands in its own layer, and undo and redo restore both layers', () => {
        const gesture = press('move', 6, 6);
        gesture.move(at(16, 6), EVENT);
        expect(gesture.lostLayer).toBe(false);

        designerStore.selectNeighbourLayer('up', false);
        expect(gesture.lostLayer).toBe(true);
        gesture.end(at(16, 6), EVENT);
        ops.syncMirror();

        expect(designerStore.state.activeLayerId).toBe(upper);
        expect([alphaAt(lower, 5, 5), alphaAt(lower, 15, 5)]).toEqual([0, 255]);
        expect(designerStore.state.history.at(-1)?.action.key).toBe('move');

        travel(-1);
        expect([alphaAt(lower, 5, 5), alphaAt(lower, 15, 5)]).toEqual([255, 0]);
        expect(alphaAt(upper, 41, 41)).toBe(255);

        travel(1);
        expect([alphaAt(lower, 5, 5), alphaAt(lower, 15, 5)]).toEqual([0, 255]);
        expect(alphaAt(upper, 41, 41)).toBe(255);
    });

    it('a stroke does not reach the locked neighbour and is undone on its own layer', () => {
        designerStore.setLayerLocked(upper, true);
        const gesture = press('brush', 30, 10);
        // The fake canvas draws no arcs, so the stroke is put on the overlay directly.
        overlay.fillStyle = '#0000ff';
        overlay.fillRect(26, 6, 8, 8);

        designerStore.selectNeighbourLayer('up', false);
        gesture.end(at(30, 10), EVENT);
        ops.syncMirror();

        expect([alphaAt(lower, 30, 10), alphaAt(upper, 30, 10)]).toEqual([255, 0]);
        travel(-1);
        expect([alphaAt(lower, 30, 10), alphaAt(upper, 30, 10)]).toEqual([0, 0]);
    });

    it('smart filters are back on after a smart object was moved', () => {
        designerStore.addVectorLayer('smart', {
            kind: 'smart',
            smart: {
                ...newSmartObject(new OffscreenCanvas(8, 8), translation(20, 20)),
                filters: [newSmartFilter({ kind: 'invert' })]
            }
        });
        const smart = designerStore.state.activeLayerId ?? '';
        const filters = () => {
            const layer = designerStore.state.layers.find((item) => item.id === smart);
            return layer ? activeSmartFilters(layer).length : -1;
        };
        const gesture = press('move', 22, 22);
        expect(filters()).toBe(0);

        designerStore.selectNeighbourLayer('up', false);
        gesture.end(at(30, 22), EVENT);

        expect(filters()).toBe(1);
    });

    it('a layer deleted during the gesture leaves the others and history unchanged', () => {
        const gesture = press('move', 6, 6);
        gesture.move(at(16, 6), EVENT);
        const steps = designerStore.state.history.length;

        designerStore.removeLayer(lower);
        gesture.end(at(16, 6), EVENT);

        expect(designerStore.state.activeLayerId).toBe(upper);
        expect(alphaAt(upper, 41, 41)).toBe(255);
        expect(designerStore.state.history).toHaveLength(steps);
    });
});

describe('pixels lifted into a tool', () => {
    it('the move tool holds them until the release', () => {
        const gesture = press('move', 6, 6);
        gesture.move(at(16, 6), EVENT);
        expect(gesture.tool.holdsLayerPixels()).toBe(true);
        expect(alphaAt(lower, 5, 5)).toBe(0);

        gesture.end(at(16, 6), EVENT);

        expect(gesture.tool.holdsLayerPixels()).toBe(false);
        expect(alphaAt(lower, 15, 5)).toBe(255);
    });

    it('the transform frame gives them back when settled', async () => {
        const transform = getTool('transform');
        designerStore.setTool('transform');
        transform?.onActivate(context());
        expect(transform?.holdsLayerPixels()).toBe(true);
        expect(alphaAt(lower, 5, 5)).toBe(0);

        await transform?.settle(context());

        expect(transform?.holdsLayerPixels()).toBe(false);
        expect(alphaAt(lower, 5, 5)).toBe(255);
    });
});

describe('press target of a brush', () => {
    function addShape(): string {
        designerStore.addVectorLayer('shape', {
            kind: 'shape',
            shape: newShape('rectangle', getDefaultToolOptions(), '#00ff00', {
                x: 8,
                y: 8,
                width: 16,
                height: 16
            })
        });
        return designerStore.state.activeLayerId ?? '';
    }

    it('the pixels of a vector layer need a raster, its mask and the quick mask do not', () => {
        const shape = addShape();
        const brush = getTool('brush');
        expect(brush?.editsLayerPixels()).toBe(true);

        designerStore.setQuickMask(true);
        expect(brush?.editsLayerPixels()).toBe(false);

        designerStore.setQuickMask(false);
        designerStore.addLayerMask(shape);
        expect(brush?.editsLayerPixels()).toBe(false);
        expect(getTool('stamp')?.editsLayerPixels()).toBe(true);
    });
});
