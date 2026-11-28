import { describe, it, expect, beforeEach } from 'vitest';
import type { BrushPoint, CanvasApi, Point, SelectionData } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { maskArea, rasterizeSelection } from '../selection';
import type { ToolContext } from './BaseTool';
import { LassoTool } from './LassoTool';

// Alt both switches between freehand and polygon segments and, when pressed before the path
// starts, selects the combine mode, so tests check which Alt drove the path.

installFakeCanvas();

const WIDTH = 200;
const HEIGHT = 200;

let tool: LassoTool;
let ctx: ToolContext;
/** What the last `drawChrome` painted: subpaths and line widths. */
let painted: { moves: Point[]; lines: Point[]; widths: number[] };

function fakeContext(): ToolContext {
    const surface = () =>
        new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as unknown as CanvasRenderingContext2D;
    const chrome = surface();
    const chromeCtx = new Proxy(chrome, {
        get(target, property) {
            const value = Reflect.get(target, property);
            if (typeof value !== 'function') return value;
            return (...args: number[]) => {
                if (property === 'moveTo') painted.moves.push({ x: args[0], y: args[1] });
                if (property === 'lineTo') painted.lines.push({ x: args[0], y: args[1] });
                if (property === 'stroke') painted.widths.push(target.lineWidth);
                return value.apply(target, args);
            };
        },
        set: (target, property, value) => Reflect.set(target, property, value)
    });
    const mainCtx = surface();
    const context: ToolContext = {
        mainCtx,
        overlayCtx: surface(),
        chromeCtx,
        repaintChrome: () => {
            painted = { moves: [], lines: [], widths: [] };
            tool.drawChrome(context);
        },
        refreshCursor: () => {},
        selectionCtx: surface(),
        samplingCtx: surface(),
        screenCtx: null,
        canvasWidth: WIDTH,
        canvasHeight: HEIGHT,
        canvasApi: {
            commitSelection: (next: SelectionData | null) => designerStore.setSelection(next)
        } as unknown as CanvasApi,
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
    return context;
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function mouse(keys: { altKey?: boolean; shiftKey?: boolean } = {}): MouseEvent {
    return { shiftKey: false, altKey: false, ctrlKey: false, button: 0, ...keys } as MouseEvent;
}

function key(name: string, init: { repeat?: boolean } = {}): KeyboardEvent {
    return {
        key: name,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault: () => {},
        ...init
    } as KeyboardEvent;
}

function click(at: BrushPoint, keys: { altKey?: boolean; shiftKey?: boolean } = {}): void {
    tool.onMouseDown(at, ctx, mouse(keys));
    tool.onMouseUp(at, ctx);
}

function selection(): SelectionData | null {
    return designerStore.state.selection;
}

function outline(): Point[] {
    return selection()?.path?.points ?? [];
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setSelection(null);
    designerStore.setZoom(1);
    tool = new LassoTool('lasso');
    ctx = fakeContext();
    painted = { moves: [], lines: [], widths: [] };
});

describe('freehand lasso with Alt', () => {
    it('releasing the button with Alt places a vertex, clicks extend the polyline, releasing Alt closes it', () => {
        tool.onMouseDown(point(10, 10), ctx, mouse());
        tool.onMouseMove(point(40, 10), ctx, mouse());
        tool.onMouseMove(point(70, 10), ctx, mouse());
        tool.onKeyDown(key('Alt'), ctx);
        tool.onMouseUp(point(80, 10), ctx);

        expect(selection()).toBeNull();
        expect(tool.autoScrollsOnHover()).toBe(true);

        click(point(80, 60), { altKey: true });
        expect(selection()).toBeNull();

        tool.onKeyUp(key('Alt'), ctx);

        expect(selection()?.type).toBe('lasso');
        expect(outline()).toEqual([
            { x: 10, y: 10 },
            { x: 80, y: 10 },
            { x: 80, y: 60 }
        ]);
        expect(designerStore.state.isSelecting).toBe(false);
    });

    it('pressing the button again with Alt draws a freehand section of the same outline', () => {
        tool.onMouseDown(point(10, 10), ctx, mouse());
        tool.onKeyDown(key('Alt'), ctx);
        tool.onMouseUp(point(10, 10), ctx);
        click(point(100, 10), { altKey: true });

        tool.onMouseDown(point(100, 100), ctx, mouse({ altKey: true }));
        tool.onMouseMove(point(60, 140), ctx, mouse({ altKey: true }));
        tool.onKeyUp(key('Alt'), ctx);
        expect(selection()).toBeNull();

        tool.onMouseMove(point(20, 100), ctx, mouse());
        tool.onMouseUp(point(20, 100), ctx);

        expect(outline()).toEqual([
            { x: 10, y: 10 },
            { x: 100, y: 10 },
            { x: 100, y: 100 },
            { x: 60, y: 140 },
            { x: 20, y: 100 }
        ]);
    });

    it('without Alt, releasing the button closes the outline, and a click without a drag clears the selection', () => {
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 50, height: 50 },
            feather: 0,
            antiAlias: false
        });

        click(point(30, 30));

        expect(selection()).toBeNull();
        expect(designerStore.state.isSelecting).toBe(false);
    });

    it('Alt held before the start selects subtraction and does not switch to a polyline', () => {
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 100, height: 100 },
            feather: 0,
            antiAlias: false
        });

        tool.onMouseDown(point(0, 0), ctx, mouse({ altKey: true }));
        tool.onKeyDown(key('Alt', { repeat: true }), ctx);
        tool.onMouseMove(point(50, 0), ctx, mouse({ altKey: true }));
        tool.onMouseMove(point(50, 100), ctx, mouse({ altKey: true }));
        tool.onMouseMove(point(0, 100), ctx, mouse({ altKey: true }));
        tool.onMouseUp(point(0, 100), ctx);

        const result = selection();
        expect(result).not.toBeNull();
        if (!result) return;
        expect(maskArea(rasterizeSelection(result, WIDTH, HEIGHT))).toBe(5000);
    });

    it('losing window focus counts Alt as released and closes the polyline', () => {
        tool.onMouseDown(point(10, 10), ctx, mouse());
        tool.onKeyDown(key('Alt'), ctx);
        tool.onMouseUp(point(10, 10), ctx);
        click(point(90, 10), { altKey: true });
        click(point(90, 90), { altKey: true });

        tool.onFocusLost(ctx);

        expect(outline()).toHaveLength(3);
        expect(tool.holdsAlt()).toBe(false);
        expect(tool.autoScrollsOnHover()).toBe(false);
    });
});

