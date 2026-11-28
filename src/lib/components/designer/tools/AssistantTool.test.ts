import { describe, it, expect, beforeEach } from 'vitest';
import type { Assistant, AssistantKind, BrushPoint, CanvasApi } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from '../history/historyOps';
import { ellipseOf } from '../assistants';
import type { ToolContext } from './BaseTool';
import { AssistantTool } from './AssistantTool';

// Undo restores assistants only from the step's structure snapshot, so an in-place edit would also
// rewrite the previous step's snapshot.

installFakeCanvas();

const WIDTH = 200;
const HEIGHT = 200;

let ops: HistoryOps;
let tool: AssistantTool;
let ctx: ToolContext;

function fakeContext(): ToolContext {
    const surface = () =>
        new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as unknown as CanvasRenderingContext2D;
    const mainCtx = surface();
    return {
        mainCtx,
        overlayCtx: surface(),
        chromeCtx: surface(),
        repaintChrome: () => {},
        refreshCursor: () => {},
        selectionCtx: surface(),
        samplingCtx: surface(),
        screenCtx: null,
        canvasWidth: WIDTH,
        canvasHeight: HEIGHT,
        canvasApi: { saveHistoryState: ops.saveHistoryState } as unknown as CanvasApi,
        activeLayerCtx: null,
        sampleCtx: () => mainCtx,
        compositeToMain: null,
        clipToSelection: () => false,
        docToScreen: (x, y) => ({ sx: x, sy: y }),
        screenToDoc: (x, y) => ({ x, y }),
        markDirty: () => {},
        setLiveStroke: () => {},
        quickMaskCtx: null,
        commitQuickMask: () => {}
    };
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function drag(from: BrushPoint, to: BrushPoint): void {
    tool.onMouseDown(from, ctx);
    tool.onMouseMove(to, ctx);
    tool.onMouseUp(to, ctx);
}

function click(at: BrushPoint): void {
    tool.onMouseDown(at, ctx);
    tool.onMouseUp(at, ctx);
}

function kind(value: AssistantKind): void {
    designerStore.setToolOption('assistantKind', value);
}

function assistants(): Assistant[] {
    return designerStore.state.assistants;
}

function undo(): void {
    const index = designerStore.state.historyIndex;
    ops.applyTransition(index, index - 1);
    designerStore.goToHistory(index - 1);
}

beforeEach(() => {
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
    tool = new AssistantTool();
    ctx = fakeContext();
    tool.onActivate(ctx);
    kind('ruler');
});

describe('Assistant tool', () => {
    it('a drag creates a ruler in one step, undo removes it', () => {
        drag(point(20, 20), point(120, 20));

        expect(assistants().map((item) => [item.kind, item.points])).toEqual([
            [
                'ruler',
                [
                    { x: 20, y: 20 },
                    { x: 120, y: 20 }
                ]
            ]
        ]);
        expect(designerStore.state.history.at(-1)?.action.key).toBe('assistantAdd');

        undo();
        expect(assistants()).toEqual([]);
    });

    it('a click neither creates a ruler nor records a step', () => {
        const steps = designerStore.state.history.length;

        click(point(50, 50));

        expect(assistants()).toEqual([]);
        expect(designerStore.state.history).toHaveLength(steps);
    });

    it('dragging a handle moves it, dragging the line moves the whole assistant', () => {
        drag(point(20, 20), point(120, 20));
        const added = assistants()[0];

        drag(point(120, 20), point(120, 80));
        expect(assistants()[0].points).toEqual([
            { x: 20, y: 20 },
            { x: 120, y: 80 }
        ]);
        expect(designerStore.state.history.at(-1)?.action.key).toBe('assistantEdit');

        drag(point(70, 50), point(80, 60));
        expect(assistants()[0].points).toEqual([
            { x: 30, y: 30 },
            { x: 130, y: 90 }
        ]);

        undo();
        undo();
        expect(assistants()).toEqual([added]);
    });

    it('the major axis end rotates the ellipse without changing the minor semi-axis', () => {
        kind('ellipse');
        drag(point(100, 100), point(160, 100));
        expect(ellipseOf(assistants()[0].points)?.radiusY).toBeCloseTo(30);

        drag(point(160, 100), point(100, 180));

        const ellipse = ellipseOf(assistants()[0].points);
        expect(ellipse?.radiusX).toBeCloseTo(80);
        expect(ellipse?.radiusY).toBeCloseTo(30);
        expect(ellipse?.angle).toBeCloseTo(Math.PI / 2);
    });

    it('clicks place up to three vanishing points on one perspective, then start a new one', () => {
        kind('perspective');

        click(point(10, 10));
        click(point(190, 10));
        click(point(100, 190));
        click(point(100, 100));

        expect(assistants().map((item) => item.points.length)).toEqual([3, 1]);
        expect(designerStore.state.history.map((step) => step.action.key)).toEqual([
            'open',
            'assistantAdd',
            'assistantEdit',
            'assistantEdit',
            'assistantAdd'
        ]);
    });

    it('Delete removes the selected assistant, Escape clears the selection', () => {
        const key = (name: string) =>
            tool.onKeyDown({ key: name, preventDefault: () => {} } as KeyboardEvent, ctx);
        drag(point(20, 20), point(120, 20));

        expect(key('Escape')).toBe(true);
        expect(key('Delete')).toBe(false);

        click(point(20, 20));
        expect(key('Delete')).toBe(true);
        expect(assistants()).toEqual([]);
        expect(designerStore.state.history.at(-1)?.action.key).toBe('assistantDelete');
    });
});
