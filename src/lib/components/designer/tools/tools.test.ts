import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import {
    getDefaultToolOptions,
    type BrushPoint,
    type CanvasApi,
    type PixelRect,
    type Point,
    type SelectionData,
    type ToolType
} from '#lib/types/designer.js';
import { newShape } from '../vectorOptions';
import { identityCurve } from '../adjustments/types';
import type { SensorSample } from '../brushDynamics';
import type { StrokeSpec } from '../strokeComposite';
import { installFakeCanvas, withContextLimit } from '../history/fakeCanvas';
import { createHistoryOps } from '../history/historyOps';
import { fitRotatedFrame, frameInsideDocument, rotateAround } from '../cropGeometry';
import { TOOL_DEFS } from '../toolDefs';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { confirmStore } from '#lib/stores/confirm.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { BaseTool, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { eachStrokePoint, strokeSteps } from './BaseTool';
import { getTool, TransformTool } from './index';
import { boxBlur } from './RetouchTool';
import { keepAlphaOf } from './PixelBrushTool';
import { docToScreen, screenAngle } from '../viewTransform';
import { applyAffine } from '../vectorLayers';
import { newCloneLayer } from '../cloneLayers';
import { createMask, selectionFromMask } from '../selection';

// Stroke bounds feed the history step diff, and a rectangle that misses painted pixels leaves undo
// with foreign pixels. Both bounds accumulation and the fallback to the whole frame are tested.

installFakeCanvas();

const WIDTH = 300;
const HEIGHT = 200;

/** Stub tool exposing the protected parts of [`BaseTool`] that all brushes use. */
class ProbeTool extends BaseTool {
    readonly type: ToolType = 'brush';

    begin(ctx: ToolContext): boolean {
        return this.beginStroke({ x: 0, y: 0, pressure: 1 }, ctx);
    }

    mark(x: number, y: number, width: number, height: number): void {
        this.damage(x, y, width, height);
    }

    forget(): void {
        this.damageUnknown();
    }

    rect(ctx: ToolContext): PixelRect {
        return this.strokeRect(ctx);
    }

    modeFor(event: MouseEvent | null): string {
        return this.resolveSelectionMode(event);
    }

    maskColor(): number {
        return this.maskLevel();
    }

    radius(pressure: number): number {
        return this.brushRadius({ pressure });
    }

    alpha(pressure: number): number {
        return this.dabFlow({ pressure });
    }

    shape(sample: SensorSample) {
        return this.brushShape(sample);
    }

    scattered(dab: Dab) {
        return this.scatteredPoint(dab);
    }

    start(ctx: ToolContext): void {
        this.beginStroke({ x: 0, y: 0, pressure: 1 }, ctx);
    }

    ceiling(ctx: ToolContext, sample: SensorSample, x: number, width: number): void {
        this.stampCeiling(ctx, sample, (map, tint) => {
            map.fillStyle = tint;
            map.fillRect(x, 0, width, 1);
        });
    }
}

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
        canvasApi: undefined,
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

function modifiers(shiftKey: boolean, altKey: boolean): MouseEvent {
    return { shiftKey, altKey } as MouseEvent;
}

let tool: ProbeTool;
let ctx: ToolContext;

// Gestures here test the tool itself, and snapping to the canvas would shift them by a few
// pixels; snapping has its own smart guide tests.
beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    settingsStore.state.designer.smartGuides = false;
    tool = new ProbeTool();
    ctx = fakeContext();
});

