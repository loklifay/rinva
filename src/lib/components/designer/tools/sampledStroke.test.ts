import { describe, it, expect, beforeEach } from 'vitest';
import {
    getDefaultToolOptions,
    type BrushPoint,
    type CanvasApi,
    type ToolOptions
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { setLiveStroke } from '../strokeComposite';
import type { ToolContext } from './BaseTool';
import { HealingBrushTool } from './HealingBrushTool';
import { PatchTool } from './PatchTool';

// The healing brush and patch share stroke start and end (`SampledStrokeTool`) but pick samples
// differently; the patch keeps its sample past the stroke only in aligned mode.

installFakeCanvas();

const WIDTH = 96;
const HEIGHT = 64;

type Surface = OffscreenCanvasRenderingContext2D;

function surface(fill: string): Surface {
    const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    return ctx;
}

function shaded(shade: (x: number, y: number) => number): Surface {
    const ctx = surface('#000000');
    const image = ctx.createImageData(WIDTH, HEIGHT);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const value = shade(x, y);
            image.data.set([value, value, value, 255], (y * WIDTH + x) * 4);
        }
    }
    ctx.putImageData(image, 0, 0);
    return ctx;
}

function scene(shade: (x: number, y: number) => number = () => 128): {
    ctx: ToolContext;
    steps: string[];
    layer: Surface;
} {
    const steps: string[] = [];
    const layer = shaded(shade);
    const overlay = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as Surface;
    const view = (target: Surface) => target as unknown as CanvasRenderingContext2D;
    return {
        steps,
        layer,
        ctx: {
            mainCtx: view(layer),
            overlayCtx: view(overlay),
            chromeCtx: view(surface('#000000')),
            repaintChrome: () => {},
            refreshCursor: () => {},
            selectionCtx: view(surface('#000000')),
            samplingCtx: view(surface('#000000')),
            screenCtx: null,
            canvasWidth: WIDTH,
            canvasHeight: HEIGHT,
            canvasApi: {
                saveHistoryState: (action: string) => steps.push(action)
            } as unknown as CanvasApi,
            activeLayerCtx: layer,
            sampleCtx: () => layer,
            compositeToMain: () => {},
            clipToSelection: () => false,
            docToScreen: (x, y) => ({ sx: x, sy: y }),
            screenToDoc: (x, y) => ({ x, y }),
            markDirty: () => {},
            setLiveStroke: (spec) => setLiveStroke(spec, overlay.canvas),
            quickMaskCtx: null,
            commitQuickMask: () => {}
        }
    };
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

const PLAIN = { altKey: false } as MouseEvent;
const ALT = { altKey: true } as MouseEvent;

function options(overrides: Partial<ToolOptions> = {}): void {
    designerStore.setToolOptions({ ...getDefaultToolOptions(), size: 6, ...overrides });
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    options();
});

