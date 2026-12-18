import { describe, it, expect } from 'vitest';
import type { Layer, LayerGroup } from '#lib/types/designer.js';
import { applyAdjustment } from '../adjustments';
import { neutralHueRanges } from '../adjustments/types';
import { defaultCorrection, type Correction } from '../corrections';
import { DEFAULT_LAYER_STYLE, withEffect } from '../layerStyleFormat';
import { compositeUnits, renderTree, unitRun } from '../compositePlan';
import { ADJUST_KIND } from './shaders';
import { correctionOnGpu, layerCpuReason, MAX_GPU_BOX_RADIUS, unitCpuReason } from './gpuSupport';

function layer(id: string, patch: Partial<Layer> = {}): Layer {
    return {
        id,
        name: id,
        kind: 'raster',
        visible: true,
        opacity: 100,
        blendMode: 'normal',
        locked: false,
        canvas: null,
        mask: null,
        maskEnabled: false,
        maskVisible: false,
        groupId: null,
        adjustment: null,
        text: null,
        shape: null,
        smart: null,
        clipped: false,
        style: null,
        ...patch
    };
}

function correctionLayer(id: string, adjustment: Correction): Layer {
    return layer(id, { kind: 'adjustment', adjustment });
}

describe('what the GPU composites itself', () => {
    it('a layer with a style and unknown adjustments go through the canvas', () => {
        const styled = layer('a', {
            style: withEffect(DEFAULT_LAYER_STYLE, 'dropShadow', { enabled: true })
        });
        expect(layerCpuReason(styled)).toBe('style');
        expect(layerCpuReason(correctionLayer('m', { kind: 'median', radius: 3 }))).toBe(
            'correction'
        );
        expect(layerCpuReason(correctionLayer('f', { kind: 'solidFill', color: '#ff0000' }))).toBe(
            'correction'
        );
        expect(
            layerCpuReason(correctionLayer('v', { kind: 'vibrance', vibrance: 20, saturation: 0 }))
        ).toBe('correction');
        const reds = (colorize: boolean): Correction => ({
            kind: 'hueSaturation',
            hue: 0,
            saturation: 0,
            lightness: 0,
            colorize,
            ranges: { ...neutralHueRanges(), reds: { ...neutralHueRanges().reds, hue: 20 } }
        });
        expect(layerCpuReason(correctionLayer('h', reds(false)))).toBe('correction');
        expect(layerCpuReason(correctionLayer('c', reds(true)))).toBeNull();
    });

    it('the GPU composites a style by per-pixel assembly itself, while outer effects of a regular layer go through the canvas', () => {
        const inner = withEffect(DEFAULT_LAYER_STYLE, 'innerShadow', { enabled: true });
        const outer = withEffect(DEFAULT_LAYER_STYLE, 'dropShadow', { enabled: true });
        expect(layerCpuReason(layer('a', { style: inner }))).toBeNull();
        expect(layerCpuReason(layer('b', { style: outer, blendMode: 'multiply' }))).toBeNull();
        expect(layerCpuReason(layer('c', { style: { ...outer, fillOpacity: 50 } }))).toBeNull();
        expect(layerCpuReason(layer('d', { style: outer }))).toBe('style');
    });

    it('a disabled style does not hinder the layer', () => {
        expect(layerCpuReason(layer('a', { style: DEFAULT_LAYER_STYLE }))).toBeNull();
    });

    it('the GPU composites Camera Raw and surface blur itself', () => {
        const raw = { ...defaultCorrection('cameraRaw'), dehaze: 40, clarity: 30 } as Correction;
        expect(layerCpuReason(correctionLayer('r', raw))).toBeNull();
        expect(correctionOnGpu(raw)?.kind).toBe('cameraRaw');
        const surface = correctionOnGpu({ kind: 'surfaceBlur', radius: 25, threshold: 255 });
        expect(surface?.kind).toBe('surfaceBlur');
        expect(correctionOnGpu({ kind: 'surfaceBlur', radius: 0, threshold: 15 })?.kind).toBe(
            'adjust'
        );
    });

    it('a blur wider than the pass window is computed by the canvas', () => {
        const wide = correctionLayer('g', { kind: 'gaussianBlur', radius: 250 });
        expect(layerCpuReason(wide)).toBe('blurRadius');
        const passes = correctionOnGpu({ kind: 'gaussianBlur', radius: 20 });
        expect(passes?.kind).toBe('blur');
        if (passes?.kind === 'blur' && passes.passes.kind === 'boxes') {
            expect(Math.max(...passes.passes.radii)).toBeLessThanOrEqual(MAX_GPU_BOX_RADIUS);
        }
    });

    /** A new layer field may change compositing; until listed, the canvas handles the layer. */
    it('a layer with an unknown field goes through the canvas', () => {
        const unknown = { ...layer('a'), blendIf: { gray: [0, 255] } } as Layer;
        expect(layerCpuReason(unknown)).toBe('unknownProperty');
    });

    it('only a layer with a colorize mask goes through the canvas, not one with an empty field', () => {
        const colorize = { result: null, showHints: true, gap: 0, transparent: null, colors: [] };

        expect(layerCpuReason(layer('a', { colorize: null }))).toBeNull();
        expect(layerCpuReason(layer('a', { colorize }))).toBe('colorize');
    });

    it('the GPU places an adjustment with the Dissolve mode itself', () => {
        const dissolved = layer('i', {
            kind: 'adjustment',
            adjustment: { kind: 'invert' },
            blendMode: 'dissolve'
        });
        expect(layerCpuReason(dissolved)).toBeNull();
    });

    it('an unknown blend mode goes through the canvas', () => {
        expect(layerCpuReason(layer('a', { blendMode: 'stamp' as Layer['blendMode'] }))).toBe(
            'blendMode'
        );
    });

    it('a run goes through the canvas as a whole if the canvas needs even one of its layers', () => {
        const styled = layer('c', {
            clipped: true,
            style: withEffect(DEFAULT_LAYER_STYLE, 'stroke', { enabled: true })
        });
        const units = compositeUnits(renderTree([layer('a'), styled, layer('d')], []));
        const reasons = units.map((unit) => {
            const run = unitRun(unit);
            return run && unitCpuReason(run);
        });
        expect(reasons).toEqual(['style', null]);
    });

    it('a group is decided on its own, and its contents by their own units', () => {
        const group: LayerGroup = {
            id: 'g',
            name: 'g',
            visible: true,
            collapsed: false,
            opacity: 50,
            blendMode: 'pass-through',
            parentId: null
        };
        const styled = layer('a', {
            groupId: 'g',
            style: withEffect(DEFAULT_LAYER_STYLE, 'stroke', { enabled: true })
        });
        const [unit] = compositeUnits(renderTree([styled], [group]));
        const run = unitRun(unit);
        expect(run && unitCpuReason(run)).toBeNull();
    });
});

