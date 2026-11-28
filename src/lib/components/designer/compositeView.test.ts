import { describe, it, expect } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { getDefaultToolOptions, type PixelRect } from '#lib/types/designer.js';
import { compositeLayers, createCompositePool, type CompositeSource } from './canvasCompositor';
import {
    analysisView,
    createViewSource,
    drawView,
    multiplyCoverage,
    screenView,
    type CompositeView
} from './compositeView';
import { installFakeCanvas } from './history/fakeCanvas';
import { DEFAULT_LAYER_STYLE, withEffect } from './layerStyleFormat';
import { atOrigin } from './placedPixels';
import { rasterizeVector } from './vectorLayers';
import { newShape } from './vectorOptions';

installFakeCanvas();

describe('screen-sized copy', () => {
    it('stays in document pixels when zoomed in', () => {
        const view = screenView({ x: 10.4, y: 20.6, width: 50.2, height: 30 }, 6000, 4000, 4);
        expect(view).toEqual({
            x: 10,
            y: 20,
            width: 51,
            height: 31,
            scale: 1,
            outWidth: 51,
            outHeight: 31
        });
    });

    it('shrinks to the screen resolution when zoomed out', () => {
        const view = screenView({ x: -500, y: -300, width: 7000, height: 4600 }, 6000, 4000, 0.25);
        expect(view?.x).toBe(0);
        expect(view?.width).toBe(6000);
        expect(view?.outWidth).toBe(1500);
        expect(view?.outHeight).toBe(1000);
    });

    it('grows by the style overshoot but not past the document edge', () => {
        const view = screenView({ x: 100, y: 0, width: 100, height: 100 }, 1000, 1000, 1, 20);
        expect(view?.x).toBe(80);
        expect(view?.y).toBe(0);
        expect(view?.width).toBe(140);
        expect(view?.height).toBe(120);
    });

    it('there is no copy outside the document', () => {
        expect(screenView({ x: 2000, y: 0, width: 100, height: 100 }, 1000, 1000, 1)).toBeNull();
    });
});

describe('vector layer copy', () => {
    const WIDTH = 48;
    const HEIGHT = 32;

    /** A background and a square shape whose style stroke extends past its bounds. */
    function vectorDocument(): string {
        designerStore.activate('', WIDTH, HEIGHT);
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'bg');
        const background = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!background) throw new Error('no background');
        background.fillStyle = '#204060';
        background.fillRect(0, 0, WIDTH, HEIGHT);

        const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false };
        designerStore.addVectorLayer('shape', {
            kind: 'shape',
            shape: newShape('rectangle', options, '#c06030', { x: 18, y: 6, width: 16, height: 14 })
        });
        const id = designerStore.state.activeLayerId ?? '';
        designerStore.setLayerStyle(
            id,
            withEffect(DEFAULT_LAYER_STYLE, 'stroke', {
                enabled: true,
                width: 2,
                color: '#ff8000',
                opacity: 80
            })
        );
        return id;
    }

    function viewComposite(view: CompositeView, source: CompositeSource): Uint8ClampedArray {
        const ctx = new OffscreenCanvas(view.outWidth, view.outHeight).getContext('2d');
        if (!ctx) throw new Error('no context');
        compositeLayers(ctx, view.outWidth, view.outHeight, {
            source,
            pool: createCompositePool()
        });
        return ctx.getImageData(0, 0, view.outWidth, view.outHeight).data;
    }

    /** Reference: a view copy of each whole layer, with the shape raster at document size. */
    function wholeLayerSource(view: CompositeView): CompositeSource {
        return {
            scale: view.scale,
            x: view.x,
            y: view.y,
            canvas: (layer) =>
                atOrigin(drawView(view, layer.canvas ?? rasterizeVector(layer, WIDTH, HEIGHT))),
            mask: (layer) => layer.mask && drawView(view, layer.mask),
            filterMask: () => null
        };
    }

    it.each<[number, PixelRect]>([
        [1, { x: 21, y: 9, width: 24, height: 20 }],
        [0.5, { x: 21, y: 9, width: 24, height: 20 }],
        [1, { x: 5, y: 1, width: 31, height: 25 }],
        [0.5, { x: 5, y: 1, width: 31, height: 25 }]
    ])('at scale %s matches the copy taken from the whole layers', (scale, viewport) => {
        vectorDocument();
        const view = screenView(viewport, WIDTH, HEIGHT, scale);
        if (!view) throw new Error('no view');

        expect(viewComposite(view, createViewSource(view))).toEqual(
            viewComposite(view, wholeLayerSource(view))
        );
    });

    it.each([
        [1, { x: 16, y: 4, image: { width: 20, height: 18 } }],
        [0.5, { x: 8, y: 2, image: { width: 10, height: 9 } }]
    ])('at scale %s covers the layer bounds, not the view', (scale, expected) => {
        const id = vectorDocument();
        const view = screenView({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, WIDTH, HEIGHT, scale);
        if (!view) throw new Error('no view');
        const layer = designerStore.state.layers.find((item) => item.id === id);
        if (!layer) throw new Error('no layer');

        const copy = createViewSource(view).canvas(layer, { x: 0, y: 0, width: 1, height: 1 });

        expect(copy).toMatchObject(expected);
    });
});