describe('stroke bounds', () => {
    it('without a single mark the whole frame is used', () => {
        tool.begin(ctx);

        expect(tool.rect(ctx)).toEqual({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
    });

    it('marks are combined into one rectangle with a margin for smoothing', () => {
        tool.begin(ctx);
        tool.mark(10, 10, 5, 5);
        tool.mark(40, 20, 10, 10);

        // One pixel of margin per side: the antialiased edge extends past the brush geometry.
        expect(tool.rect(ctx)).toEqual({ x: 9, y: 9, width: 42, height: 22 });
    });

    it('fractional marks are rounded outward', () => {
        tool.begin(ctx);
        tool.mark(10.4, 10.4, 5.2, 5.2);

        const rect = tool.rect(ctx);
        expect(rect.x).toBeLessThanOrEqual(10.4);
        expect(rect.y).toBeLessThanOrEqual(10.4);
        expect(rect.x + rect.width).toBeGreaterThanOrEqual(15.6);
        expect(rect.y + rect.height).toBeGreaterThanOrEqual(15.6);
    });

    it('opting out of tracking returns the whole frame and survives new marks', () => {
        tool.begin(ctx);
        tool.mark(10, 10, 5, 5);
        tool.forget();
        tool.mark(20, 20, 5, 5);

        expect(tool.rect(ctx)).toEqual({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
    });

    it('a new stroke starts with clean bounds', () => {
        tool.begin(ctx);
        tool.mark(10, 10, 5, 5);
        tool.begin(ctx);
        tool.mark(100, 100, 4, 4);

        expect(tool.rect(ctx)).toEqual({ x: 99, y: 99, width: 6, height: 6 });
    });

    it('a locked layer does not allow starting a stroke', () => {
        designerStore.setLayerLocked(designerStore.state.activeLayerId!, true);

        expect(tool.begin(ctx)).toBe(false);
        expect(designerStore.state.isDrawing).toBe(false);
    });
});

describe('number of stamps between points', () => {
    it('at least one and enough to cover the whole segment', () => {
        expect(strokeSteps(0, 4)).toBe(1);
        expect(strokeSteps(40, 4)).toBe(10);
    });

    // The cap limits cost, not length: a thin brush must reach the end of a flick as a solid line.
    it('leaves no gaps on a fast flick', () => {
        for (const spacing of [1, 2, 5, 12, 25, 60]) {
            const distance = 3000;
            const steps = strokeSteps(distance, spacing);
            const gap = distance / steps;
            // Spacing is at most half a radius, so a dab diameter spans at least four spacings.
            expect(gap).toBeLessThanOrEqual(spacing * 4);
        }
    });

    it('stamp centers divide the segment evenly and end exactly at its end', () => {
        const centers: Point[] = [];

        eachStrokePoint({ x: 10, y: -4 }, { x: 16, y: 4 }, 16, (point) => centers.push(point));

        expect(centers).toEqual([
            { x: 11.2, y: -2.4 },
            { x: 12.4, y: -0.7999999999999998 },
            { x: 13.6, y: 0.7999999999999998 },
            { x: 14.8, y: 2.4000000000000004 },
            { x: 16, y: 4 }
        ]);
    });
});

describe('selection combine mode', () => {
    it('modifiers override the mode from the panel', () => {
        designerStore.setToolOptions({ selectionMode: 'new' });

        expect(tool.modeFor(modifiers(true, false))).toBe('add');
        expect(tool.modeFor(modifiers(false, true))).toBe('subtract');
        expect(tool.modeFor(modifiers(true, true))).toBe('intersect');
        expect(tool.modeFor(modifiers(false, false))).toBe('new');
        expect(tool.modeFor(null)).toBe('new');
    });
});

describe('paint color on a mask', () => {
    it('the mask gets the luminance of the primary color, not its rounding', () => {
        designerStore.setForegroundColor('#ffffff');
        expect(tool.maskColor()).toBe(1);

        designerStore.setForegroundColor('#000000');
        expect(tool.maskColor()).toBe(0);

        designerStore.setForegroundColor('#808080');
        expect(tool.maskColor()).toBeCloseTo(128 / 255, 5);
    });
});

/**
 * Overlay recording every call and assignment with full-precision numbers. The stub canvas does
 * not rasterize arcs and gradients, but identical logs imply identical pixels on a real canvas.
 */
function recordingOverlay(log: string[]): CanvasRenderingContext2D {
    const target = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as unknown as object;
    const shown = (value: unknown) =>
        typeof value === 'number' || typeof value === 'string' ? String(value) : typeof value;
    return new Proxy(target, {
        get(object, key) {
            const value: unknown = Reflect.get(object, key, object);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
                log.push(`${String(key)}(${args.map(shown).join(',')})`);
                const result: unknown = value.apply(object, args);
                if (key !== 'createRadialGradient') return result;
                return {
                    addColorStop: (offset: number, color: string) =>
                        log.push(`stop(${offset},${color})`)
                };
            };
        },
        set(object, key, value) {
            log.push(`${String(key)}=${shown(value)}`);
            return Reflect.set(object, key, value, object);
        }
    }) as unknown as CanvasRenderingContext2D;
}

/** FNV-1a, so a stroke log of thousands of lines compares as one string. */
function digest(lines: string[]): string {
    let hash = 0x811c9dc5;
    for (const char of lines.join('\n')) {
        hash ^= char.codePointAt(0) ?? 0;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `${lines.length}:${hash.toString(16)}`;
}

describe('default stroke', () => {
    /** Reference from a brush without dynamics; default parameters must lay the same dabs. */
    it.each([
        ['hard', 100, '582:76ddbb48'],
        ['soft', 35, '1066:efb11602']
    ])('%s brush lays down bit-identical dabs to before', (_name, hardness, expected) => {
        designerStore.setToolOptions({ ...getDefaultToolOptions(), size: 30, hardness });
        designerStore.setForegroundColor('#336699');
        const log: string[] = [];
        const strokeCtx: ToolContext = {
            ...fakeContext(),
            overlayCtx: recordingOverlay(log),
            markDirty: (rect) => log.push(`mark(${rect.x},${rect.y},${rect.width},${rect.height})`)
        };
        const brush = getTool('brush');
        const event = { shiftKey: false, altKey: false, button: 0 } as MouseEvent;
        const pen = (x: number, y: number, pressure: number, time: number): BrushPoint => ({
            x,
            y,
            pressure,
            tilt: 0.6,
            time
        });

        brush?.onMouseDown(pen(20.25, 30.5, 0.3, 1000), strokeCtx, event);
        brush?.onMouseMove(pen(48.75, 41.125, 0.55, 1004), strokeCtx, event);
        brush?.onMouseMove(pen(91.5, 77.25, 0.8, 1008), strokeCtx, event);
        brush?.onMouseMove(pen(140.125, 60.75, 1, 1012), strokeCtx, event);
        brush?.onMouseMove(pen(181, 120.5, 0.42, 1016), strokeCtx, event);
        brush?.onMouseUp(pen(181, 120.5, 0.42, 1016), strokeCtx, event);

        expect(digest(log)).toBe(expected);
    });
});

describe('pen pressure', () => {
    it('by default changes the size and leaves opacity alone', () => {
        designerStore.setToolOptions({
            size: 40,
            brushDynamics: getDefaultToolOptions().brushDynamics
        });

        expect(tool.radius(0.5)).toBe(10);
        expect(tool.alpha(0.5)).toBe(1);
    });

    it('the links change what pressure affects', () => {
        designerStore.setToolOptions({
            size: 40,
            brushDynamics: [
                { sensor: 'pressure', target: 'flow', enabled: true, curve: identityCurve() }
            ]
        });

        expect(tool.radius(0.5)).toBe(20);
        expect(tool.alpha(0.5)).toBe(0.5);
    });

    it('the response curve bends the dependence on pressure', () => {
        designerStore.setToolOptions({
            size: 40,
            brushDynamics: [
                {
                    sensor: 'pressure',
                    target: 'size',
                    enabled: true,
                    curve: [
                        { input: 0, output: 255 },
                        { input: 255, output: 0 }
                    ]
                }
            ]
        });

        expect(tool.radius(0.25)).toBe(15);
        expect(tool.radius(1)).toBeCloseTo(1, 10);
    });

    it('pen tilt and speed in screen pixels change the size', () => {
        designerStore.setToolOptions({
            size: 40,
            brushDynamics: [
                { sensor: 'tilt', target: 'size', enabled: true, curve: identityCurve() },
                { sensor: 'speed', target: 'size', enabled: true, curve: identityCurve() }
            ]
        });
        designerStore.setZoom(2);

        expect(tool.shape({ pressure: 1, tilt: 0.5, speed: 1 }).radius).toBe(5);
        expect(tool.shape({ pressure: 1, tilt: 0.5, speed: 3 }).radius).toBe(10);
        designerStore.setZoom(1);
    });

    /// The angle is added as a fraction of a turn: direction with a straight curve aligns the major
    /// axis along the stroke, whereas a 0° angle multiplier would rotate nothing.
    it('the stroke direction rotates the dab', () => {
        designerStore.setToolOptions({
            brushAngle: 10,
            brushDynamics: [
                { sensor: 'direction', target: 'angle', enabled: true, curve: identityCurve() }
            ]
        });

        expect(tool.shape({ pressure: 1, direction: 0.25 }).angle).toBe(100);
    });

    /// Dab size is queried both when marking the touched area and when stamping, so randomness
    /// must answer the same for one dab.
    it('randomness is drawn once per dab and independently for each parameter', () => {
        designerStore.setToolOptions({
            size: 40,
            brushRoundness: 100,
            brushDynamics: [
                { sensor: 'random', target: 'size', enabled: true, curve: identityCurve() },
                { sensor: 'random', target: 'roundness', enabled: true, curve: identityCurve() }
            ]
        });
        tool.start(ctx);

        const first = tool.shape({ pressure: 1, index: 3 });
        expect(tool.shape({ pressure: 1, index: 3 })).toEqual(first);
        expect(tool.shape({ pressure: 1, index: 4 }).radius).not.toBe(first.radius);
        expect(first.radius / 20).not.toBeCloseTo(first.roundness / 100, 6);
    });

    /// The ceiling, like the stroke's, does not accumulate from overlaps: a weak dab over a strong
    /// one does not lower it, and without a link there is no map at all.
    it('the ceiling map keeps the highest ceiling under a pixel', () => {
        const live: { spec: StrokeSpec | null } = { spec: null };
        const strokeCtx: ToolContext = {
            ...ctx,
            activeLayerCtx: ctx.mainCtx,
            setLiveStroke: (spec) => (live.spec = spec)
        };
        const ceilingAt = (x: number) => live.spec?.opacityMap?.getImageData(x, 0, 1, 1).data[0];

        designerStore.setToolOptions({ brushDynamics: [] });
        tool.start(strokeCtx);
        tool.ceiling(strokeCtx, { pressure: 0.5 }, 0, 4);
        expect(live.spec).not.toBeNull();
        expect(live.spec?.opacityMap).toBeUndefined();

        designerStore.setToolOptions({
            brushDynamics: [
                { sensor: 'pressure', target: 'opacity', enabled: true, curve: identityCurve() }
            ]
        });
        tool.start(strokeCtx);
        tool.ceiling(strokeCtx, { pressure: 0.8 }, 0, 4);
        tool.ceiling(strokeCtx, { pressure: 0.25 }, 2, 4);

        expect([ceilingAt(1), ceilingAt(3), ceilingAt(5), ceilingAt(7)]).toEqual([204, 204, 64, 0]);
    });

    it('a disabled link has no effect', () => {
        designerStore.setToolOptions({
            size: 40,
            brushDynamics: [
                { sensor: 'pressure', target: 'size', enabled: false, curve: identityCurve() }
            ]
        });

        expect(tool.radius(0.5)).toBe(20);
    });

    /// The brush and mix brush take their offset from here: angle and radius use one generator
    /// call each, and without scatter the generator is not touched.
    it('scatter moves the dab within a circle and without scatter the generator is not touched', () => {
        const dab: Dab = { x: 100, y: 50, pressure: 1, tilt: 1, speed: 0, direction: 0, index: 0 };
        const random = vi.spyOn(Math, 'random');

        designerStore.setToolOptions({ size: 40, brushScatter: 0, brushDynamics: [] });
        expect(tool.scattered(dab)).toEqual({ x: 100, y: 50 });
        expect(random).not.toHaveBeenCalled();

        designerStore.setToolOptions({ brushScatter: 50 });
        random.mockReturnValueOnce(0.25).mockReturnValueOnce(1);
        const point = tool.scattered(dab);
        expect(random).toHaveBeenCalledTimes(2);
        expect(point.x).toBeCloseTo(100);
        expect(point.y).toBeCloseTo(70);
        random.mockRestore();
    });
});

describe('tool registry', () => {
    it('every defined tool has its own class', () => {
        const types = Object.keys(TOOL_DEFS) as ToolType[];
        const missing = types.filter((type) => getTool(type) === undefined);

        expect(missing).toEqual([]);
    });

    it('a tool knows its own type', () => {
        const types = Object.keys(TOOL_DEFS) as ToolType[];
        const mismatched = types.filter((type) => getTool(type)?.type !== type);

        expect(mismatched).toEqual([]);
    });

    it('a repeated request returns the same instance: tools hold state', () => {
        expect(getTool('brush')).toBe(getTool('brush'));
    });
});

describe('zoom tool', () => {
    function pointer(x: number, y: number, altKey = false): PointerEvent {
        return { clientX: x, clientY: y, altKey, shiftKey: false } as PointerEvent;
    }

    function screenOf(point: BrushPoint) {
        return docToScreen({ ...designerStore.view(), centerX: 0, centerY: 0 }, point);
    }

    it('a click zooms in so that the point under the cursor stays in place', () => {
        designerStore.setZoom(1);
        designerStore.setPan(-WIDTH / 2, -HEIGHT / 2);
        designerStore.setRotation(30);
        const target: BrushPoint = { x: 40, y: 170, pressure: 1 };
        const before = screenOf(target);

        const zoom = getTool('zoom');
        zoom?.onMouseDown(target, ctx, pointer(0, 0));
        zoom?.onMouseUp(target, ctx, pointer(0, 0));

        expect(designerStore.state.zoom).toBeCloseTo(1.25, 9);
        const after = screenOf(target);
        expect(after.x).toBeCloseTo(before.x, 9);
        expect(after.y).toBeCloseTo(before.y, 9);
    });

    it('dragging right zooms in anchored at the press point, and no click follows it', () => {
        designerStore.setZoom(1);
        designerStore.setPan(-WIDTH / 2, -HEIGHT / 2);
        designerStore.setRotation(-20);
        const target: BrushPoint = { x: 250, y: 30, pressure: 1 };
        const before = screenOf(target);
        const elsewhere: BrushPoint = { x: 0, y: 0, pressure: 1 };

        const zoom = getTool('zoom');
        zoom?.onMouseDown(target, ctx, pointer(500, 300));
        zoom?.onMouseMove(elsewhere, ctx, pointer(560, 310));
        zoom?.onMouseMove(elsewhere, ctx, pointer(600, 320));
        zoom?.onMouseUp(elsewhere, ctx, pointer(600, 320));

        expect(designerStore.state.zoom).toBeCloseTo(2, 9);
        const after = screenOf(target);
        expect(after.x).toBeCloseTo(before.x, 9);
        expect(after.y).toBeCloseTo(before.y, 9);
    });

    it('dragging left zooms out', () => {
        designerStore.setZoom(4);
        const zoom = getTool('zoom');
        const point: BrushPoint = { x: 10, y: 10, pressure: 1 };
        zoom?.onMouseDown(point, ctx, pointer(500, 300));
        zoom?.onMouseMove(point, ctx, pointer(400, 300));
        zoom?.onMouseUp(point, ctx, pointer(400, 300));

        expect(designerStore.state.zoom).toBeCloseTo(2, 9);
    });

    it('a hand tremor below the threshold remains a click', () => {
        designerStore.setZoom(1);
        const zoom = getTool('zoom');
        const point: BrushPoint = { x: 10, y: 10, pressure: 1 };
        zoom?.onMouseDown(point, ctx, pointer(500, 300, true));
        zoom?.onMouseMove(point, ctx, pointer(502, 301, true));
        zoom?.onMouseUp(point, ctx, pointer(502, 301, true));

        expect(designerStore.state.zoom).toBeCloseTo(0.8, 9);
    });
});

/** Crop with a drawn horizon line: the angle is set and the frame fitted. */
function straighten(
    target: ToolContext,
    from: Point,
    to: Point
): NonNullable<ReturnType<typeof getTool>> {
    const crop = getTool('crop');
    if (!crop) throw new Error('no crop tool');
    const press = { button: 0 } as MouseEvent;
    crop.onActivate(target);
    designerStore.setToolOptions({ cropStraighten: true });
    crop.onOptionsChange(target);
    crop.onMouseDown({ ...from, pressure: 1 }, target, press);
    crop.onMouseMove({ ...to, pressure: 1 }, target, press);
    crop.onMouseUp({ ...to, pressure: 1 }, target, press);
    crop.onOptionsChange(target);
    return crop;
}

describe('straightening by cropping', () => {
    it('the horizon line tilts the frame, and Enter crops with its angle', () => {
        const cropDocument = vi.fn();
        const target: ToolContext = {
            ...ctx,
            canvasApi: { cropDocument } as unknown as CanvasApi
        };
        const crop = getTool('crop');
        if (!crop) throw new Error('no crop tool');
        const press = { button: 0 } as MouseEvent;

        crop.onActivate(target);
        designerStore.setToolOptions({ cropStraighten: true });
        crop.onOptionsChange(target);
        crop.onMouseDown({ x: 0, y: 100, pressure: 1 }, target, press);
        crop.onMouseMove({ x: 100, y: 110, pressure: 1 }, target, press);
        crop.onMouseUp({ x: 100, y: 110, pressure: 1 }, target, press);
        crop.onOptionsChange(target);

        expect(designerStore.state.toolOptions.cropAngle).toBe(5.7);
        expect(designerStore.state.toolOptions.cropStraighten).toBe(false);

        crop.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        const fitted = fitRotatedFrame(WIDTH, HEIGHT, 5.7, WIDTH / HEIGHT);
        expect(cropDocument).toHaveBeenCalledWith(
            {
                x: (WIDTH - fitted.width) / 2,
                y: (HEIGHT - fitted.height) / 2,
                width: fitted.width,
                height: fitted.height
            },
            5.7
        );
        expect(designerStore.state.toolOptions.cropAngle).toBe(0);
    });

    it('before Enter the view rotates under a level frame while the layer pixels stay put', () => {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(20, 30, 50, 40);
        const before = Array.from(layer.getImageData(0, 0, WIDTH, HEIGHT).data);
        const pivot = { x: WIDTH / 2, y: HEIGHT / 2 };
        const center = { centerX: 400, centerY: 300 };
        const pivotOnScreen = docToScreen({ ...designerStore.view(), ...center }, pivot);

        straighten(ctx, { x: 0, y: 100 }, { x: 100, y: 110 });

        expect(designerStore.view().rotation).toBeCloseTo(-5.7, 9);
        const after = docToScreen({ ...designerStore.view(), ...center }, pivot);
        expect(after.x).toBeCloseTo(pivotOnScreen.x, 9);
        expect(after.y).toBeCloseTo(pivotOnScreen.y, 9);
        expect(Array.from(layer.getImageData(0, 0, WIDTH, HEIGHT).data)).toEqual(before);
    });

    it('the tool rotation adds to the view rotation and goes away with the tool', () => {
        designerStore.setRotation(30);
        const crop = straighten(ctx, { x: 0, y: 100 }, { x: 100, y: 110 });

        expect(designerStore.view().rotation).toBeCloseTo(24.3, 9);

        crop.onDeactivate(ctx);

        expect(designerStore.view().rotation).toBe(30);
        expect(designerStore.state.rotation).toBe(30);
    });

    it.each([
        ['tilted right', 110],
        ['tilted left', 90]
    ])('a horizon %s is level in the mirrored view, before and after switching', (_name, y) => {
        const crop = straighten(ctx, { x: 0, y: 100 }, { x: 100, y });
        const angle = designerStore.state.toolOptions.cropAngle;
        const level = () => screenAngle(designerStore.view(), angle);
        expect(level()).toBeCloseTo(0, 9);

        designerStore.toggleViewMirror();
        expect(level()).toBeCloseTo(0, 9);

        designerStore.setToolOptions({ cropAngle: angle * 2 });
        crop.onOptionsChange(ctx);
        expect(screenAngle(designerStore.view(), angle * 2)).toBeCloseTo(0, 9);

        crop.onDeactivate(ctx);
        expect(designerStore.view().rotation).toBe(0);
    });

    it.each([
        ['right', 1],
        ['left', -1]
    ])('the frame dragged %s ends where one move of the same length does', (_name, sign) => {
        const press = { button: 0 } as MouseEvent;
        const cropDocument = vi.fn();
        const target: ToolContext = {
            ...ctx,
            canvasApi: { cropDocument } as unknown as CanvasApi
        };
        const crop = getTool('crop');
        if (!crop) throw new Error('no crop tool');
        const drag = (from: Point, ...stops: Point[]) => {
            crop.onMouseDown({ ...from, pressure: 1 }, target, press);
            for (const stop of stops) crop.onMouseMove({ ...stop, pressure: 1 }, target, press);
            const last = stops.at(-1) ?? from;
            crop.onMouseUp({ ...last, pressure: 1 }, target, press);
        };
        crop.onActivate(target);
        drag({ x: 20, y: 20 }, { x: 120, y: 100 });

        const steps = Array.from({ length: 12 }, (_step, index) => ({
            x: 70 + sign * 0.25 * (index + 1),
            y: 60
        }));
        drag({ x: 70, y: 60 }, ...steps);
        crop.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        const [rect] = cropDocument.mock.calls[0] as [PixelRect, number];
        expect(rect).toEqual({ x: 20 + sign * 3, y: 20, width: 100, height: 80 });
    });

    it('moving and handles do not take the frame outside the rotated document', () => {
        const crop = straighten(ctx, { x: 0, y: 100 }, { x: 100, y: 110 });
        const press = { button: 0 } as MouseEvent;
        const fitted = fitRotatedFrame(WIDTH, HEIGHT, 5.7, WIDTH / HEIGHT);
        const corner = rotateAround(
            { x: (WIDTH + fitted.width) / 2, y: (HEIGHT + fitted.height) / 2 },
            { x: WIDTH / 2, y: HEIGHT / 2 },
            5.7
        );
        const cropDocument = vi.fn();
        const target: ToolContext = {
            ...ctx,
            canvasApi: { cropDocument } as unknown as CanvasApi
        };

        const drag = (from: Point, to: Point) => {
            crop.onMouseDown({ ...from, pressure: 1 }, target, press);
            crop.onMouseMove({ ...to, pressure: 1 }, target, press);
            crop.onMouseUp({ ...to, pressure: 1 }, target, press);
        };
        const shrunk = { x: WIDTH / 2 + 20, y: HEIGHT / 2 + 10 };

        drag(corner, shrunk);
        drag(shrunk, { x: shrunk.x + 400, y: shrunk.y + 300 });
        drag({ x: WIDTH / 2, y: HEIGHT / 2 }, { x: WIDTH / 2 - 500, y: HEIGHT / 2 - 200 });
        crop.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        const [rect, angle] = cropDocument.mock.calls[0] as [PixelRect, number];
        expect(angle).toBe(5.7);
        expect(rect.width).toBeGreaterThan(fitted.width / 2 + 21);
        expect(rect.height).toBeGreaterThan(fitted.height / 2 + 11);
        expect(frameInsideDocument(rect, WIDTH, HEIGHT, angle)).toBe(true);
    });
});

describe('perspective crop', () => {
    it('a frame corner is dragged independently, and Enter hands the quadrilateral to the document', () => {
        const perspectiveCropDocument = vi.fn();
        const target: ToolContext = {
            ...ctx,
            canvasApi: { perspectiveCropDocument } as unknown as CanvasApi
        };
        const tool = getTool('perspective-crop');
        if (!tool) throw new Error('no perspective crop tool');
        const press = { button: 0 } as MouseEvent;

        tool.onActivate(target);
        tool.onMouseDown({ x: 20, y: 20, pressure: 1 }, target, press);
        tool.onMouseMove({ x: 220, y: 150, pressure: 1 }, target, press);
        tool.onMouseUp({ x: 220, y: 150, pressure: 1 }, target, press);
        tool.onMouseDown({ x: 220, y: 20, pressure: 1 }, target, press);
        tool.onMouseMove({ x: 180, y: 40, pressure: 1 }, target, press);
        tool.onMouseUp({ x: 180, y: 40, pressure: 1 }, target, press);
        tool.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        expect(perspectiveCropDocument).toHaveBeenCalledWith([
            { x: 20, y: 20 },
            { x: 180, y: 40 },
            { x: 220, y: 150 },
            { x: 20, y: 150 }
        ]);
    });
});

describe('transparency lock for pixel brushes', () => {
    /// Smudge and liquify would drag paint into empty areas; with the lock each pixel keeps its
    /// alpha and empty stays empty.
    it('recomputed pixels keep the layer alpha', () => {
        const image = (values: number[]) =>
            ({ data: new Uint8ClampedArray(values), width: 2, height: 1 }) as ImageData;
        const result = image([10, 20, 30, 255, 40, 50, 60, 200]);

        keepAlphaOf(result, image([0, 0, 0, 0, 1, 2, 3, 128]));

        expect(Array.from(result.data)).toEqual([0, 0, 0, 0, 40, 50, 60, 128]);
    });
});

describe('blur brush', () => {
    /// A transparent pixel holds black; without alpha weighting it would be pulled into the opaque
    /// edge as a dark halo.
    it('transparent neighbours do not darken the opaque edge', () => {
        const data = new Uint8ClampedArray([0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255]);
        const region = { data, width: 3, height: 1, colorSpace: 'srgb' } as ImageData;

        const blurred = boxBlur(region, 1);

        expect(Array.from(blurred.slice(4, 8))).toEqual([255, 255, 255, 255]);
        expect(blurred[3]).toBe(0);
    });
});

describe('pixel brushes and selection', () => {
    /// Outside the selection the layer stays unchanged on the overlay and after the stroke, or
    /// preview and result diverge.
    it('the dodge tool edits only the selected area, both in the preview and in the layer', () => {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#808080';
        layer.fillRect(0, 0, WIDTH, HEIGHT);
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 100, height: HEIGHT },
            feather: 0,
            antiAlias: true
        });
        designerStore.setToolOptions({ size: 40 });
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: { saveHistoryState: () => {} } as unknown as CanvasApi
        };
        const dodge = getTool('dodge');
        if (!dodge) throw new Error('no dodge tool');
        const red = (
            source: { getImageData: CanvasRenderingContext2D['getImageData'] },
            x: number
        ) => source.getImageData(x, 50, 1, 1).data[0];

        dodge.onMouseDown({ x: 100, y: 50, pressure: 1 }, target, {} as MouseEvent);
        expect(red(target.overlayCtx, 90)).toBeGreaterThan(128);
        expect(red(target.overlayCtx, 110)).toBe(128);

        dodge.onMouseUp({ x: 100, y: 50, pressure: 1 }, target, {} as MouseEvent);
        expect(red(layer, 90)).toBeGreaterThan(128);
        expect(red(layer, 110)).toBe(128);
    });
});

