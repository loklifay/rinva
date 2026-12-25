import { describe, it, expect, afterEach } from 'vitest';
import type { PixelRect, SelectionData } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { paintStroke, setLiveStroke, withLiveStroke, type StrokeSpec } from './strokeComposite';

installFakeCanvas();

const SIZE = 8;
const ALL: PixelRect = { x: 0, y: 0, width: SIZE, height: SIZE };

function surface(fill?: string): OffscreenCanvasRenderingContext2D {
    const ctx = new OffscreenCanvas(SIZE, SIZE).getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    if (fill) {
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, SIZE, SIZE);
    }
    return ctx;
}

function spec(overrides: Partial<StrokeSpec> = {}): StrokeSpec {
    return {
        layerId: 'layer',
        surface: 'image',
        composite: 'source-over',
        maskLevel: 1,
        opacity: 1,
        selection: null,
        keepAlpha: false,
        ...overrides
    };
}

function alphaAt(ctx: OffscreenCanvasRenderingContext2D, x = 1, y = 1): number {
    return ctx.getImageData(x, y, 1, 1).data[3];
}

function pixelAt(ctx: OffscreenCanvasRenderingContext2D, x = 1, y = 1): number[] {
    return Array.from(ctx.getImageData(x, y, 1, 1).data);
}

describe('stroke compositing', () => {
    // Four overlapping 50% dabs are far denser than 30% on their own.
    it('opacity is the ceiling of the whole stroke, not of a single stamp', () => {
        const stroke = surface();
        stroke.globalAlpha = 0.5;
        stroke.fillStyle = '#ff0000';
        stroke.fillRect(0, 0, SIZE, SIZE);
        stroke.fillRect(0, 0, SIZE, SIZE);
        stroke.fillRect(0, 0, SIZE, SIZE);
        stroke.fillRect(0, 0, SIZE, SIZE);

        const layer = surface();
        paintStroke(layer, stroke.canvas, spec({ opacity: 0.3 }), SIZE, SIZE, ALL);

        expect(alphaAt(layer)).toBeLessThanOrEqual(Math.round(0.3 * 255));
        expect(alphaAt(layer)).toBeGreaterThan(Math.round(0.27 * 255));
    });

    it('the eraser erases instead of painting black', () => {
        const stroke = surface('#000000');
        const layer = surface('#ff0000');

        paintStroke(layer, stroke.canvas, spec({ composite: 'destination-out' }), SIZE, SIZE, ALL);

        expect(alphaAt(layer)).toBe(0);
    });

    it('a stroke does not leave the selection', () => {
        const selection: SelectionData = {
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 4, height: SIZE },
            feather: 0,
            antiAlias: false
        };
        const stroke = surface('#00ff00');
        const layer = surface();

        paintStroke(layer, stroke.canvas, spec({ selection }), SIZE, SIZE, ALL);

        expect(alphaAt(layer, 1, 1)).toBe(255);
        expect(alphaAt(layer, 6, 1)).toBe(0);
    });

    it('a stroke outside the flattened region is not applied', () => {
        const stroke = surface('#00ff00');
        const layer = surface();

        paintStroke(layer, stroke.canvas, spec(), SIZE, SIZE, { x: 0, y: 0, width: 2, height: 2 });

        expect(alphaAt(layer, 1, 1)).toBe(255);
        expect(alphaAt(layer, 4, 4)).toBe(0);
    });

    // Color replacement changes hue; a transparent spot has nothing to replace.
    it('a stroke with alpha lock adds no pixels', () => {
        const stroke = surface('#00ff00');
        const layer = surface();
        layer.fillStyle = '#ff0000';
        layer.fillRect(0, 0, 4, SIZE);

        paintStroke(layer, stroke.canvas, spec({ keepAlpha: true }), SIZE, SIZE, ALL);

        expect(alphaAt(layer, 1, 1)).toBe(255);
        expect(alphaAt(layer, 6, 1)).toBe(0);
    });

    it('a blend mode with alpha lock changes the color of translucent pixels, not their alpha', () => {
        const stroke = surface();
        stroke.globalAlpha = 0.5;
        stroke.fillStyle = '#000000';
        stroke.fillRect(0, 0, 4, SIZE);
        const layer = surface();
        layer.globalAlpha = 0.5;
        layer.fillStyle = '#ff0000';
        layer.fillRect(0, 0, SIZE, 4);

        paintStroke(
            layer,
            stroke.canvas,
            spec({ composite: 'multiply', keepAlpha: true }),
            SIZE,
            SIZE,
            ALL
        );

        expect(pixelAt(layer, 1, 1)).toEqual([127, 0, 0, 128]);
        expect(pixelAt(layer, 6, 1)).toEqual([255, 0, 0, 128]);
        expect(pixelAt(layer, 1, 6)).toEqual([0, 0, 0, 0]);
    });

    it('a ceiling map limits the stroke per pixel', () => {
        const stroke = surface('#ff0000');
        const map = surface('#000000');
        map.fillStyle = '#808080';
        map.fillRect(0, 0, 4, SIZE);
        map.fillStyle = '#ffffff';
        map.fillRect(4, 0, 4, SIZE);
        const layer = surface();

        paintStroke(layer, stroke.canvas, spec({ opacityMap: map }), SIZE, SIZE, ALL);

        expect(alphaAt(layer, 1, 1)).toBe(128);
        expect(alphaAt(layer, 6, 1)).toBe(255);
    });
});

