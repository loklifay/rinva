import { describe, it, expect, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { getDefaultToolOptions, type Layer } from '#lib/types/designer.js';
import { compositeLayers, mergeDownPixels } from './canvasCompositor';
import { installFakeCanvas } from './history/fakeCanvas';
import { hitsVector, layerPixels, multiplyAffine, translation, vectorBounds } from './vectorLayers';
import { newShape, newText } from './vectorOptions';

// A vector layer has no pixels: compositing draws it from parameters and rasterizing draws the
// same picture on a new canvas. If they diverged, rasterizing would change the image.

installFakeCanvas();

const WIDTH = 16;
const HEIGHT = 16;

/** Gray 6×6 square at (4, 4); the canvas fake fills only rectangles. */
function addSquare(): string {
    const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false };
    designerStore.addVectorLayer('Square', {
        kind: 'shape',
        shape: newShape('rectangle', options, '#808080', { x: 4, y: 4, width: 6, height: 6 })
    });
    return designerStore.state.activeLayerId!;
}

function layer(id: string): Layer {
    return designerStore.state.layers.find((item) => item.id === id)!;
}

function composite(): Uint8ClampedArray {
    const target = new OffscreenCanvas(WIDTH, HEIGHT);
    const ctx = target.getContext('2d') as unknown as OffscreenCanvasRenderingContext2D;
    compositeLayers(ctx, WIDTH, HEIGHT);
    return ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
}

function red(pixels: Uint8ClampedArray, x: number, y: number): number {
    return pixels[(y * WIDTH + x) * 4];
}

beforeEach(() => {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
});

describe('vector layer in flattening', () => {
    it('is drawn from its parameters, without its own canvas', () => {
        const id = addSquare();
        const pixels = composite();

        expect(layer(id).canvas).toBeNull();
        expect(red(pixels, 5, 5)).toBe(0x80);
        expect(red(pixels, 1, 1)).toBe(0);
    });

    it('a rasterized layer flattens to the same pixels', () => {
        const id = addSquare();
        const before = composite();

        designerStore.rasterizeLayer(id);

        expect(layer(id)).toMatchObject({ kind: 'raster', shape: null, text: null });
        expect(layer(id).canvas).not.toBeNull();
        expect(composite()).toEqual(before);
    });

    it('editing parameters redraws the layer', () => {
        const id = addSquare();
        composite();

        designerStore.setLayerShape(id, { ...layer(id).shape!, fill: '#404040' });

        expect(red(composite(), 5, 5)).toBe(0x40);
    });

    // The raster redraws when the parameter reference changes, so a property edit must keep it.
    it('editing a layer property keeps the reference to its parameters', () => {
        const id = addSquare();
        const shape = layer(id).shape;

        designerStore.setLayerOpacity(id, 50);
        designerStore.setLayerBlendMode(id, 'multiply');

        expect(layer(id).shape).toBe(shape);
    });

    it('merging down bakes the shape into the layer below', () => {
        const id = addSquare();
        const before = composite();
        const [background, square] = designerStore.state.layers;

        designerStore.mergeLayerDown(id, mergeDownPixels(background, square, WIDTH, HEIGHT)!);

        expect(designerStore.state.layers.map((item) => item.id)).toEqual([background.id]);
        expect(composite()).toEqual(before);
    });
});