describe('lifted selection without a shift', () => {
    const press = { button: 0 } as MouseEvent;
    const escape = { key: 'Escape', preventDefault: () => {} } as KeyboardEvent;
    const enter = { key: 'Enter', preventDefault: () => {} } as KeyboardEvent;

    /**
     * Red background and a half-coverage selection: at half coverage, plain compositing of the
     * cutout over the erased spot would give alpha 0.75 instead of one.
     */
    function prepare(): {
        target: ToolContext;
        pixels: () => number[];
        saved: string[];
        stepOpen: () => boolean;
    } {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(0, 0, WIDTH, HEIGHT);
        const mask = createMask(WIDTH, HEIGHT);
        for (let y = 20; y < 60; y++) mask.data.fill(128, y * WIDTH + 20, y * WIDTH + 80);
        designerStore.setSelection(selectionFromMask(mask, true));

        const saved: string[] = [];
        let open = false;
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            markDirty: () => (open = true),
            canvasApi: {
                saveHistoryState: (action: string) => {
                    saved.push(action);
                    open = false;
                },
                discardStep: () => (open = false)
            } as unknown as CanvasApi
        };
        return {
            target,
            pixels: () => Array.from(layer.getImageData(0, 0, WIDTH, HEIGHT).data),
            saved,
            stepOpen: () => open
        };
    }

    it('a click with the move tool restores the layer as it was and records no step', () => {
        const { target, pixels, saved, stepOpen } = prepare();
        const before = pixels();
        const move = getTool('move');
        if (!move) throw new Error('no move tool');

        move.onMouseDown({ x: 40, y: 40, pressure: 1 }, target, press);
        move.onMouseUp({ x: 40, y: 40, pressure: 1 }, target, press);

        expect(pixels()).toEqual(before);
        expect(saved).toEqual([]);
        expect(stepOpen()).toBe(false);
    });

    it('an unfinished move cancelled by undo leaves no open step', () => {
        const { target, pixels, saved, stepOpen } = prepare();
        const before = pixels();
        const move = getTool('move');
        if (!move) throw new Error('no move tool');

        move.onMouseDown({ x: 40, y: 40, pressure: 1 }, target, press);
        move.onMouseMove({ x: 60, y: 50, pressure: 1 }, target, press);
        move.beforeHistoryTravel(target);

        expect(pixels()).toEqual(before);
        expect(saved).toEqual([]);
        expect(stepOpen()).toBe(false);
    });

    it('Escape and Enter without movement leave the layer unchanged in the transform tool', () => {
        const { target, pixels, saved, stepOpen } = prepare();
        const before = pixels();
        const transform = getTool('transform');
        if (!transform) throw new Error('no transform tool');

        transform.onActivate(target);
        transform.onKeyDown(escape, target);
        expect(pixels()).toEqual(before);
        expect(stepOpen()).toBe(false);

        transform.onActivate(target);
        transform.onKeyDown(enter, target);
        expect(pixels()).toEqual(before);
        expect(stepOpen()).toBe(false);
        expect(saved).toEqual([]);
    });

    it('cancelling mid-transform restores the lifted pixels', () => {
        const { target, pixels, saved } = prepare();
        const before = pixels();
        const transform = getTool('transform');
        if (!transform) throw new Error('no transform tool');

        transform.onActivate(target);
        transform.onMouseDown({ x: 50, y: 40, pressure: 1 }, target, press);
        transform.onMouseMove({ x: 90, y: 70, pressure: 1 }, target, press);
        transform.onMouseUp({ x: 90, y: 70, pressure: 1 }, target, press);
        transform.beforeHistoryTravel(target);

        expect(pixels()).toEqual(before);
        expect(saved).toEqual([]);
    });
});