describe('"Dissolve" stroke', () => {
    const SIDE = 64;
    const WHOLE: PixelRect = { x: 0, y: 0, width: SIDE, height: SIDE };

    function plane(fill?: string): OffscreenCanvasRenderingContext2D {
        const ctx = new OffscreenCanvas(SIDE, SIDE).getContext('2d');
        if (!ctx) throw new Error('fake canvas');
        if (fill) {
            ctx.fillStyle = fill;
            ctx.fillRect(0, 0, SIDE, SIDE);
        }
        return ctx;
    }

    function halfStroke(): OffscreenCanvasRenderingContext2D {
        const stroke = plane();
        stroke.globalAlpha = 0.5;
        stroke.fillStyle = '#ff0000';
        stroke.fillRect(0, 0, SIDE, SIDE);
        return stroke;
    }

    function colors(ctx: OffscreenCanvasRenderingContext2D): Record<string, number> {
        const data = ctx.getImageData(0, 0, SIDE, SIDE).data;
        const counts: Record<string, number> = {};
        for (let i = 0; i < data.length; i += 4) {
            const color = data.subarray(i, i + 4).join(',');
            counts[color] = (counts[color] ?? 0) + 1 / (SIDE * SIDE);
        }
        return counts;
    }

    const dissolve = (overrides: Partial<StrokeSpec> = {}) =>
        spec({ composite: 'dissolve', ...overrides });

    it('places opaque pixels with a share of density × opacity', () => {
        const layer = plane('#0000ff');

        paintStroke(layer, halfStroke().canvas, dissolve({ opacity: 0.6 }), SIDE, SIDE, WHOLE);

        const counts = colors(layer);
        expect(Object.keys(counts).sort()).toEqual(['0,0,255,255', '255,0,0,255']);
        expect(counts['255,0,0,255']).toBeCloseTo(0.3, 1);
    });

    it('with the transparency lock it adds no pixels to transparent areas', () => {
        const layer = plane();
        layer.fillStyle = '#0000ff';
        layer.fillRect(0, 0, SIDE / 2, SIDE);

        paintStroke(
            layer,
            plane('#ff0000').canvas,
            dissolve({ opacity: 0.5, keepAlpha: true }),
            SIDE,
            SIDE,
            WHOLE
        );

        expect(layer.getImageData(SIDE / 2, 0, SIDE / 2, SIDE).data.every((v) => v === 0)).toBe(
            true
        );
        expect(colors(layer)['255,0,0,255']).toBeCloseTo(0.25, 1);
    });

    // The preview is composited in two steps, like a partial composite of the touched area.
    it('a piecewise preview matches what is written to the layer', () => {
        const stroke = halfStroke();
        const spec = dissolve({ opacity: 0.8 });
        const base = plane('#0000ff');

        setLiveStroke(spec, stroke.canvas);
        withLiveStroke('layer', 'image', base.canvas, SIDE, SIDE, {
            x: 0,
            y: 0,
            width: SIDE,
            height: 20
        });
        const preview = withLiveStroke('layer', 'image', base.canvas, SIDE, SIDE, {
            x: 0,
            y: 20,
            width: SIDE,
            height: SIDE - 20
        });
        setLiveStroke(null, null);
        const previewCtx = plane();
        if (preview) previewCtx.drawImage(preview, 0, 0);

        paintStroke(base, stroke.canvas, spec, SIDE, SIDE, WHOLE);

        expect(previewCtx.getImageData(0, 0, SIDE, SIDE).data).toEqual(
            base.getImageData(0, 0, SIDE, SIDE).data
        );
    });
});