describe('vector layer raster', () => {
    const DOCUMENT_WIDTH = 6000;
    const DOCUMENT_HEIGHT = 4000;

    /** A 200×100 rectangle with an 8 px stroke in the middle of a 24 MP document. */
    function addFramedRectangle(): string {
        const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: true, size: 8 };
        designerStore.addVectorLayer('Frame', {
            kind: 'shape',
            shape: newShape('rectangle', options, '#808080', {
                x: 3000,
                y: 2000,
                width: 200,
                height: 100
            })
        });
        return designerStore.state.activeLayerId!;
    }

    /** Total area of canvases created during `run`. */
    function allocatedArea(run: () => void): number {
        const Original = globalThis.OffscreenCanvas;
        let area = 0;
        globalThis.OffscreenCanvas = class extends Original {
            constructor(width: number, height: number) {
                super(width, height);
                area += width * height;
            }
        };
        try {
            run();
        } finally {
            globalThis.OffscreenCanvas = Original;
        }
        return area;
    }

    // The raster covers the layer bounds (half the stroke plus 2 px per side), not the document.
    it('occupies the layer bounds, not the document', () => {
        const id = addFramedRectangle();
        let placed = null as ReturnType<typeof layerPixels>;

        const area = allocatedArea(() => {
            placed = layerPixels(layer(id), DOCUMENT_WIDTH, DOCUMENT_HEIGHT);
        });

        expect(placed).toMatchObject({
            x: 2994,
            y: 1994,
            image: { width: 212, height: 112 }
        });
        expect(area).toBe(212 * 112);
    });

    // Dragging changes parameters on every move, so each move must not allocate a canvas.
    it('moving the layer redraws the same canvas', () => {
        const id = addFramedRectangle();
        const before = layerPixels(layer(id), DOCUMENT_WIDTH, DOCUMENT_HEIGHT);
        const shape = layer(id).shape!;
        designerStore.setLayerShape(id, {
            ...shape,
            transform: multiplyAffine(translation(500, -300), shape.transform)
        });

        let after = null as ReturnType<typeof layerPixels>;
        const area = allocatedArea(() => {
            after = layerPixels(layer(id), DOCUMENT_WIDTH, DOCUMENT_HEIGHT);
        });

        expect(area).toBe(0);
        expect(after?.image).toBe(before?.image);
        expect(after).toMatchObject({ x: 3494, y: 1694 });
    });

    // Text shadow is part of its pixels, drawn without the text matrix in document pixels.
    it('the text shadow is part of the raster', () => {
        designerStore.addVectorLayer('Caption', {
            kind: 'text',
            text: {
                ...newText(getDefaultToolOptions(), '#ffffff', 1000, 500, 300),
                text: 'Caption',
                size: 50,
                shadowEnabled: true,
                shadowOffsetX: 10,
                shadowOffsetY: 6,
                shadowBlur: 4
            }
        });

        const placed = layerPixels(
            layer(designerStore.state.activeLayerId!),
            DOCUMENT_WIDTH,
            DOCUMENT_HEIGHT
        );

        expect(placed).toMatchObject({ x: 998, y: 496, image: { width: 322, height: 80 } });
    });

    it('a layer beyond the document edge is clipped to it', () => {
        const id = addFramedRectangle();

        const placed = layerPixels(layer(id), 3100, 2050);

        expect(placed).toMatchObject({ x: 2994, y: 1994, image: { width: 106, height: 56 } });
    });
});

describe('document transform', () => {
    // Crop, rotate and resize move document coordinates; a vector layer follows and stays vector.
    it('moves a vector layer by a matrix without rasterizing it', () => {
        const id = addSquare();

        designerStore.transformLayers(WIDTH, HEIGHT, translation(-2, -3));

        expect(layer(id).kind).toBe('shape');
        expect(layer(id).canvas).toBeNull();
        expect(layer(id).shape?.transform).toEqual([1, 0, 0, 1, -2, -3]);
        expect(vectorBounds(layer(id))).toEqual({ x: 2, y: 1, width: 6, height: 6 });
    });

    // Parameters cannot express perspective, so a perspective crop rasterizes the layer first.
    it('a non-affine transform rasterizes the vector layer with the same drawing', () => {
        const id = addSquare();
        const before = composite();

        designerStore.warpLayers(WIDTH, HEIGHT, (target, source) => target.drawImage(source, 0, 0));

        expect(layer(id)).toMatchObject({ kind: 'raster', shape: null });
        expect(composite()).toEqual(before);
    });

    it('hit testing on the frame accounts for the layer transform', () => {
        const id = addSquare();
        const shape = layer(id).shape!;
        designerStore.setLayerShape(id, {
            ...shape,
            transform: multiplyAffine(translation(20, 0), shape.transform)
        });

        expect(hitsVector(layer(id), { x: 5, y: 5 })).toBe(false);
        expect(hitsVector(layer(id), { x: 25, y: 5 })).toBe(true);
    });
});
