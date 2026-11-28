import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BrushPoint, CanvasApi, ToolType } from '#lib/types/designer.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { TOOL_DEFS } from '../toolDefs';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { ToolContext } from './BaseTool';
import { getTool } from './index';

// On zoom or pan the canvas clears the chrome and asks the tool to redraw it through `drawChrome`;
// anything drawn elsewhere would stay at its old place.

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: {
        subscribe: (cb: (v: string) => void) => {
            cb('en');
            return () => {};
        }
    }
}));

installFakeCanvas();

const WIDTH = 300;
const HEIGHT = 200;
const TOOL_TYPES = Object.keys(TOOL_DEFS) as ToolType[];

/** Calls that leave a mark on the canvas; clearing is not one. */
const PAINTING = new Set(['stroke', 'fill', 'fillRect', 'strokeRect', 'drawImage', 'fillText']);

/** Tools whose chrome intentionally outlives a gesture (frames awaiting Enter, handles, nodes). */
const PERSISTENT: ReadonlySet<ToolType> = new Set([
    'crop',
    'perspective-crop',
    'transform',
    'pen',
    'polygon-lasso',
    'magnetic-lasso',
    'text',
    'shape-rectangle',
    'shape-ellipse',
    'shape-triangle',
    'shape-polygon',
    'shape-star',
    'shape-line',
    'assistant'
]);

interface Probe {
    ctx: ToolContext;
    /** Drawing on the chrome outside `drawChrome`. */
    stray: string[];
    /** What the last `drawChrome` painted. */
    painted: string[];
}

function probe(type: ToolType): Probe {
    const surface = () =>
        new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as unknown as CanvasRenderingContext2D;
    const stray: string[] = [];
    const painted: string[] = [];
    let repainting = false;

    const chrome = surface();
    const chromeCtx = new Proxy(chrome, {
        get(target, property) {
            const value = Reflect.get(target, property);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
                if (typeof property === 'string' && PAINTING.has(property)) {
                    (repainting ? painted : stray).push(property);
                }
                return value.apply(target, args);
            };
        },
        set: (target, property, value) => Reflect.set(target, property, value)
    });

    const canvasApi = new Proxy({}, { get: () => () => undefined }) as unknown as CanvasApi;
    const mainCtx = surface();
    const ctx: ToolContext = {
        mainCtx,
        overlayCtx: surface(),
        chromeCtx,
        repaintChrome: () => {
            painted.length = 0;
            repainting = true;
            getTool(type)?.drawChrome(ctx);
            repainting = false;
        },
        refreshCursor: () => {},
        selectionCtx: surface(),
        samplingCtx: surface(),
        screenCtx: null,
        canvasWidth: WIDTH,
        canvasHeight: HEIGHT,
        canvasApi,
        activeLayerCtx: surface(),
        sampleCtx: () => mainCtx,
        compositeToMain: () => {},
        clipToSelection: () => false,
        docToScreen: (x, y) => ({ sx: x, sy: y }),
        screenToDoc: (x, y) => ({ x, y }),
        markDirty: () => {},
        setLiveStroke: () => {},
        quickMaskCtx: null,
        commitQuickMask: () => {}
    };
    return { ctx, stray, painted };
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function mouse(altKey = false): MouseEvent {
    return { shiftKey: false, altKey, ctrlKey: false, button: 0 } as MouseEvent;
}

function gesture(type: ToolType, target: Probe): void {
    const tool = getTool(type);
    if (!tool) return;
    tool.onActivate(target.ctx);
    tool.onHover(point(30, 20), target.ctx, mouse());
    tool.onMouseDown(point(40, 30), target.ctx, mouse());
    tool.onMouseMove(point(80, 60), target.ctx, mouse());
    tool.onMouseMove(point(120, 90), target.ctx, mouse());
    tool.onMouseUp(point(120, 90), target.ctx, mouse());
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setToolOptions({ size: 20, hardness: 100, opacity: 100, flow: 100 });
});

describe('tool chrome', () => {
    it.each(TOOL_TYPES)('"%s" draws its chrome only from drawChrome', (type) => {
        designerStore.setTool(type);
        const target = probe(type);

        gesture(type, target);
        getTool(type)?.onDeactivate(target.ctx);

        expect(target.stray).toEqual([]);
    });

    it.each(TOOL_TYPES.filter((type) => !PERSISTENT.has(type)))(
        '"%s" leaves no chrome behind after a gesture',
        (type) => {
            designerStore.setTool(type);
            const target = probe(type);

            gesture(type, target);
            target.ctx.repaintChrome();

            expect(target.painted).toEqual([]);
        }
    );

    it('the crop frame survives a redraw after a drag', () => {
        designerStore.setTool('crop');
        const target = probe('crop');

        gesture('crop', target);
        target.ctx.repaintChrome();

        expect(target.painted).toContain('strokeRect');
        getTool('crop')?.onDeactivate(target.ctx);
    });

    /// Axes stay visible while symmetry is on, not just during a stroke, since the next stroke is
    /// aimed by them.
    it.each<ToolType>(['brush', 'pencil', 'eraser'])(
        '"%s" keeps the symmetry axes on its chrome',
        (type) => {
            designerStore.setTool(type);
            designerStore.setToolOptions({ symmetry: 'both' });
            const target = probe(type);

            gesture(type, target);
            target.ctx.repaintChrome();
            designerStore.setToolOptions({ symmetry: 'off' });

            expect(target.stray).toEqual([]);
            expect(target.painted).toContain('stroke');
            getTool(type)?.onDeactivate(target.ctx);
        }
    );
});

describe('stamp source under the brush ring', () => {
    it('Alt+click sets the source, and the stroke moves it along with the cursor', () => {
        designerStore.setTool('stamp');
        const target = probe('stamp');
        const stamp = getTool('stamp');
        if (!stamp) return;

        // Dabs land on whole points here; the fake canvas cannot handle fractional coordinates.
        designerStore.setToolOptions({ size: 8 });

        stamp.onMouseDown(point(100, 100), target.ctx, mouse(true));
        expect(stamp.cursorSource(point(50, 50))).toMatchObject({ x: 100, y: 100 });

        stamp.onMouseDown(point(150, 120), target.ctx, mouse());
        stamp.onMouseMove(point(170, 120), target.ctx, mouse());

        expect(stamp.cursorSource(point(170, 120))).toMatchObject({ x: 120, y: 100 });
        stamp.onMouseUp(point(170, 120), target.ctx, mouse());
    });

    it('a regular brush has no source', () => {
        expect(getTool('brush')?.cursorSource(point(5, 5))).toBeNull();
    });
});
