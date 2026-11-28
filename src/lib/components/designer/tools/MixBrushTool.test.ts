import { describe, it, expect, beforeEach } from 'vitest';
import {
    getDefaultToolOptions,
    type BrushPoint,
    type CanvasApi,
    type PixelRect,
    type ToolOptions
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { setLiveStroke, withLiveStroke } from '../strokeComposite';
import type { ToolContext } from './BaseTool';
import { MixBrushTool } from './MixBrushTool';

// The mix brush recomputes pixels itself and the shared `paintStroke` moves them into the layer,
// so tests cover both the mixing and the result matching the preview.

installFakeCanvas();

const WIDTH = 64;
const HEIGHT = 32;

type Surface = OffscreenCanvasRenderingContext2D;

interface Scene {
    ctx: ToolContext;
    layer: Surface;
    marks: PixelRect[];
    steps: string[];
    /** Marks and steps interleaved; a mark must precede its step. */
    log: ('mark' | 'step')[];
}

function surface(fill?: string): Surface {
    const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    if (fill) {
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, WIDTH, HEIGHT);
    }
    return ctx;
}

function scene(layer: Surface, composite: Surface = layer): Scene {
    const marks: PixelRect[] = [];
    const steps: string[] = [];
    const log: Scene['log'] = [];
    const overlay = surface();
    const view = (target: Surface) => target as unknown as CanvasRenderingContext2D;
    return {
        layer,
        marks,
        steps,
        log,
        ctx: {
            mainCtx: view(composite),
            overlayCtx: view(overlay),
            chromeCtx: view(surface()),
            repaintChrome: () => {},
            refreshCursor: () => {},
            selectionCtx: view(surface()),
            samplingCtx: view(surface()),
            screenCtx: null,
            canvasWidth: WIDTH,
            canvasHeight: HEIGHT,
            canvasApi: {
                saveHistoryState: (action: string) => {
                    steps.push(action);
                    log.push('step');
                }
            } as unknown as CanvasApi,
            activeLayerCtx: layer,
            sampleCtx: () => composite,
            compositeToMain: () => {},
            clipToSelection: () => false,
            docToScreen: (x, y) => ({ sx: x, sy: y }),
            screenToDoc: (x, y) => ({ x, y }),
            markDirty: (rect) => {
                marks.push(rect);
                log.push('mark');
            },
            setLiveStroke: (spec) => setLiveStroke(spec, overlay.canvas),
            quickMaskCtx: null,
            commitQuickMask: () => {}
        }
    };
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function stroke(tool: MixBrushTool, target: Scene, from = 8, to = 56): void {
    tool.onMouseDown(point(from, 16), target.ctx);
    tool.onMouseMove(point((from + to) / 2, 16), target.ctx);
    tool.onMouseMove(point(to, 16), target.ctx);
    tool.onMouseUp(point(to, 16), target.ctx);
}

function pixelAt(target: Surface, x: number, y = 16): number[] {
    return Array.from(target.getImageData(x, y, 1, 1).data);
}

function options(overrides: Partial<ToolOptions>): void {
    designerStore.setToolOptions({
        ...getDefaultToolOptions(),
        size: 12,
        hardness: 100,
        flow: 100,
        ...overrides
    });
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setForegroundColor('#0000ff');
});