describe('stroke over a layer snapshot', () => {
    it('the healing brush is recorded as one history step', () => {
        const { ctx, steps } = scene();
        const tool = new HealingBrushTool();

        tool.onMouseDown(point(20, 16), ctx);
        tool.onMouseMove(point(32, 16), ctx);
        tool.onMouseMove(point(44, 16), ctx);
        tool.onMouseUp(point(44, 16), ctx);

        expect(steps).toEqual(['healingBrush']);
        expect(designerStore.state.isDrawing).toBe(false);
    });

    it('switching tools mid-stroke records and closes it', () => {
        const { ctx, steps } = scene();
        const tool = new HealingBrushTool();

        tool.onMouseDown(point(20, 16), ctx);
        tool.onDeactivate(ctx);
        tool.onMouseMove(point(40, 16), ctx);

        expect(steps).toEqual(['healingBrush']);
        expect(designerStore.state.isDrawing).toBe(false);
    });

    it('an Alt-click with the patch tool picks a sample and does not start a stroke', () => {
        const { ctx, steps } = scene();
        const tool = new PatchTool();

        tool.onMouseDown(point(10, 10), ctx, ALT);
        tool.onMouseUp(point(10, 10), ctx);

        expect(designerStore.state.toolOptions.stampSource).toEqual(point(10, 10));
        expect(designerStore.state.isDrawing).toBe(false);
        expect(steps).toEqual([]);
    });

    it('the patch tool without a sample does not start a stroke', () => {
        const { ctx, steps } = scene();
        const tool = new PatchTool();

        tool.onMouseDown(point(30, 16), ctx, PLAIN);
        tool.onMouseUp(point(30, 16), ctx);

        expect(designerStore.state.isDrawing).toBe(false);
        expect(steps).toEqual([]);
    });

    it('in aligned mode the sample offset survives the stroke, without it it does not', () => {
        for (const stampAligned of [true, false]) {
            options({ stampAligned });
            const { ctx, steps } = scene();
            const tool = new PatchTool();
            tool.onMouseDown(point(10, 10), ctx, ALT);

            tool.onMouseDown(point(30, 16), ctx, PLAIN);
            tool.onMouseUp(point(30, 16), ctx);

            expect(steps, `aligned: ${stampAligned}`).toEqual(['patch']);
            expect(tool.cursorSource(point(40, 20)), `aligned: ${stampAligned}`).toEqual(
                stampAligned ? { x: 20, y: 14 } : point(10, 10)
            );
        }
    });
});

/** Harmonic lighting: gradient-domain transfer reproduces it, mean-color matching does not. */
function light(x: number, y: number): number {
    return 128 + 0.07 * (x - 48) * (y - 32);
}

/** Stripes with period 4; shifting the source by a multiple of 4 does not disturb them. */
function stripes(x: number): number {
    return x % 4 < 2 ? 8 : -8;
}

/** Black spot entirely under the opaque middle of a size-16 soft brush. */
function blotted(shade: (x: number, y: number) => number) {
    return (x: number, y: number) => (Math.hypot(x - 52, y - 32) <= 3 ? 0 : shade(x, y));
}

function worstError(layer: Surface, truth: (x: number, y: number) => number): number {
    const data = layer.getImageData(0, 0, WIDTH, HEIGHT).data;
    let worst = 0;
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            worst = Math.max(worst, Math.abs(data[(y * WIDTH + x) * 4] - truth(x, y)));
        }
    }
    return worst;
}

describe('blending into the surroundings', () => {
    it('a patch from different lighting blends in without a step and keeps the source texture', () => {
        const textured = (x: number, y: number) => light(x, y) + stripes(x);
        const { ctx, layer } = scene(blotted(textured));
        options({ size: 16 });
        const tool = new PatchTool();
        tool.onMouseDown(point(20, 32), ctx, ALT);

        tool.onMouseDown(point(44, 32), ctx, PLAIN);
        tool.onMouseMove(point(60, 32), ctx);
        tool.onMouseUp(point(60, 32), ctx);

        expect(worstError(layer, textured)).toBeLessThanOrEqual(2);
    });

    it('the healing brush on a gradient leaves no step', () => {
        const { ctx, layer } = scene(blotted(light));
        options({ size: 16 });
        const tool = new HealingBrushTool();

        tool.onMouseDown(point(48, 32), ctx);
        tool.onMouseMove(point(56, 32), ctx);
        tool.onMouseUp(point(56, 32), ctx);

        expect(worstError(layer, light)).toBeLessThanOrEqual(2);
    });

    it('on a flat area the healing brush reproduces exactly the surroundings', () => {
        const { ctx, layer } = scene(blotted(() => 128));
        options({ size: 16 });
        const tool = new HealingBrushTool();

        tool.onMouseDown(point(48, 32), ctx);
        tool.onMouseMove(point(56, 32), ctx);
        tool.onMouseUp(point(56, 32), ctx);

        expect(worstError(layer, () => 128)).toBeLessThanOrEqual(1);
    });
});