describe('transform without a 2D context', () => {
    it.each([0, 1, 2])(
        'after %i canvases the layer and the selection stay as they were',
        (contexts) => {
            const layer = designerStore.state.layers[0].canvas?.getContext('2d');
            if (!layer) throw new Error('no layer canvas');
            layer.fillStyle = '#ff0000';
            layer.fillRect(20, 20, 40, 30);
            designerStore.setSelection({
                type: 'rectangle',
                bounds: { x: 20, y: 20, width: 40, height: 30 },
                feather: 0,
                antiAlias: true
            });
            const selection = designerStore.state.selection;
            const pixels = () => Array.from(layer.getImageData(0, 0, WIDTH, HEIGHT).data);
            const before = pixels();
            const saved: string[] = [];
            const target: ToolContext = {
                ...ctx,
                activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
                canvasApi: {
                    saveHistoryState: (action: string) => saved.push(action),
                    discardStep: () => {}
                } as unknown as CanvasApi
            };
            const transform = getTool('transform');
            if (!transform) throw new Error('no transform tool');
            const press = { button: 0 } as MouseEvent;

            transform.onActivate(target);
            transform.onMouseDown({ x: 60, y: 50, pressure: 1 }, target, press);
            transform.onMouseMove({ x: 100, y: 80, pressure: 1 }, target, press);
            transform.onMouseUp({ x: 100, y: 80, pressure: 1 }, target, press);
            withContextLimit(contexts, () =>
                transform.onKeyDown(
                    { key: 'Enter', preventDefault: () => {} } as KeyboardEvent,
                    target
                )
            );

            expect(saved).toEqual([]);
            expect(pixels()).toEqual(before);
            expect(designerStore.state.selection).toBe(selection);
        }
    );
});