describe('mixer brush', () => {
    it('a dry brush lays down pure color', () => {
        options({ mixWetness: 0 });
        const target = scene(surface('#ff0000'));

        stroke(new MixBrushTool(), target);

        expect(pixelAt(target.layer, 32)).toEqual([0, 0, 255, 255]);
        expect(pixelAt(target.layer, 32, 2)).toEqual([255, 0, 0, 255]);
    });

    it('a wet brush with full mix picks up the underlying color', () => {
        options({ mixWetness: 100, mixBlend: 100 });
        const target = scene(surface('#ff0000'));

        stroke(new MixBrushTool(), target);

        expect(pixelAt(target.layer, 32)).toEqual([255, 0, 0, 255]);
    });

    /// A drag also picks up the brush's own paint, so the ratio shows only on a click (one dab).
    it('a click with half mix lays down the midpoint color', () => {
        options({ mixWetness: 100, mixBlend: 50 });
        const target = scene(surface('#ff0000'));
        const tool = new MixBrushTool();

        tool.onMouseDown(point(32, 16), target.ctx);
        tool.onMouseUp(point(32, 16), target.ctx);

        expect(pixelAt(target.layer, 32)).toEqual([128, 0, 128, 255]);
    });

    /// A brush cleaned after each stroke and not loaded carries no color; it only drags red into
    /// white.
    it('a clean brush without loading only smears', () => {
        options({ mixWetness: 100, mixBlend: 100, mixLoadAfter: false, mixCleanAfter: true });
        const tool = new MixBrushTool();
        stroke(tool, scene(surface('#ffffff')));
        const layer = surface('#ffffff');
        layer.fillStyle = '#ff0000';
        layer.fillRect(0, 0, 24, HEIGHT);
        const target = scene(layer);

        stroke(tool, target, 12, 48);

        const smeared = pixelAt(target.layer, 30);
        expect(smeared[0]).toBe(255);
        expect(smeared[1]).toBeLessThan(255);
        expect(smeared[1]).toBe(smeared[2]);
    });

    it('with samples from all layers it picks up the flattened image', () => {
        options({ mixWetness: 100, mixBlend: 100, sampleAllLayers: true });
        const target = scene(surface('#ff0000'), surface('#00ff00'));

        stroke(new MixBrushTool(), target);

        expect(pixelAt(target.layer, 32)).toEqual([0, 255, 0, 255]);
    });

    it('the same stroke on the same layer produces the same pixels', () => {
        options({ mixWetness: 60, mixBlend: 40, mixLoad: 30, hardness: 40 });
        const first = scene(surface('#ff8000'));
        const second = scene(surface('#ff8000'));

        stroke(new MixBrushTool(), first);
        stroke(new MixBrushTool(), second);

        expect(first.layer.getImageData(0, 0, WIDTH, HEIGHT).data).toEqual(
            second.layer.getImageData(0, 0, WIDTH, HEIGHT).data
        );
    });

    it('the live preview matches the final result', () => {
        options({ mixWetness: 60, mixBlend: 40, hardness: 40 });
        const target = scene(surface('#ff8000'));
        const tool = new MixBrushTool();
        const layerId = designerStore.getActiveLayer()?.id ?? '';
        const all = { x: 0, y: 0, width: WIDTH, height: HEIGHT };

        tool.onMouseDown(point(8, 16), target.ctx);
        tool.onMouseMove(point(56, 16), target.ctx);
        const preview = withLiveStroke(layerId, 'image', target.layer.canvas, WIDTH, HEIGHT, all);
        const shown = (preview as OffscreenCanvas)
            .getContext('2d')
            ?.getImageData(0, 0, WIDTH, HEIGHT);
        tool.onMouseUp(point(56, 16), target.ctx);

        const untouched = surface('#ff8000').getImageData(0, 0, WIDTH, HEIGHT).data;
        expect(shown?.data).not.toEqual(untouched);
        expect(shown?.data).toEqual(target.layer.getImageData(0, 0, WIDTH, HEIGHT).data);
    });

    it('a stroke is one history step, and the touched area is marked before it', () => {
        options({ mixWetness: 0 });
        const target = scene(surface('#ff0000'));

        stroke(new MixBrushTool(), target);

        expect(target.steps).toEqual(['mixBrush']);
        expect(target.log.at(-1)).toBe('step');
        expect(target.log.slice(0, -1).every((entry) => entry === 'mark')).toBe(true);
        const covered = target.marks.some(
            (rect) =>
                rect.x <= 2 &&
                rect.x + rect.width >= 62 &&
                rect.y <= 10 &&
                rect.y + rect.height >= 22
        );
        expect(covered).toBe(true);
    });
});