describe('history brush stroke', () => {
    /** Source is blue left and transparent right; the stroke covers the top half of a red layer. */
    function restoreScene(opacity = 1, keepAlpha = false) {
        const source = surface();
        source.fillStyle = '#0000ff';
        source.fillRect(0, 0, 4, SIZE);
        const stroke = surface();
        stroke.fillStyle = '#000000';
        stroke.fillRect(0, 0, SIZE, 4);
        const layer = surface('#ff0000');

        paintStroke(
            layer,
            stroke.canvas,
            spec({ restore: source.canvas, opacity, keepAlpha }),
            SIZE,
            SIZE,
            ALL
        );
        return layer;
    }

    it('restores source pixels under the stroke, including transparency', () => {
        const layer = restoreScene();

        expect(pixelAt(layer, 1, 1)).toEqual([0, 0, 255, 255]);
        expect(pixelAt(layer, 6, 1)).toEqual([0, 0, 0, 0]);
    });

    it('leaves the layer outside the stroke untouched', () => {
        const layer = restoreScene();

        expect(pixelAt(layer, 1, 6)).toEqual([255, 0, 0, 255]);
        expect(pixelAt(layer, 6, 6)).toEqual([255, 0, 0, 255]);
    });

    it('with alpha lock it restores color only', () => {
        const layer = restoreScene(1, true);

        expect(pixelAt(layer, 1, 1)).toEqual([0, 0, 255, 255]);
        expect(pixelAt(layer, 6, 1)).toEqual([255, 0, 0, 255]);
    });

    it('with partial opacity it blends the layer with the source', () => {
        const layer = restoreScene(0.5);

        expect(pixelAt(layer, 6, 1)).toEqual([255, 0, 0, 128]);
    });
});

describe('stroke on a layer mask', () => {
    it('black hides the layer', () => {
        const stroke = surface('#000000');
        const mask = surface('#ffffff');

        paintStroke(mask, stroke.canvas, spec({ surface: 'mask', maskLevel: 0 }), SIZE, SIZE, ALL);

        expect(alphaAt(mask)).toBe(0);
    });

    it('white reveals what is hidden', () => {
        const stroke = surface('#000000');
        const mask = surface();

        paintStroke(mask, stroke.canvas, spec({ surface: 'mask', maskLevel: 1 }), SIZE, SIZE, ALL);

        expect(pixelAt(mask)).toEqual([255, 255, 255, 255]);
    });

    it('gray moves the mask toward its own level', () => {
        const stroke = surface('#000000');
        const mask = surface('#ffffff');

        paintStroke(
            mask,
            stroke.canvas,
            spec({ surface: 'mask', maskLevel: 0.5 }),
            SIZE,
            SIZE,
            ALL
        );

        expect(alphaAt(mask)).toBeCloseTo(128, -1);
    });

    it('stroke opacity is the fraction of the way to the level', () => {
        const stroke = surface('#000000');
        const mask = surface('#ffffff');

        paintStroke(
            mask,
            stroke.canvas,
            spec({ surface: 'mask', maskLevel: 0, opacity: 0.25 }),
            SIZE,
            SIZE,
            ALL
        );

        expect(alphaAt(mask)).toBeCloseTo(191, -1);
    });
});

describe('live stroke in flattening', () => {
    const layerId = 'layer';

    afterEach(() => setLiveStroke(null, null));

    it('without a stroke flattening uses the layer itself', () => {
        const base = surface('#ff0000');

        expect(withLiveStroke(layerId, 'image', base.canvas, SIZE, SIZE, ALL)).toBe(base.canvas);
    });

    it('a stroke on another layer or on a mask is not mixed into the pixels', () => {
        const base = surface('#ff0000');
        setLiveStroke(spec({ layerId: 'other' }), surface('#000000').canvas);
        expect(withLiveStroke(layerId, 'image', base.canvas, SIZE, SIZE, ALL)).toBe(base.canvas);

        setLiveStroke(spec({ surface: 'mask' }), surface('#000000').canvas);
        expect(withLiveStroke(layerId, 'image', base.canvas, SIZE, SIZE, ALL)).toBe(base.canvas);
    });

    it('the preview matches what is written to the layer', () => {
        const base = surface('#ff0000');
        const stroke = surface();
        stroke.fillStyle = '#000000';
        stroke.fillRect(0, 0, 4, 4);
        const erase = spec({ composite: 'destination-out', opacity: 0.6 });

        setLiveStroke(erase, stroke.canvas);
        const preview = withLiveStroke(layerId, 'image', base.canvas, SIZE, SIZE, ALL);
        const previewCtx = surface();
        if (preview) previewCtx.drawImage(preview, 0, 0);

        paintStroke(base, stroke.canvas, erase, SIZE, SIZE, ALL);

        expect(previewCtx.getImageData(0, 0, SIZE, SIZE).data).toEqual(
            base.getImageData(0, 0, SIZE, SIZE).data
        );
    });
});
