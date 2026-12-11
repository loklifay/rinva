import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
    BrushPoint,
    CanvasApi,
    HistoryActionOptions,
    PixelRect,
    SymmetryMode,
    ToolType
} from '#lib/types/designer.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import { defaultBrushDynamics } from '../brushDynamics';
import { TOOL_DEFS } from '../toolDefs';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { ToolContext } from './BaseTool';
import { setLiveStroke, withLiveStroke, type StrokeSurface } from '../strokeComposite';
import { getTool } from './index';

// The history step diff is built from the union of marks, so a rectangle that misses painted
// pixels leaves undo with foreign pixels. These tests check the stroke geometry each tool reports.

// Without a dictionary `svelte-i18n` refuses to format the new path name.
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

interface Recorder {
    ctx: ToolContext;
    marks: { rect: PixelRect; surface: StrokeSurface }[];
    steps: string[];
    /**
     * Marks and pixel-changing steps interleaved; a step with empty `layerIds` touches no pixels
     * (a shape creates a vector layer).
     */
    log: ('mark' | 'step')[];
}

function recorder(): Recorder {
    const marks: Recorder['marks'] = [];
    const steps: string[] = [];
    const log: Recorder['log'] = [];

    const surface = () =>
        new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d') as unknown as CanvasRenderingContext2D;
    const mainCtx = surface();
    const layerCtx = surface();

    // The rest of the canvas API is a Proxy stub so new tool calls do not break the test.
    const canvasApi = new Proxy(
        {
            saveHistoryState: (action: string, options?: HistoryActionOptions) => {
                steps.push(action);
                if (options?.layerIds?.length !== 0) log.push('step');
            }
        },
        {
            get: (target, property) =>
                property in target ? Reflect.get(target, property) : () => undefined
        }
    ) as unknown as CanvasApi;

    return {
        marks,
        steps,
        log,
        ctx: {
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
            canvasApi,
            activeLayerCtx: layerCtx,
            sampleCtx: () => mainCtx,
            compositeToMain: () => {},
            clipToSelection: () => false,
            docToScreen: (x, y) => ({ sx: x, sy: y }),
            screenToDoc: (x, y) => ({ x, y }),
            markDirty: (rect, surfaceKind) => {
                marks.push({ rect, surface: surfaceKind ?? 'image' });
                log.push('mark');
            },
            setLiveStroke: () => {},
            quickMaskCtx: null,
            commitQuickMask: () => {}
        }
    };
}

function point(x: number, y: number, pressure = 1): BrushPoint {
    return { x, y, pressure };
}

function mouse(): MouseEvent {
    return { shiftKey: false, altKey: false, ctrlKey: false, button: 0 } as MouseEvent;
}

/** Corner-to-corner stroke: press point, two intermediate points and release. */
function stroke(type: ToolType, target: Recorder, pressure = 1): void {
    const tool = getTool(type);
    if (!tool) return;
    const event = mouse();
    tool.onMouseDown(point(40, 30, pressure), target.ctx, event);
    tool.onMouseMove(point(80, 60, pressure), target.ctx, event);
    tool.onMouseMove(point(120, 90, pressure), target.ctx, event);
    tool.onMouseUp(point(120, 90, pressure), target.ctx, event);
}

