import { describe, it, expect, beforeAll, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { isNeutral } from '../adjustments/types';
import { installFakeCanvas } from '../history/fakeCanvas';
import { addEffect } from '../layerOps.svelte';
import { EFFECT_PRESETS, renderEffect, vignetteCoverage, vignetteMask } from './presets';

installFakeCanvas();

/** Smooth colour gradient of `size × size` pixels. */
function sample(size: number): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const i = (y * size + x) * 4;
            pixels[i] = (x * 255) / (size - 1);
            pixels[i + 1] = (y * 255) / (size - 1);
            pixels[i + 2] = 128;
            pixels[i + 3] = 255;
        }
    }
    return pixels;
}

describe('effect presets', () => {
    it('every effect has its own key and non-neutral steps', () => {
        const ids = EFFECT_PRESETS.map((preset) => preset.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const preset of EFFECT_PRESETS) {
            expect(preset.steps.length, preset.id).toBeGreaterThan(0);
            for (const step of preset.steps)
                expect(isNeutral(step.adjustment), preset.id).toBe(false);
        }
    });

    it('every effect changes the image and leaves alpha untouched', () => {
        const source = sample(16);
        for (const preset of EFFECT_PRESETS) {
            const result = renderEffect(source, 16, 16, preset);
            expect(Array.from(result), preset.id).not.toEqual(Array.from(source));
            for (let i = 3; i < result.length; i += 4) expect(result[i]).toBe(255);
        }
    });

    it('black and white leaves no tint', () => {
        const source = sample(8);
        const [blackWhite] = EFFECT_PRESETS.filter((preset) => preset.id === 'blackWhite');
        const result = renderEffect(source, 8, 8, blackWhite);
        for (let i = 0; i < result.length; i += 4) {
            expect(result[i]).toBe(result[i + 1]);
            expect(result[i + 1]).toBe(result[i + 2]);
        }
    });
});

describe('applying an effect', () => {
    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    it('puts the effect layers on top of the stack in one history step, the vignette with a mask', () => {
        designerStore.activate('', 40, 20);
        designerStore.initLayers(40, 20, undefined, 'Background');
        designerStore.addLayer('Top');
        designerStore.setActiveLayer(designerStore.state.layers[0].id);
        const [lomo] = EFFECT_PRESETS.filter((preset) => preset.id === 'lomo');
        const history = vi.fn();

        addEffect(lomo, history);

        const layers = designerStore.state.layers;
        const added = layers.slice(-lomo.steps.length);
        expect(layers[layers.length - lomo.steps.length - 1].name).toBe('Top');
        expect(added.map((layer) => layer.adjustment?.kind)).toEqual(
            lomo.steps.map((step) => step.adjustment.kind)
        );
        expect(added.map((layer) => layer.maskEnabled)).toEqual(
            lomo.steps.map((step) => Boolean(step.vignette))
        );
        expect(added[0].name).toBe('Lomo — Curves');
        expect(history).toHaveBeenCalledTimes(1);
    });

    it('with a selection masks every layer by it, the vignette together with its ellipse', () => {
        designerStore.activate('', 40, 20);
        designerStore.initLayers(40, 20, undefined, 'Background');
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 20, height: 20 },
            feather: 0,
            antiAlias: true
        });
        const [lomo] = EFFECT_PRESETS.filter((preset) => preset.id === 'lomo');

        addEffect(lomo, vi.fn());

        const added = designerStore.state.layers.slice(-lomo.steps.length);
        const alpha = (layerIndex: number, x: number, y: number) =>
            added[layerIndex].mask?.getContext('2d')?.getImageData(x, y, 1, 1).data[3];
        const vignette = lomo.steps.findIndex((step) => step.vignette);
        const plain = lomo.steps.findIndex((step) => !step.vignette);
        expect(alpha(plain, 10, 10)).toBe(255);
        expect(alpha(plain, 30, 10)).toBe(0);
        expect(alpha(vignette, 0, 0)).toBeGreaterThan(0);
        expect(alpha(vignette, 39, 0)).toBe(0);
        expect(designerStore.state.selection).toBeNull();
    });
});

describe('vignette', () => {
    const vignette = { inner: 0.5, outer: 1.2 };

    it('leaves the center alone and reaches full strength at the far corners', () => {
        expect(vignetteCoverage(50, 50, 100, 100, vignette)).toBe(0);
        expect(vignetteCoverage(0, 0, 100, 100, vignette)).toBe(1);
    });

    it('is defined in fractions of the frame: the thumbnail and the full frame are darkened equally', () => {
        const thumbnail = vignetteCoverage(20, 30, 110, 110, vignette);
        const full = vignetteCoverage(20 * 40, 30 * 40, 110 * 40, 110 * 40, vignette);
        expect(full).toBeCloseTo(thumbnail, 10);
    });

    it('follows the frame proportions: the midpoints of the sides are darkened equally', () => {
        const mask = vignetteMask(200, 100, { inner: 0.2, outer: 1.5 });
        const leftMiddle = mask[50 * 200];
        const topMiddle = mask[100];
        expect(Math.abs(leftMiddle - topMiddle)).toBeLessThanOrEqual(3);
    });
});
