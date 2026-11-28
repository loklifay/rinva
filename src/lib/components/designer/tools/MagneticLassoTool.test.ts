import { describe, it, expect, beforeEach } from 'vitest';
import type { BrushPoint, CanvasApi, Point, SelectionData } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { maskArea, rasterizeSelection } from '../selection';
import type { ToolContext } from './BaseTool';
import { MagneticLassoTool } from './MagneticLassoTool';

// The magnetic lasso follows document edges while the pointer just moves and places anchors along
// the path, so tests check both the final selection and the anchor count.

installFakeCanvas();

const WIDTH = 200;
const HEIGHT = 150;

let tool: MagneticLassoTool;
let ctx: ToolContext;
let image: OffscreenCanvasRenderingContext2D;
/** What the last `drawChrome` painted: anchor squares. */
let painted: { anchors: number };

function fakeContext(): ToolContext {
    const surface = () =>
        new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as unknown as CanvasRenderingContext2D;
    const chrome = surface();
    const chromeCtx = new Proxy(chrome, {
        get(target, property) {
            const value = Reflect.get(target, property);
            if (typeof value !== 'function') return value;
            return (...args: number[]) => {
                if (property === 'rect') painted.anchors++;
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
            painted = { anchors: 0 };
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
        sampleCtx: () => image,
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

/** White document with a black rectangle. */
function paint(x: number, y: number, width: number, height: number): void {
    image.fillStyle = '#ffffff';
    image.fillRect(0, 0, WIDTH, HEIGHT);
    image.fillStyle = '#000000';
    image.fillRect(x, y, width, height);
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function mouse(keys: { altKey?: boolean; shiftKey?: boolean } = {}): MouseEvent {
    return { shiftKey: false, altKey: false, ctrlKey: false, button: 0, ...keys } as MouseEvent;
}

function key(name: string): KeyboardEvent {
    return {
        key: name,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault: () => {}
    } as KeyboardEvent;
}

function click(at: Point, keys: { altKey?: boolean } = {}): void {
    tool.onMouseDown(point(at.x, at.y), ctx, mouse(keys));
    tool.onMouseUp(point(at.x, at.y), ctx);
}

/** Moves the pointer, button up, along a polyline in 2-pixel steps like a hand on a mouse. */
function hoverAlong(corners: Point[]): void {
    for (let i = 1; i < corners.length; i++) {
        const a = corners[i - 1];
        const b = corners[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 2));
        for (let k = 1; k <= steps; k++) {
            const x = a.x + ((b.x - a.x) * k) / steps;
            const y = a.y + ((b.y - a.y) * k) / steps;
            tool.onHover(point(x, y), ctx);
        }
    }
}

function anchors(): number {
    ctx.repaintChrome();
    return painted.anchors;
}

function selection(): SelectionData | null {
    return designerStore.state.selection;
}

function outline(): Point[] {
    return selection()?.path?.points ?? [];
}

function selectedArea(): number {
    const result = selection();
    return result ? maskArea(rasterizeSelection(result, WIDTH, HEIGHT)) : 0;
}

/** Around the 80×70 square, three pixels outside its edges, and back to the start. */
const AROUND: Point[] = [
    { x: 52, y: 37 },
    { x: 133, y: 37 },
    { x: 133, y: 113 },
    { x: 47, y: 113 },
    { x: 47, y: 37 },
    { x: 52, y: 37 }
];

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setSelection(null);
    designerStore.setZoom(1);
    designerStore.setToolOptions({
        magneticWidth: 10,
        magneticContrast: 10,
        magneticFrequency: 100
    });
    tool = new MagneticLassoTool();
    ctx = fakeContext();
    image = new OffscreenCanvas(WIDTH, HEIGHT).getContext(
        '2d'
    ) as OffscreenCanvasRenderingContext2D;
    paint(50, 40, 80, 70);
    painted = { anchors: 0 };
});

describe('magnetic lasso', () => {
    it('tracing a square and clicking the first point selects the square along its edge', () => {
        click(AROUND[0]);
        hoverAlong(AROUND.slice(0, 5));

        expect(anchors()).toBeGreaterThanOrEqual(5);
        expect(selection()).toBeNull();

        hoverAlong(AROUND.slice(4));
        click(AROUND[5]);

        expect(selection()?.type).toBe('lasso');
        expect(Math.abs(selectedArea() - 80 * 70)).toBeLessThan(120);
        expect(designerStore.state.isSelecting).toBe(false);
    });

    it.each([
        [100, 8],
        [50, 4],
        [0, 1]
    ])('at frequency %i a 180-pixel pass places %i anchor points', (frequency, count) => {
        paint(0, 75, WIDTH, 75);
        designerStore.setToolOptions({ magneticFrequency: frequency });

        click({ x: 10, y: 72 });
        hoverAlong([
            { x: 10, y: 72 },
            { x: 190, y: 72 }
        ]);

        expect(anchors()).toBe(count);
    });

    it('Backspace removes the last anchor point, and past the first one the whole outline', () => {
        click(AROUND[0]);
        hoverAlong(AROUND.slice(0, 3));
        const placed = anchors();

        expect(tool.onKeyDown(key('Backspace'), ctx)).toBe(true);
        expect(anchors()).toBe(placed - 1);

        for (let i = 1; i < placed; i++) tool.onKeyDown(key('Delete'), ctx);

        expect(anchors()).toBe(0);
        expect(designerStore.state.isSelecting).toBe(false);
        expect(tool.onKeyDown(key('Escape'), ctx)).toBe(false);
    });

    it('Enter closes along the edge, and a section removed by Backspace stays out of the outline', () => {
        click(AROUND[0]);
        hoverAlong(AROUND.slice(0, 4));
        click({ x: 20, y: 140 });
        tool.onKeyDown(key('Backspace'), ctx);
        hoverAlong([AROUND[3], AROUND[4]]);

        tool.onKeyDown(key('Enter'), ctx);

        expect(Math.abs(selectedArea() - 80 * 70)).toBeLessThan(120);
    });

    it('with Alt mid-outline clicks make straight sections, and Enter closes them with a straight line', () => {
        click({ x: 20, y: 20 });
        tool.onKeyDown(key('Alt'), ctx);
        click({ x: 20, y: 130 }, { altKey: true });
        click({ x: 170, y: 130 }, { altKey: true });

        tool.onKeyDown(key('Enter'), ctx);

        expect(outline()).toEqual([
            { x: 20, y: 20 },
            { x: 20, y: 130 },
            { x: 170, y: 130 }
        ]);
        expect(tool.holdsAlt()).toBe(false);
    });
});