describe('adjustment tables for the GPU', () => {
    it.each<Correction>([
        {
            kind: 'curves',
            channels: {
                rgb: [
                    { input: 0, output: 0 },
                    { input: 90, output: 60 },
                    { input: 255, output: 255 }
                ],
                red: [
                    { input: 0, output: 20 },
                    { input: 255, output: 255 }
                ],
                green: [
                    { input: 0, output: 0 },
                    { input: 255, output: 255 }
                ],
                blue: [
                    { input: 0, output: 0 },
                    { input: 255, output: 230 }
                ]
            }
        },
        { kind: 'brightnessContrast', brightness: 30, contrast: -20 },
        { kind: 'posterize', levels: 5 },
        { kind: 'exposure', exposure: -0.7, offset: 0.01, gamma: 0.9 },
        { kind: 'invert' }
    ])('$kind', (correction) => {
        const gpu = correctionOnGpu(correction);
        expect(gpu?.kind === 'adjust' && gpu.adjust).toBe(ADJUST_KIND.lut);
        const table = gpu?.kind === 'adjust' ? gpu.table : null;
        if (!table) throw new Error('no table');

        const ramp = new Uint8ClampedArray(256 * 4);
        for (let i = 0; i < 256; i++) ramp.set([i, i, i, 255], i * 4);
        applyAdjustment(ramp, correction as Parameters<typeof applyAdjustment>[1]);
        for (let i = 0; i < 256; i++) {
            expect([...table.subarray(i * 4, i * 4 + 3)]).toEqual([
                ...ramp.subarray(i * 4, i * 4 + 3)
            ]);
        }
    });
});
