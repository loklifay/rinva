import { describe, it, expect, beforeEach } from 'vitest';
import type { BrushPoint, CanvasApi, PathNode, VectorPath } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from '../history/historyOps';
import { insertNode, nearestOnPath } from '../paths';
import type { ToolContext } from './BaseTool';
import { PenTool } from './PenTool';

// Undo restores a path only from the step's structure snapshot, so editing nodes in place would
// also rewrite the previous step's snapshot.

installFakeCanvas();

const WIDTH = 200;
const HEIGHT = 200;

let ops: HistoryOps;
let tool: PenTool;
let ctx: ToolContext;

function corner(x: number, y: number): PathNode {
    return { point: { x, y }, in: null, out: null };
}

/** Polyline of three corner nodes: (20, 20) → (100, 20) → (100, 100). */
const PATH: VectorPath = {
    id: 'path',
    name: 'Path 1',
    nodes: [corner(20, 20), corner(100, 20), corner(100, 100)],
    closed: false
};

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

function mouse(altKey = false): MouseEvent {
    return { shiftKey: false, altKey, ctrlKey: false, button: 0 } as MouseEvent;
}

function drag(from: BrushPoint, to: BrushPoint, altKey = false): void {
    tool.onMouseDown(from, ctx, mouse(altKey));
    tool.onMouseMove(to, ctx);
    tool.onMouseUp(to, ctx);
}

function click(at: BrushPoint, altKey = false): void {
    tool.onMouseDown(at, ctx, mouse(altKey));
    tool.onMouseUp(at, ctx);
}

function nodes(): PathNode[] {
    return designerStore.state.paths[0]?.nodes ?? [];
}

function undo(): void {
    const index = designerStore.state.historyIndex;
    ops.applyTransition(index, index - 1);
    designerStore.goToHistory(index - 1);
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setPaths([PATH]);
    ops = createHistoryOps({
        docSize: () => ({ width: WIDTH, height: HEIGHT }),
        resizeDoc: () => {},
        composite: () => {},
        clearOverlay: () => {}
    });
    ops.syncMirror();
    ops.saveHistoryState('open');
    tool = new PenTool();
    ctx = fakeContext();
    tool.onActivate(ctx);
});

describe('node editing with the pen', () => {
    it('dragging a node moves it, and undo puts it back', () => {
        drag(point(100, 20), point(120, 40));

        expect(nodes()[1].point).toEqual({ x: 120, y: 40 });
        expect(designerStore.state.history.at(-1)?.action.key).toBe('pathEdit');

        undo();
        expect(nodes()).toEqual(PATH.nodes);
    });

    it('clicking a segment adds a node without changing the shape', () => {
        click(point(60, 20));

        expect(nodes().map((node) => node.point)).toEqual([
            { x: 20, y: 20 },
            { x: 60, y: 20 },
            { x: 100, y: 20 },
            { x: 100, y: 100 }
        ]);
    });

    it('Alt+click and Delete remove a node', () => {
        click(point(100, 20), true);
        expect(nodes()).toHaveLength(2);

        undo();
        click(point(100, 100));
        tool.onKeyDown({ key: 'Delete', preventDefault: () => {} } as KeyboardEvent, ctx);
        expect(nodes().map((node) => node.point)).toEqual([
            { x: 20, y: 20 },
            { x: 100, y: 20 }
        ]);
    });

    it('without a selected node or a path in progress, Delete and Escape are left to the mode', () => {
        const key = (name: string) =>
            tool.onKeyDown({ key: name, preventDefault: () => {} } as KeyboardEvent, ctx);

        expect(key('Delete')).toBe(false);
        expect(key('Backspace')).toBe(false);
        expect(key('Escape')).toBe(false);
        expect(nodes()).toEqual(PATH.nodes);
    });

    it('Alt+drag from a corner node makes it smooth, a repeat makes it a corner again', () => {
        drag(point(100, 20), point(130, 20), true);
        expect(nodes()[1]).toEqual({
            point: { x: 100, y: 20 },
            in: { x: 70, y: 20 },
            out: { x: 130, y: 20 }
        });

        drag(point(100, 20), point(110, 30), true);
        expect(nodes()[1]).toEqual(corner(100, 20));
    });

    it('a control handle of a smooth node keeps the other one on the same line', () => {
        drag(point(100, 20), point(130, 20), true);

        drag(point(130, 20), point(100, 60));

        const node = nodes()[1];
        expect(node.out).toEqual({ x: 100, y: 60 });
        expect(node.in?.x).toBeCloseTo(100);
        expect(node.in?.y).toBeCloseTo(-10);
    });
});

describe('segment splitting', () => {
    it('a new node lies on the curve itself, and the ends keep their direction', () => {
        const curve: VectorPath = {
            ...PATH,
            nodes: [
                { point: { x: 0, y: 0 }, in: null, out: { x: 0, y: 100 } },
                { point: { x: 100, y: 0 }, in: { x: 100, y: 100 }, out: null }
            ]
        };

        const split = insertNode(curve, 0, 0.5);

        expect(split).toHaveLength(3);
        expect(split[1].point).toEqual({ x: 50, y: 75 });
        expect(split[0].out).toEqual({ x: 0, y: 50 });
        expect(split[2].in).toEqual({ x: 100, y: 50 });
        expect(nearestOnPath({ ...curve, nodes: split }, { x: 50, y: 75 })?.distance).toBe(0);
    });
});