describe('polyline', () => {
    beforeEach(() => {
        tool = new LassoTool('polygon-lasso');
    });

    it('vertices stay in document coordinates when the zoom and pan change', () => {
        click(point(10, 10));
        designerStore.setZoom(4);
        designerStore.setPan(-30, -40);
        click(point(50, 10));
        tool.onHover(point(50, 50), ctx, mouse());
        designerStore.setZoom(0.5);
        designerStore.setPan(-100, -100);

        ctx.repaintChrome();

        expect(painted.moves[0]).toEqual({ x: 10, y: 10 });
        expect(painted.lines.slice(0, 2)).toEqual([
            { x: 50, y: 10 },
            { x: 50, y: 50 }
        ]);
        expect(painted.widths.slice(0, 2)).toEqual([4, 2]);
    });

    it('Shift snaps the rubber band and the vertex to multiples of 45° and leaves the add mode unchanged', () => {
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 150, y: 150, width: 20, height: 20 },
            feather: 0,
            antiAlias: false
        });

        click(point(10, 10));
        click(point(100, 14), { shiftKey: true });
        click(point(100, 100));
        tool.onKeyDown(key('Enter'), ctx);

        expect(selection()?.type).toBe('polygon');
        expect(outline()[1].x).toBeCloseTo(10 + Math.hypot(90, 4), 9);
        expect(outline()[1].y).toBeCloseTo(10, 9);
    });

    it('Backspace removes the last vertex, Enter closes the remaining ones', () => {
        click(point(10, 10));
        click(point(90, 10));
        click(point(90, 90));
        click(point(10, 90));

        expect(tool.onKeyDown(key('Backspace'), ctx)).toBe(true);
        tool.onKeyDown(key('Enter'), ctx);

        expect(outline()).toEqual([
            { x: 10, y: 10 },
            { x: 90, y: 10 },
            { x: 90, y: 90 }
        ]);
    });

    it('Escape cancels the whole outline and keeps the previous selection', () => {
        click(point(10, 10));
        click(point(90, 10));
        click(point(90, 90));

        expect(tool.onKeyDown(key('Escape'), ctx)).toBe(true);
        ctx.repaintChrome();

        expect(selection()).toBeNull();
        expect(designerStore.state.isSelecting).toBe(false);
        expect(painted.widths).toEqual([]);
        expect(tool.onKeyDown(key('Escape'), ctx)).toBe(false);
    });

    it('hovering and view changes between clicks do not place vertices', () => {
        click(point(10, 10));
        tool.onHover(point(40, 40), ctx, mouse());
        designerStore.setPan(-20, -20);
        tool.onHover(point(60, 60), ctx, mouse());
        click(point(90, 10));
        click(point(90, 90));
        click(point(10, 10));

        expect(outline()).toEqual([
            { x: 10, y: 10 },
            { x: 90, y: 10 },
            { x: 90, y: 90 }
        ]);
    });

    it('dragging with Alt pressed mid-outline draws a freehand section', () => {
        click(point(10, 10));
        tool.onKeyDown(key('Alt'), ctx);
        tool.onMouseDown(point(90, 10), ctx, mouse({ altKey: true }));
        tool.onMouseMove(point(90, 50), ctx, mouse({ altKey: true }));
        tool.onMouseUp(point(90, 90), ctx);
        tool.onKeyUp(key('Alt'), ctx);

        expect(selection()).toBeNull();
        tool.onKeyDown(key('Enter'), ctx);

        expect(selection()?.type).toBe('lasso');
        expect(outline()).toEqual([
            { x: 10, y: 10 },
            { x: 90, y: 10 },
            { x: 90, y: 90 }
        ]);
    });
});