describe('style in the screen-sized copy', () => {
    it('gradient and pattern sit where they do in the document', () => {
        const width = 48;
        const height = 32;
        designerStore.activate('', width, height);
        designerStore.initLayers(width, height, undefined, 'bg');
        const id = designerStore.state.layers[0].id;
        const background = designerStore.state.layers[0].canvas?.getContext('2d');
        if (!background) throw new Error('no background');
        background.fillStyle = '#c06030';
        background.fillRect(0, 0, width, height);
        designerStore.setLayerStyle(id, {
            ...DEFAULT_LAYER_STYLE,
            gradientOverlay: { ...DEFAULT_LAYER_STYLE.gradientOverlay, enabled: true, angle: 30 },
            patternOverlay: {
                ...DEFAULT_LAYER_STYLE.patternOverlay,
                enabled: true,
                pattern: 'dots',
                blendMode: 'multiply',
                opacity: 50
            }
        });
        const whole = new OffscreenCanvas(width, height).getContext('2d');
        if (!whole) throw new Error('no context');
        compositeLayers(whole, width, height, { pool: createCompositePool() });
        const view = screenView({ x: 13, y: 7, width: 20, height: 15 }, width, height, 1);
        if (!view) throw new Error('no view');
        const copy = new OffscreenCanvas(view.outWidth, view.outHeight).getContext('2d');
        if (!copy) throw new Error('no context');

        compositeLayers(copy, view.outWidth, view.outHeight, {
            source: createViewSource(view),
            pool: createCompositePool()
        });

        expect(copy.getImageData(0, 0, view.outWidth, view.outHeight).data).toEqual(
            whole.getImageData(view.x, view.y, view.outWidth, view.outHeight).data
        );
    });

    it.each([false, true])(
        '"Dissolve" sits where it does in the document, with style - %s',
        (styled) => {
            const width = 48;
            const height = 32;
            designerStore.activate('', width, height);
            designerStore.initLayers(width, height, undefined, 'bg');
            designerStore.addLayer('dissolved');
            const id = designerStore.state.activeLayerId ?? '';
            const layer = designerStore.state.layers.find((item) => item.id === id);
            const ctx = layer?.canvas?.getContext('2d');
            if (!ctx) throw new Error('no layer');
            ctx.fillStyle = '#c06030';
            ctx.fillRect(0, 0, width, height);
            designerStore.setLayerBlendMode(id, 'dissolve');
            designerStore.setLayerOpacity(id, 60);
            if (styled) {
                designerStore.setLayerStyle(id, {
                    ...DEFAULT_LAYER_STYLE,
                    fillOpacity: 70,
                    innerGlow: {
                        ...DEFAULT_LAYER_STYLE.innerGlow,
                        enabled: true,
                        source: 'center',
                        blendMode: 'dissolve'
                    }
                });
            }
            const whole = new OffscreenCanvas(width, height).getContext('2d');
            if (!whole) throw new Error('no context');
            compositeLayers(whole, width, height, { pool: createCompositePool() });
            const view = screenView({ x: 13, y: 7, width: 20, height: 15 }, width, height, 1);
            if (!view) throw new Error('no view');
            const copy = new OffscreenCanvas(view.outWidth, view.outHeight).getContext('2d');
            if (!copy) throw new Error('no context');

            compositeLayers(copy, view.outWidth, view.outHeight, {
                source: createViewSource(view),
                pool: createCompositePool()
            });

            expect(copy.getImageData(0, 0, view.outWidth, view.outHeight).data).toEqual(
                whole.getImageData(view.x, view.y, view.outWidth, view.outHeight).data
            );
        }
    );
});

describe('histogram frame', () => {
    it('shrinks the longer side to the limit and does not enlarge a small document', () => {
        expect(analysisView(6000, 4000).outWidth).toBe(1024);
        expect(analysisView(300, 200).scale).toBe(1);
    });
});

describe('coverage', () => {
    it('is multiplied, and a missing value means "fully covered"', () => {
        const half = new Uint8Array([255, 128]);
        expect(multiplyCoverage(half, null)).toBe(half);
        expect(Array.from(multiplyCoverage(half, new Uint8Array([128, 128])) ?? [])).toEqual([
            128, 64
        ]);
    });
});