describe('transform frame handles', () => {
    const press = { button: 0 } as MouseEvent;

    function activate(bounds: PixelRect): { transform: BaseTool; target: ToolContext } {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(0, 0, WIDTH, HEIGHT);
        designerStore.setSelection({ type: 'rectangle', bounds, feather: 0, antiAlias: true });
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: {
                saveHistoryState: () => {},
                discardStep: () => {}
            } as unknown as CanvasApi
        };
        const transform = getTool('transform');
        if (!transform) throw new Error('no transform tool');
        transform.onActivate(target);
        return { transform, target };
    }

    function drag(tool: BaseTool, target: ToolContext, from: Point, to: Point): void {
        tool.onMouseDown({ ...from, pressure: 1 }, target, press);
        tool.onMouseMove({ ...to, pressure: 1 }, target, press);
        tool.onMouseUp({ ...to, pressure: 1 }, target, press);
    }

    it('sit on the corners of a distorted frame', () => {
        designerStore.setToolOptions({ transformMode: 'distort' });
        const { transform, target } = activate({ x: 20, y: 20, width: 100, height: 80 });

        drag(transform, target, { x: 20, y: 20 }, { x: 50, y: 40 });
        transform.onHover({ x: 50, y: 40, pressure: 1 }, target, press);

        expect(transform.getCursor()).toBe('nwse-resize');
        transform.onKeyDown({ key: 'Escape', preventDefault: () => {} } as KeyboardEvent, target);
        designerStore.setToolOptions({ transformMode: 'free' });
    });

    it('a small frame is dragged by its middle, not by a handle', () => {
        const { transform, target } = activate({ x: 100, y: 100, width: 6, height: 6 });

        drag(transform, target, { x: 103, y: 103 }, { x: 123, y: 108 });
        transform.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        expect(designerStore.state.selection?.bounds).toEqual({
            x: 120,
            y: 105,
            width: 6,
            height: 6
        });
    });
});

describe('mesh and puppet warp', () => {
    const press = { button: 0 } as MouseEvent;
    const alt = { button: 0, altKey: true } as MouseEvent;
    const escape = { key: 'Escape', preventDefault: () => {} } as KeyboardEvent;
    const enter = { key: 'Enter', preventDefault: () => {} } as KeyboardEvent;

    afterEach(() => {
        designerStore.setToolOptions({ transformMode: 'free' });
    });

    /** Transparent layer with a red patch at `bounds`; the mesh fits the patch, not the canvas. */
    function prepare(bounds: PixelRect): {
        transform: BaseTool;
        target: ToolContext;
        alphaAt: (x: number, y: number) => number;
        saved: string[];
    } {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.clearRect(0, 0, WIDTH, HEIGHT);
        layer.fillStyle = '#ff0000';
        layer.fillRect(bounds.x, bounds.y, bounds.width, bounds.height);
        const saved: string[] = [];
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: {
                saveHistoryState: (action: string) => saved.push(action),
                discardStep: () => {}
            } as unknown as CanvasApi
        };
        const transform = getTool('transform');
        if (!transform) throw new Error('no transform tool');
        return {
            transform,
            target,
            alphaAt: (x, y) => layer.getImageData(x, y, 1, 1).data[3],
            saved
        };
    }

    function drag(tool: BaseTool, target: ToolContext, from: Point, to: Point): void {
        tool.onMouseDown({ ...from, pressure: 1 }, target, press);
        tool.onMouseMove({ ...to, pressure: 1 }, target, press);
        tool.onMouseUp({ ...to, pressure: 1 }, target, press);
    }

    function click(tool: BaseTool, target: ToolContext, at: Point, event = press): void {
        tool.onMouseDown({ ...at, pressure: 1 }, target, event);
        tool.onMouseUp({ ...at, pressure: 1 }, target, event);
    }

    it('an untouched mesh records no step, a dragged corner records one "Warp" step', () => {
        designerStore.setToolOptions({ transformMode: 'warp', warpColumns: 3, warpRows: 2 });
        const { transform, target, alphaAt, saved } = prepare({
            x: 40,
            y: 40,
            width: 90,
            height: 60
        });

        transform.onActivate(target);
        transform.onKeyDown(enter, target);
        expect(saved).toEqual([]);
        expect(alphaAt(25, 25)).toBe(0);

        transform.onActivate(target);
        drag(transform, target, { x: 40, y: 40 }, { x: 20, y: 20 });
        transform.drawChrome(target);
        transform.onKeyDown(enter, target);

        expect(saved).toEqual(['warp']);
        expect(alphaAt(25, 25)).toBe(255);
        expect(alphaAt(125, 95)).toBe(255);
    });

    it('Escape after dragging a node restores the layer and records no step', () => {
        designerStore.setToolOptions({ transformMode: 'warp' });
        const { transform, target, alphaAt, saved } = prepare({
            x: 40,
            y: 40,
            width: 90,
            height: 60
        });

        transform.onActivate(target);
        drag(transform, target, { x: 70, y: 60 }, { x: 70, y: 150 });
        transform.onKeyDown(escape, target);

        expect(saved).toEqual([]);
        expect(alphaAt(70, 60)).toBe(255);
        expect(alphaAt(70, 140)).toBe(0);
    });

    it('a mesh over a selection carries the selection along with it', () => {
        designerStore.setToolOptions({ transformMode: 'warp', warpColumns: 1, warpRows: 1 });
        const { transform, target } = prepare({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 40, y: 40, width: 60, height: 60 },
            feather: 0,
            antiAlias: true
        });

        transform.onActivate(target);
        drag(transform, target, { x: 100, y: 100 }, { x: 140, y: 130 });
        transform.onKeyDown(enter, target);

        const bounds = designerStore.state.selection?.bounds;
        if (!bounds) throw new Error('the selection is gone');
        expect(Math.abs(bounds.x - 40)).toBeLessThanOrEqual(1);
        expect(Math.abs(bounds.y - 40)).toBeLessThanOrEqual(1);
        expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(139);
        expect(bounds.y + bounds.height).toBeGreaterThanOrEqual(129);
    });

    it('pins hold a strip, a dragged one moves its end: one step', () => {
        designerStore.setToolOptions({ transformMode: 'puppet', puppetDensity: 'normal' });
        const { transform, target, alphaAt, saved } = prepare({
            x: 40,
            y: 50,
            width: 160,
            height: 20
        });

        transform.onActivate(target);
        click(transform, target, { x: 45, y: 60 });
        drag(transform, target, { x: 195, y: 60 }, { x: 195, y: 120 });
        transform.onKeyDown(enter, target);

        expect(saved).toEqual(['puppetWarp']);
        expect(alphaAt(45, 60)).toBe(255);
        expect(alphaAt(195, 120)).toBe(255);
        expect(alphaAt(195, 60)).toBe(0);
    });

    it('Alt+click removes a pin, and a click outside the layer does not place one', () => {
        designerStore.setToolOptions({ transformMode: 'puppet' });
        const { transform, target, saved } = prepare({ x: 40, y: 50, width: 160, height: 20 });
        const hovered = (at: Point) => {
            transform.onHover({ ...at, pressure: 1 }, target, press);
            return transform.getCursor();
        };

        transform.onActivate(target);
        click(transform, target, { x: 100, y: 60 });
        expect(hovered({ x: 100, y: 60 })).toBe('move');

        click(transform, target, { x: 100, y: 60 }, alt);
        expect(hovered({ x: 100, y: 60 })).toBe('crosshair');

        click(transform, target, { x: 100, y: 150 });
        expect(hovered({ x: 100, y: 150 })).toBe('crosshair');
        transform.onKeyDown(enter, target);
        expect(saved).toEqual([]);
    });

    it('switching the mode mid free transform applies it and creates a mesh', () => {
        const { transform, target, saved } = prepare({ x: 40, y: 40, width: 90, height: 60 });

        transform.onActivate(target);
        drag(transform, target, { x: 80, y: 70 }, { x: 100, y: 70 });
        designerStore.setToolOptions({ transformMode: 'warp', warpColumns: 3, warpRows: 3 });
        transform.onOptionsChange(target);
        transform.onHover({ x: 60, y: 40, pressure: 1 }, target, press);

        expect(saved).toEqual(['transform']);
        expect(transform.getCursor()).toBe('move');
        transform.onKeyDown(escape, target);
    });
});