function union(marks: Recorder['marks']): PixelRect | null {
    if (marks.length === 0) return null;
    const left = Math.min(...marks.map((mark) => mark.rect.x));
    const top = Math.min(...marks.map((mark) => mark.rect.y));
    const right = Math.max(...marks.map((mark) => mark.rect.x + mark.rect.width));
    const bottom = Math.max(...marks.map((mark) => mark.rect.y + mark.rect.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setToolOptions({
        size: 20,
        hardness: 100,
        opacity: 100,
        flow: 100,
        brushDynamics: defaultBrushDynamics()
    });
});

describe('edit bounds of every tool', () => {
    it.each(TOOL_TYPES)('"%s" survives a whole stroke', (type) => {
        const target = recorder();

        expect(() => stroke(type, target)).not.toThrow();
    });

    /// A degenerate rectangle covers no pixel, which would make the history step empty and undo
    /// silently lose the stroke.
    it.each(TOOL_TYPES)('"%s" reports only meaningful rectangles', (type) => {
        const target = recorder();
        stroke(type, target);

        for (const { rect } of target.marks) {
            expect(Number.isFinite(rect.x)).toBe(true);
            expect(Number.isFinite(rect.y)).toBe(true);
            expect(rect.width).toBeGreaterThan(0);
            expect(rect.height).toBeGreaterThan(0);
            // A rectangle entirely outside the frame is a coordinate-system miss, not an edge edit.
            expect(rect.x).toBeLessThan(WIDTH);
            expect(rect.y).toBeLessThan(HEIGHT);
            expect(rect.x + rect.width).toBeGreaterThan(0);
            expect(rect.y + rect.height).toBeGreaterThan(0);
        }
    });

    /// The "before" side is captured at the step's first mark; a mark after the edit would capture
    /// already changed pixels and undo would restore the same ones.
    it.each(TOOL_TYPES)('"%s" marks the area before it records a history step', (type) => {
        const target = recorder();
        stroke(type, target);

        const firstStep = target.log.indexOf('step');
        if (firstStep === -1) return;
        expect(target.log.slice(0, firstStep)).toContain('mark');
    });

    /// An unfinished stroke keeps the document in the drawing state, where undo and tool switches
    /// do not work.
    it.each(TOOL_TYPES)('"%s" does not leave the document in the drawing state', (type) => {
        const target = recorder();
        stroke(type, target);

        expect(designerStore.state.isDrawing).toBe(false);
    });
});

describe('quick mask', () => {
    /** Canvas with a quick mask: coverage goes to its own surface, not the layer. */
    function quickMaskRecorder(): { target: Recorder; commits: string[]; coverage: () => number } {
        const target = recorder();
        const commits: string[] = [];
        const surface = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
        if (!surface) throw new Error('no context');
        surface.fillStyle = '#ffffff';
        surface.fillRect(0, 0, WIDTH, HEIGHT);
        target.ctx.quickMaskCtx = surface;
        target.ctx.commitQuickMask = (action) => commits.push(action);
        designerStore.setQuickMask(true);
        return {
            target,
            commits,
            coverage: () => surface.getImageData(100, 80, 1, 1).data[3]
        };
    }

    afterEach(() => designerStore.setQuickMask(false));

    /// The film is a selection, not layer pixels: a stroke on it writes no pixel step and touches
    /// neither the layer nor its mask, even on a locked layer.
    it.each<ToolType>(['brush', 'pencil', 'eraser', 'gradient'])(
        '"%s" paints on the film and leaves the layer alone',
        (type) => {
            const { target, commits } = quickMaskRecorder();
            designerStore.setLayerLocked(designerStore.state.activeLayerId ?? '', true);

            stroke(type, target);

            expect(commits).toEqual([type === 'gradient' ? 'gradient' : 'maskPaint']);
            expect(target.steps).toEqual([]);
            expect(target.marks.every((mark) => mark.surface === 'quickMask')).toBe(true);
        }
    );

    it('a black gradient adds film, a white one removes it', () => {
        designerStore.setForegroundColor('#000000');
        designerStore.setToolOptions({ gradientTransparent: true, gradientReverse: false });
        const black = quickMaskRecorder();
        stroke('gradient', black.target);
        expect(black.coverage()).toBeLessThan(255);

        designerStore.setForegroundColor('#ffffff');
        const white = quickMaskRecorder();
        white.target.ctx.quickMaskCtx?.clearRect(0, 0, WIDTH, HEIGHT);
        stroke('gradient', white.target);
        expect(white.coverage()).toBeGreaterThan(0);
    });
});

describe('stroke geometry of brushes', () => {
    /** Tools that stamp dabs along the pointer path. */
    const BRUSHES: ToolType[] = ['brush', 'pencil', 'eraser', 'color-replace', 'mix-brush'];

    it.each(BRUSHES)('"%s" covers the path with a margin of the brush radius', (type) => {
        const target = recorder();
        designerStore.setToolOptions({ size: 20 });

        stroke(type, target);

        const rect = union(target.marks);
        expect(rect).not.toBeNull();
        if (!rect) return;
        // The path runs from (40, 30) to (120, 90); the brush radius is ten pixels.
        expect(rect.x).toBeLessThanOrEqual(40 - 10);
        expect(rect.y).toBeLessThanOrEqual(30 - 10);
        expect(rect.x + rect.width).toBeGreaterThanOrEqual(120 + 10);
        expect(rect.y + rect.height).toBeGreaterThanOrEqual(90 + 10);
    });

    /// A larger brush touches more, so the rectangle must grow with it or undo leaves a fringe.
    it('the rectangle grows with the brush size', () => {
        const small = recorder();
        designerStore.setToolOptions({ size: 10 });
        stroke('brush', small);

        const large = recorder();
        designerStore.setToolOptions({ size: 60 });
        stroke('brush', large);

        const smallRect = union(small.marks);
        const largeRect = union(large.marks);
        expect(smallRect).not.toBeNull();
        expect(largeRect).not.toBeNull();
        if (!smallRect || !largeRect) return;
        expect(largeRect.width).toBeGreaterThan(smallRect.width);
        expect(largeRect.height).toBeGreaterThan(smallRect.height);
    });

    it.each(BRUSHES)('"%s" shrinks the dab by pen pressure', (type) => {
        designerStore.setToolOptions({ size: 40, brushDynamics: defaultBrushDynamics() });
        const full = recorder();
        stroke(type, full);
        const light = recorder();
        stroke(type, light, 0.25);

        const fullRect = union(full.marks);
        const lightRect = union(light.marks);
        expect(fullRect).not.toBeNull();
        expect(lightRect).not.toBeNull();
        if (!fullRect || !lightRect) return;
        expect(lightRect.width).toBeLessThan(fullRect.width);
    });

    /// Without a Pressure to Size link a light pen touch draws a full-size dab; the rectangle
    /// must match.
    it.each(BRUSHES)('"%s" without "Pressure → size" does not depend on pressure', (type) => {
        designerStore.setToolOptions({ size: 40, brushDynamics: [] });
        const full = recorder();
        stroke(type, full);
        const light = recorder();
        stroke(type, light, 0.25);

        expect(union(light.marks)).toEqual(union(full.marks));
    });
});

describe('symmetric drawing', () => {
    const MIRRORED: ToolType[] = ['brush', 'pencil', 'eraser'];

    afterEach(() => {
        designerStore.setToolOptions({ symmetry: 'off' });
    });

    /**
     * Path (40, 30) → (120, 90) with radius 10 mirrored across the axes of a 300 × 200 canvas: the
     * vertical axis maps it to x 180…260, the horizontal axis to y 110…170.
     */
    const COVERED: Record<Exclude<SymmetryMode, 'off'>, PixelRect> = {
        vertical: { x: 30, y: 20, width: 240, height: 80 },
        horizontal: { x: 30, y: 20, width: 100, height: 160 },
        both: { x: 30, y: 20, width: 240, height: 160 }
    };

    /// Mirrored dabs land in the same history step; without a mark covering them, undo would leave
    /// the mirrored half of the stroke.
    describe.each(MIRRORED)('«%s»', (type) => {
        it.each(Object.keys(COVERED) as (keyof typeof COVERED)[])(
            'also marks the mirrored dabs in "%s" mode',
            (mode) => {
                designerStore.setToolOptions({ symmetry: mode });
                const target = recorder();

                stroke(type, target);

                const rect = union(target.marks);
                const covered = COVERED[mode];
                expect(rect).not.toBeNull();
                if (!rect) return;
                expect(rect.x).toBeLessThanOrEqual(covered.x);
                expect(rect.y).toBeLessThanOrEqual(covered.y);
                expect(rect.x + rect.width).toBeGreaterThanOrEqual(covered.x + covered.width);
                expect(rect.y + rect.height).toBeGreaterThanOrEqual(covered.y + covered.height);
            }
        );
    });
});

describe('seamless tiling', () => {
    afterEach(() => {
        if (designerStore.state.wrapAround) designerStore.toggleWrapAround();
    });

    /** Stroke along the right edge: a radius-10 brush extends five pixels past x = 300. */
    function edgeStroke(type: ToolType, target: Recorder): void {
        const tool = getTool(type);
        if (!tool) return;
        const event = mouse();
        tool.onMouseDown(point(295, 90), target.ctx, event);
        tool.onMouseMove(point(295, 100), target.ctx, event);
        tool.onMouseMove(point(295, 110), target.ctx, event);
        tool.onMouseUp(point(295, 110), target.ctx, event);
    }

    function layerOf(target: Recorder): OffscreenCanvasRenderingContext2D {
        const layer = target.ctx.activeLayerCtx;
        if (!layer) throw new Error('no layer context');
        return layer as OffscreenCanvasRenderingContext2D;
    }

    function alphaAt(target: Recorder, x: number, y: number): number {
        return layerOf(target).getImageData(x, y, 1, 1).data[3];
    }

    /// The history step follows the marks; a dab part wrapped to the left edge without a mark
    /// would stay on the layer after undo.
    it.each<ToolType>(['brush', 'pencil', 'eraser', 'stamp', 'blur', 'dodge', 'sponge', 'smudge'])(
        '"%s" marks both parts of a dab at the edge',
        (type) => {
            designerStore.toggleWrapAround();
            designerStore.setStampSource({ x: 150, y: 100 });
            const target = recorder();

            edgeStroke(type, target);

            const rects = target.marks.map((mark) => mark.rect);
            expect(rects.some((rect) => rect.x <= 0 && rect.x + rect.width >= 5)).toBe(true);
            expect(rects.some((rect) => rect.x <= 285 && rect.x + rect.width >= WIDTH)).toBe(true);
            expect(target.steps).toHaveLength(1);
        }
    );

    /// Pixels are checked only for raster-dab tools; the fake canvas does not rasterize arcs.
    it.each<ToolType>(['pencil', 'stamp'])(
        '"%s" places the dab on both sides of the edge',
        (type) => {
            designerStore.toggleWrapAround();
            designerStore.setStampSource({ x: 150, y: 100 });
            const target = recorder();
            layerOf(target).fillStyle = '#ff0000';
            layerOf(target).fillRect(120, 60, 60, 80);

            edgeStroke(type, target);

            expect(alphaAt(target, 297, 100)).toBeGreaterThan(0);
            expect(alphaAt(target, 2, 100)).toBeGreaterThan(0);
            expect(alphaAt(target, 150, 20)).toBe(0);
        }
    );

    it('without tiling the dab beyond the edge is not wrapped around', () => {
        const target = recorder();

        edgeStroke('pencil', target);

        expect(alphaAt(target, 297, 100)).toBeGreaterThan(0);
        expect(alphaAt(target, 2, 100)).toBe(0);
        expect(target.marks.every((mark) => mark.rect.x > 200)).toBe(true);
    });

    /// What is visible during the stroke must match what lands in the layer, wrapped part included.
    it('the live preview matches the final result', () => {
        designerStore.toggleWrapAround();
        const target = recorder();
        const layer = layerOf(target);
        target.ctx.setLiveStroke = (spec) => setLiveStroke(spec, target.ctx.overlayCtx.canvas);
        const all = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        const layerId = designerStore.state.activeLayerId ?? '';
        const tool = getTool('pencil');
        const event = mouse();

        tool?.onMouseDown(point(295, 90), target.ctx, event);
        tool?.onMouseMove(point(295, 110), target.ctx, event);
        const live = withLiveStroke(layerId, 'image', layer.canvas, WIDTH, HEIGHT, all);
        const preview = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
        if (!preview || !live) throw new Error('no preview');
        preview.drawImage(live, 0, 0);
        tool?.onMouseUp(point(295, 110), target.ctx, event);

        expect(preview.getImageData(0, 0, 10, HEIGHT).data.some((value) => value > 0)).toBe(true);
        expect(layer.getImageData(0, 0, WIDTH, HEIGHT).data).toEqual(
            preview.getImageData(0, 0, WIDTH, HEIGHT).data
        );
    });
});

describe('reading the layer under the brush', () => {
    /// A full-layer snapshot at 24 MP is 96 MB per button press. Brushes that recompute pixels read
    /// the layer in tiles under the brush, so a stroke in a corner need not touch the rest.
    it.each<ToolType>(['patch', 'healing-brush', 'blur', 'smudge', 'sponge', 'dodge'])(
        '"%s" does not read the whole layer',
        (type) => {
            const target = recorder();
            designerStore.setStampSource({ x: 60, y: 50 });
            const layerCtx = target.ctx.activeLayerCtx;
            if (!layerCtx) throw new Error('no layer context');
            const read = vi.spyOn(layerCtx, 'getImageData');

            stroke(type, target);

            const pixels = read.mock.calls.reduce((sum, [, , width, height]) => {
                return sum + width * height;
            }, 0);
            expect(pixels).toBeGreaterThan(0);
            expect(pixels).toBeLessThan(WIDTH * HEIGHT);
        }
    );
});

describe('liquify', () => {
    /// Liquify writes a tile-read work copy into the layer; a stroke that reached only the overlay
    /// would vanish on release.
    it('the displacement reaches the layer pixels', () => {
        const target = recorder();
        const layer = target.ctx.activeLayerCtx;
        if (!layer) throw new Error('no layer context');
        layer.fillStyle = '#ffffff';
        layer.fillRect(0, 0, WIDTH / 2, HEIGHT);
        const before = layer.getImageData(0, 0, WIDTH, HEIGHT).data.slice();
        designerStore.setToolOptions({ size: 60, liquifyMode: 'push', liquifyStrength: 100 });

        const tool = getTool('liquify');
        tool?.onMouseDown(point(130, 100), target.ctx, mouse());
        tool?.onMouseMove(point(150, 100), target.ctx, mouse());
        tool?.onMouseMove(point(170, 100), target.ctx, mouse());
        tool?.onMouseUp(point(170, 100), target.ctx, mouse());

        const after = layer.getImageData(0, 0, WIDTH, HEIGHT).data;
        expect(after).not.toEqual(before);
        expect(target.steps).toHaveLength(1);
    });
});

describe('tools that edit away from the pointer path', () => {
    function paintLayer(target: Recorder, rect: PixelRect): void {
        const layer = target.ctx.activeLayerCtx;
        if (!layer) throw new Error('no layer context');
        layer.fillStyle = '#ff0000';
        layer.fillRect(rect.x, rect.y, rect.width, rect.height);
    }

    it('"transform" marks the whole frame', () => {
        const target = recorder();
        paintLayer(target, { x: 40, y: 30, width: 100, height: 80 });
        const tool = getTool('transform');
        if (!tool) throw new Error('no transform tool');
        tool.onActivate(target.ctx);

        stroke('transform', target);
        const rect = union(target.marks);
        tool.onDeactivate(target.ctx);

        expect(rect).toEqual({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
    });

    it('"magic-eraser" marks the erased area outside the pointer path', () => {
        const target = recorder();
        const painted = { x: 200, y: 120, width: 60, height: 50 };
        paintLayer(target, painted);

        stroke('magic-eraser', target);

        expect(union(target.marks)).toEqual(painted);
        expect(target.steps).toEqual(['magicEraser']);
    });
});