describe('arrow key nudging', () => {
    function arrow(key: string, shiftKey = false): KeyboardEvent {
        return { key, shiftKey, preventDefault: () => {} } as KeyboardEvent;
    }

    it('the move tool nudges the selection in one step per series, and a step after it follows', () => {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(20, 20, 10, 10);
        const history = createHistoryOps({
            docSize: () => ({ width: WIDTH, height: HEIGHT }),
            resizeDoc: () => {},
            composite: () => {},
            clearOverlay: () => {}
        });
        history.syncMirror();
        history.saveHistoryState('open');
        history.commitSelection(
            {
                type: 'rectangle',
                bounds: { x: 20, y: 20, width: 10, height: 10 },
                feather: 0,
                antiAlias: true
            },
            'selectRectangle'
        );
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            markDirty: (rect) => history.markDirty(rect),
            canvasApi: {
                saveHistoryState: history.saveHistoryState,
                commitSelection: history.commitSelection
            } as unknown as CanvasApi
        };
        const move = getTool('move');
        if (!move) throw new Error('no move tool');
        const undo = () => {
            const index = designerStore.state.historyIndex;
            history.applyTransition(index, index - 1);
            designerStore.goToHistory(index - 1);
        };

        expect(move.onKeyDown(arrow('ArrowRight'), target)).toBe(true);
        move.onKeyDown(arrow('ArrowRight', true), target);
        move.onKeyDown(arrow('ArrowDown'), target);
        history.commitSelection(null, 'deselect');

        expect(designerStore.state.history.map((entry) => entry.action.key)).toEqual([
            'open',
            'selectRectangle',
            'move',
            'deselect'
        ]);
        expect(layer.getImageData(31, 21, 1, 1).data[3]).toBe(255);
        expect(layer.getImageData(25, 25, 1, 1).data[3]).toBe(0);

        undo();
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 31,
            y: 21,
            width: 10,
            height: 10
        });
        expect(layer.getImageData(31, 21, 1, 1).data[3]).toBe(255);

        undo();
        const restored = designerStore.state.layers[0].canvas?.getContext('2d');
        expect(designerStore.state.selection?.bounds.x).toBe(20);
        expect(restored?.getImageData(25, 25, 1, 1).data[3]).toBe(255);
        expect(restored?.getImageData(31, 21, 1, 1).data[3]).toBe(0);
    });

    it('a rectangular selection moves without pixels', () => {
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 20, y: 20, width: 10, height: 10 },
            feather: 0,
            antiAlias: true
        });
        const marquee = getTool('select-rectangle');
        if (!marquee) throw new Error('no rectangular marquee tool');

        marquee.onKeyDown(arrow('ArrowLeft', true), ctx);

        expect(designerStore.state.selection?.bounds.x).toBe(10);
    });
});

describe('marquee and shape frame', () => {
    function drag(tool: BaseTool, from: Point, to: Point, event: MouseEvent): void {
        tool.onMouseDown({ ...from, pressure: 1 }, ctx, modifiers(false, false));
        tool.onMouseMove({ ...to, pressure: 1 }, ctx, event);
        tool.onMouseUp({ ...to, pressure: 1 }, ctx, event);
    }

    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    function marquee(): BaseTool {
        const tool = getTool('select-rectangle');
        if (!tool) throw new Error('no rectangular marquee tool');
        return tool;
    }

    it('a new frame snaps to whole pixels', () => {
        drag(marquee(), { x: 10.4, y: 10.6 }, { x: 30.7, y: 20.2 }, modifiers(false, false));

        expect(designerStore.state.selection?.bounds).toEqual({
            x: 10,
            y: 11,
            width: 21,
            height: 9
        });
    });

    it('a corner handle with Shift keeps proportions, a side handle with Alt drags from the center', () => {
        const tool = marquee();
        drag(tool, { x: 20, y: 20 }, { x: 60, y: 40 }, modifiers(false, false));

        drag(tool, { x: 60, y: 40 }, { x: 100, y: 45 }, modifiers(true, false));
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 20,
            y: 20,
            width: 80,
            height: 40
        });

        drag(tool, { x: 100, y: 40 }, { x: 110.3, y: 40 }, modifiers(false, true));
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 10,
            y: 20,
            width: 100,
            height: 40
        });
    });

    it('the frame is clipped by the canvas, and moving it past the edge and back does not lose it', () => {
        const tool = marquee();
        drag(tool, { x: 280, y: 10 }, { x: 330, y: 40 }, modifiers(false, false));
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 280,
            y: 10,
            width: 20,
            height: 30
        });

        tool.onMouseDown({ x: 290, y: 20, pressure: 1 }, ctx, modifiers(false, false));
        tool.onMouseMove({ x: 305, y: 20, pressure: 1 }, ctx, modifiers(false, false));
        tool.onMouseMove({ x: 290, y: 20, pressure: 1 }, ctx, modifiers(false, false));
        tool.onMouseUp({ x: 290, y: 20, pressure: 1 }, ctx, modifiers(false, false));

        expect(designerStore.state.selection?.bounds).toEqual({
            x: 280,
            y: 10,
            width: 20,
            height: 30
        });
    });

    it('a frame entirely outside the canvas clears the selection', () => {
        drag(marquee(), { x: 310, y: 10 }, { x: 340, y: 40 }, modifiers(false, false));

        expect(designerStore.state.selection).toBeNull();
    });

    it('an oval moved past the edge is baked into the mask once, on release', () => {
        const oval = getTool('select-ellipse');
        if (!oval) throw new Error('no elliptical marquee tool');
        drag(oval, { x: 250, y: 10 }, { x: 290, y: 50 }, modifiers(false, false));
        const start = designerStore.state.selection;

        oval.onMouseDown({ x: 270, y: 30, pressure: 1 }, ctx, modifiers(false, false));
        oval.onMouseMove({ x: 290, y: 30, pressure: 1 }, ctx, modifiers(false, false));
        oval.onMouseMove({ x: 300, y: 30, pressure: 1 }, ctx, modifiers(false, false));

        expect(designerStore.state.selection).toBe(start);
        expect(oval.measure()).toEqual({ width: 40, height: 40, angle: null });

        oval.onMouseUp({ x: 300, y: 30, pressure: 1 }, ctx, modifiers(false, false));
        const moved = designerStore.state.selection;
        expect(moved?.type).toBe('mask');
        expect(moved?.bounds).toEqual({ x: 280, y: 10, width: 20, height: 40 });
    });

    it('moving the frame records a step on release, arrow keys record one with a merge key', () => {
        const steps: (string | undefined)[][] = [];
        const target: ToolContext = {
            ...ctx,
            canvasApi: {
                commitSelection: (next: SelectionData | null, action: string, merge?: string) => {
                    designerStore.setSelection(next);
                    steps.push([action, merge]);
                }
            } as unknown as CanvasApi
        };
        const tool = marquee();
        tool.onMouseDown({ x: 20, y: 20, pressure: 1 }, target, modifiers(false, false));
        tool.onMouseMove({ x: 60, y: 40, pressure: 1 }, target, modifiers(false, false));
        tool.onMouseUp({ x: 60, y: 40, pressure: 1 }, target, modifiers(false, false));
        tool.onMouseDown({ x: 30, y: 30, pressure: 1 }, target, modifiers(false, false));
        tool.onMouseMove({ x: 35, y: 30, pressure: 1 }, target, modifiers(false, false));
        tool.onMouseMove({ x: 40, y: 30, pressure: 1 }, target, modifiers(false, false));
        tool.onMouseUp({ x: 40, y: 30, pressure: 1 }, target, modifiers(false, false));
        tool.onKeyDown({ key: 'ArrowUp', preventDefault: () => {} } as KeyboardEvent, target);

        expect(steps).toEqual([
            ['selectRectangle', undefined],
            ['selectionMove', undefined],
            ['selectionMove', 'selectionNudge']
        ]);
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 30,
            y: 19,
            width: 40,
            height: 20
        });
    });

    it('the frame gives its size to the Info palette only while it is being dragged', () => {
        const tool = marquee();
        tool.onMouseDown({ x: 10, y: 10, pressure: 1 }, ctx, modifiers(false, false));
        tool.onMouseMove({ x: 40, y: 25, pressure: 1 }, ctx, modifiers(false, false));

        expect(tool.measure()).toEqual({ width: 30, height: 15, angle: null });

        tool.onMouseUp({ x: 40, y: 25, pressure: 1 }, ctx, modifiers(false, false));
        expect(tool.measure()).toBeNull();
    });

    it('a shape with Alt is dragged from the press point as its center', () => {
        const shape = getTool('shape-rectangle');
        if (!shape) throw new Error('no shape tool');

        drag(shape, { x: 50, y: 50 }, { x: 60, y: 70 }, modifiers(false, true));

        const data = designerStore.getActiveLayer()?.shape;
        expect(data && { x: data.x, y: data.y, width: data.width, height: data.height }).toEqual({
            x: 40,
            y: 30,
            width: 20,
            height: 40
        });
    });
});

describe('moving with the transform frame', () => {
    it('snaps to whole pixels, keeps the selection shape and is repeatable', async () => {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(20, 20, 40, 30);
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 20, y: 20, width: 40, height: 30 },
            feather: 0,
            antiAlias: true
        });
        const saved: string[] = [];
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: {
                saveHistoryState: (action: string) => saved.push(action),
                discardStep: () => {}
            } as unknown as CanvasApi
        };
        const transform = getTool('transform');
        if (!transform) throw new Error('no transform tool');
        const press = { button: 0 } as MouseEvent;

        transform.onActivate(target);
        transform.onMouseDown({ x: 40, y: 35, pressure: 1 }, target, press);
        transform.onMouseMove({ x: 70.4, y: 45.3, pressure: 1 }, target, press);
        transform.onMouseUp({ x: 70.4, y: 45.3, pressure: 1 }, target, press);
        transform.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        expect(saved).toEqual(['transform']);
        expect(designerStore.state.selection?.type).toBe('rectangle');
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 50,
            y: 30,
            width: 40,
            height: 30
        });
        expect(Array.from(layer.getImageData(50, 30, 1, 1).data)).toEqual([255, 0, 0, 255]);
        expect(layer.getImageData(25, 25, 1, 1).data[3]).toBe(0);

        if (!(transform instanceof TransformTool)) throw new Error('wrong tool');
        await transform.transformAgain(target);

        expect(saved).toEqual(['transform', 'transform']);
        expect(designerStore.state.selection?.bounds).toEqual({
            x: 80,
            y: 40,
            width: 40,
            height: 30
        });
        expect(Array.from(layer.getImageData(80, 40, 1, 1).data)).toEqual([255, 0, 0, 255]);
        expect(layer.getImageData(55, 35, 1, 1).data[3]).toBe(0);
    });
});

// Linked layers follow the active one with the same transform; with a selection only the selected
// pixels move and linked layers stay put.
describe('linked layers', () => {
    const press = { button: 0 } as MouseEvent;

    /** Background with a red square, a linked layer with a blue one, and a linked shape. */
    function linkedDocument(): {
        target: ToolContext;
        saved: string[];
        linked: string;
        shape: string;
    } {
        const background = designerStore.state.layers[0];
        const layer = background.canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(20, 20, 10, 10);
        designerStore.addLayer('linked');
        const linked = designerStore.state.activeLayerId ?? '';
        const linkedCtx = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!linkedCtx) throw new Error('no canvas of the linked layer');
        linkedCtx.fillStyle = '#0000ff';
        linkedCtx.fillRect(100, 100, 10, 10);
        designerStore.addVectorLayer('shape', {
            kind: 'shape',
            shape: newShape(
                'rectangle',
                { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false },
                '#00ff00',
                { x: 150, y: 40, width: 20, height: 20 }
            )
        });
        const shape = designerStore.state.activeLayerId ?? '';
        designerStore.linkLayers([background.id, linked, shape]);
        designerStore.setActiveLayer(background.id);
        const saved: string[] = [];
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: {
                saveHistoryState: (action: string) => saved.push(action),
                discardStep: () => {}
            } as unknown as CanvasApi
        };
        return { target, saved, linked, shape };
    }

    function alphaAt(layerId: string, x: number, y: number): number {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        const context = layer?.canvas?.getContext('2d');
        if (!context) throw new Error(`no canvas for ${layerId}`);
        return context.getImageData(x, y, 1, 1).data[3];
    }

    function shapeShift(layerId: string): number[] {
        const transform = designerStore.state.layers.find((item) => item.id === layerId)?.shape
            ?.transform;
        return transform ? [transform[4], transform[5]] : [];
    }

    it('moving without a selection carries the linked raster and vector layers', () => {
        const { target, saved, linked, shape } = linkedDocument();
        const move = getTool('move');
        if (!move) throw new Error('no move tool');

        move.onMouseDown({ x: 50, y: 50, pressure: 1 }, target, press);
        move.onMouseMove({ x: 60, y: 55, pressure: 1 }, target, press);
        move.onMouseUp({ x: 60, y: 55, pressure: 1 }, target, press);

        expect(saved).toEqual(['move']);
        expect(alphaAt(linked, 112, 107)).toBe(255);
        expect(alphaAt(linked, 101, 101)).toBe(0);
        expect(shapeShift(shape)).toEqual([10, 5]);
    });

    it('with a selection the linked layers stay in place', () => {
        const { target, linked, shape } = linkedDocument();
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 20, y: 20, width: 10, height: 10 },
            feather: 0,
            antiAlias: true
        });
        const move = getTool('move');
        if (!move) throw new Error('no move tool');

        move.onMouseDown({ x: 25, y: 25, pressure: 1 }, target, press);
        move.onMouseMove({ x: 35, y: 30, pressure: 1 }, target, press);
        move.onMouseUp({ x: 35, y: 30, pressure: 1 }, target, press);

        expect(alphaAt(linked, 101, 101)).toBe(255);
        expect(shapeShift(shape)).toEqual([0, 0]);
    });

    it('the transform tool moves linked layers by the same offset', () => {
        const { target, saved, linked, shape } = linkedDocument();
        const transform = getTool('transform');
        if (!transform) throw new Error('no transform tool');

        transform.onActivate(target);
        transform.onMouseDown({ x: 50, y: 50, pressure: 1 }, target, press);
        transform.onMouseMove({ x: 70.4, y: 45.3, pressure: 1 }, target, press);
        transform.onMouseUp({ x: 70.4, y: 45.3, pressure: 1 }, target, press);
        transform.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);

        expect(saved).toEqual(['transform']);
        expect(alphaAt(linked, 125, 100)).toBe(255);
        expect(alphaAt(linked, 101, 101)).toBe(0);
        expect(shapeShift(shape)).toEqual([20, -5]);
    });

    function drag(target: ToolContext, dx: number): void {
        const move = getTool('move');
        if (!move) throw new Error('no move tool');
        move.onMouseDown({ x: 50, y: 50, pressure: 1 }, target, press);
        move.onMouseMove({ x: 50 + dx, y: 50, pressure: 1 }, target, press);
        move.onMouseUp({ x: 50 + dx, y: 50, pressure: 1 }, target, press);
    }

    it('small moves of a vector layer do not separate it from a linked raster', () => {
        const { target, saved, linked, shape } = linkedDocument();
        designerStore.setActiveLayer(shape);

        for (let gesture = 0; gesture < 4; gesture++) drag(target, 0.25);
        expect(shapeShift(shape)).toEqual([0, 0]);
        expect(saved).toEqual([]);

        drag(target, 2.75);
        expect(shapeShift(shape)).toEqual([3, 0]);
        expect(alphaAt(linked, 112, 105)).toBe(255);
        expect(alphaAt(linked, 102, 105)).toBe(0);
    });

    it('a link of vector layers only keeps the fraction in both', () => {
        const { target, linked, shape } = linkedDocument();
        designerStore.addVectorLayer('second', {
            kind: 'shape',
            shape: newShape('rectangle', getDefaultToolOptions(), '#00ff00', {
                x: 10,
                y: 10,
                width: 20,
                height: 20
            })
        });
        const second = designerStore.state.activeLayerId ?? '';
        designerStore.unlinkLayers([linked, shape, designerStore.state.layers[0].id]);
        designerStore.linkLayers([shape, second]);

        drag(target, 0.25);

        expect(shapeShift(second)).toEqual([0.25, 0]);
        expect(shapeShift(shape)).toEqual([0.25, 0]);
    });

    describe('with a clone of a linked layer', () => {
        function cloneOf(sourceId: string): string {
            const source = designerStore.state.layers.find((item) => item.id === sourceId);
            const clone = source && newCloneLayer(source, 'clone');
            if (!clone?.clone) throw new Error('no clone');
            designerStore.insertLayer({
                ...clone,
                clone: { ...clone.clone, transform: [0, 1, -1, 0, 60, 0] }
            });
            designerStore.linkLayers([sourceId, clone.id]);
            return clone.id;
        }

        /** Where the document shows source point (150, 40) through the clone. */
        function shownAt(cloneId: string, shapeId: string): Point {
            const layers = designerStore.state.layers;
            const clone = layers.find((item) => item.id === cloneId)?.clone;
            const shape = layers.find((item) => item.id === shapeId)?.shape;
            if (!clone || !shape) throw new Error('no clone or shape');
            return applyAffine(clone.transform, applyAffine(shape.transform, { x: 150, y: 40 }));
        }

        it.each(['clone', 'source'])('dragging the %s moves both by one shift', (active) => {
            const { target, shape } = linkedDocument();
            const clone = cloneOf(shape);
            const before = shownAt(clone, shape);
            designerStore.setActiveLayer(active === 'clone' ? clone : shape);

            drag(target, 10);

            expect(shapeShift(shape)).toEqual([10, 0]);
            expect(shownAt(clone, shape)).toEqual({ x: before.x + 10, y: before.y });
        });

        it('a locked source stays, and the clone moves by itself', () => {
            const { target, shape } = linkedDocument();
            const clone = cloneOf(shape);
            const before = shownAt(clone, shape);
            designerStore.setLayerLocked(shape, true);
            designerStore.setActiveLayer(clone);

            drag(target, 10);

            expect(shapeShift(shape)).toEqual([0, 0]);
            expect(shownAt(clone, shape)).toEqual({ x: before.x + 10, y: before.y });
        });
    });
});

describe('repeating a distortion', () => {
    const press = { button: 0 } as MouseEvent;

    it.each([
        ['fully locked', (id: string) => designerStore.setLayerLocked(id, true)],
        ['position-locked', (id: string) => designerStore.setLayerLockPosition(id, true)]
    ])('a %s vector layer is neither rasterized nor asked about', async (_name, lock) => {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(0, 0, WIDTH, HEIGHT);
        const saved: string[] = [];
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: {
                saveHistoryState: (action: string) => saved.push(action)
            } as unknown as CanvasApi
        };
        const transform = getTool('transform');
        if (!(transform instanceof TransformTool)) throw new Error('wrong tool');
        designerStore.setToolOptions({ transformMode: 'distort' });
        transform.onActivate(target);
        transform.onMouseDown({ x: 0, y: 0, pressure: 1 }, target, press);
        transform.onMouseMove({ x: 30, y: 20, pressure: 1 }, target, press);
        transform.onMouseUp({ x: 30, y: 20, pressure: 1 }, target);
        transform.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);
        designerStore.setToolOptions({ transformMode: 'free' });
        expect(saved).toEqual(['transform']);
        designerStore.addVectorLayer('shape', {
            kind: 'shape',
            shape: newShape('rectangle', getDefaultToolOptions(), '#00ff00', {
                x: 10,
                y: 10,
                width: 20,
                height: 20
            })
        });
        lock(designerStore.state.activeLayerId ?? '');

        await transform.transformAgain({ ...target, activeLayerCtx: null });

        expect(confirmStore.current).toBeNull();
        expect(designerStore.getActiveLayer()?.kind).toBe('shape');
        expect(saved).toEqual(['transform']);
    });
});

describe('smart guides', () => {
    const press = { button: 0, ctrlKey: false } as MouseEvent;
    const withCtrl = { button: 0, ctrlKey: true } as MouseEvent;

    /** Red 10×10 square at (20, 20) on the background and a layer with a blue square at x = 100. */
    function neighbours(): ToolContext {
        settingsStore.state.designer.smartGuides = true;
        const background = designerStore.state.layers[0];
        const layer = background.canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        layer.fillStyle = '#ff0000';
        layer.fillRect(20, 20, 10, 10);
        designerStore.addLayer('neighbour');
        const neighbourCtx = designerStore.getActiveLayer()?.canvas?.getContext('2d');
        if (!neighbourCtx) throw new Error('no canvas of the neighbour');
        neighbourCtx.fillStyle = '#0000ff';
        neighbourCtx.fillRect(100, 15, 30, 30);
        designerStore.setActiveLayer(background.id);
        return {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: { saveHistoryState: () => {} } as unknown as CanvasApi
        };
    }

    function redColumns(): number[] {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!layer) throw new Error('no layer canvas');
        const row = layer.getImageData(0, 25, WIDTH, 1).data;
        const columns: number[] = [];
        for (let x = 0; x < WIDTH; x++) if (row[x * 4 + 3] > 0) columns.push(x);
        return [columns[0], columns[columns.length - 1]];
    }

    function drag(type: ToolType, target: ToolContext, dx: number, event: MouseEvent): void {
        const tool = getTool(type);
        if (!tool) throw new Error(`no tool ${type}`);
        tool.onActivate(target);
        tool.onMouseDown({ x: 25, y: 25, pressure: 1 }, target, event);
        tool.onMouseMove({ x: 25 + dx, y: 25, pressure: 1 }, target, event);
        tool.onMouseUp({ x: 25 + dx, y: 25, pressure: 1 }, target, event);
        tool.onKeyDown({ key: 'Enter', preventDefault: () => {} } as KeyboardEvent, target);
    }

    it('moving places the square center on the left edge of the neighbour', () => {
        drag('move', neighbours(), 73, press);

        expect(redColumns()).toEqual([95, 104]);
    });

    it('with Ctrl the move follows the cursor', () => {
        drag('move', neighbours(), 73, withCtrl);

        expect(redColumns()).toEqual([93, 102]);
    });

    it('the transform frame is dragged by the content bounds, not by the layer frame', () => {
        drag('transform', neighbours(), 73, press);

        expect(redColumns()).toEqual([95, 104]);
    });
});

describe('cursor hover', () => {
    it('a hover point does not start drawing', () => {
        const point: BrushPoint = { x: 5, y: 5, pressure: 1 };
        getTool('brush')?.onHover(point, ctx, modifiers(false, false));

        expect(designerStore.state.isDrawing).toBe(false);
    });
});

describe('QuickShape', () => {
    const press = { button: 0, shiftKey: false, altKey: false } as MouseEvent;

    beforeEach(() => {
        vi.useFakeTimers();
        designerStore.setToolOptions({ ...getDefaultToolOptions(), size: 2 });
    });

    afterEach(() => {
        vi.useRealTimers();
        settingsStore.state.designer.quickShape = false;
    });

    /**
     * Pencil stroke with a bump in the middle; holding at the end turns it into a straight line
     * and the bump disappears from the layer.
     */
    function drawBumpyLine(hold: boolean): {
        alpha: (x: number, y: number) => number;
        saved: string[];
    } {
        const layer = designerStore.state.layers[0].canvas?.getContext('2d');
        const pencil = getTool('pencil');
        if (!layer || !pencil) throw new Error('no layer or pencil');
        const saved: string[] = [];
        const target: ToolContext = {
            ...ctx,
            activeLayerCtx: layer as unknown as CanvasRenderingContext2D,
            canvasApi: {
                saveHistoryState: (action: string) => saved.push(action)
            } as unknown as CanvasApi
        };
        const points: BrushPoint[] = [];
        for (let x = 20; x <= 220; x += 4) {
            points.push({ x, y: 100 + (Math.abs(x - 120) < 10 ? 8 : 0), pressure: 1 });
        }

        pencil.onMouseDown(points[0], target, press);
        for (const point of points.slice(1)) pencil.onMouseMove(point, target, press);
        if (hold) vi.advanceTimersByTime(600);
        pencil.onMouseUp(points[points.length - 1], target, press);

        const pixels = layer.getImageData(0, 0, WIDTH, HEIGHT).data;
        return { alpha: (x, y) => pixels[(y * WIDTH + x) * 4 + 3], saved };
    }

    it('a held stroke is laid down as an exact straight line in one history step', () => {
        settingsStore.state.designer.quickShape = true;
        const { alpha, saved } = drawBumpyLine(true);

        expect(alpha(120, 108)).toBe(0);
        expect(alpha(120, 100)).toBe(255);
        expect(saved).toEqual(['pencil']);
    });

    it('without the setting a hold does not change the stroke', () => {
        const { alpha } = drawBumpyLine(true);

        expect(alpha(120, 108)).toBe(255);
    });
});
