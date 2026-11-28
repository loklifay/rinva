import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    FIT_MODES,
    PIXELATED_SCALE,
    fittedSize,
    isPixelated,
    nextFitMode,
    screenScale
} from './fit';
import type { FitMode } from '#lib/types/index.js';

const CONTAINER = { width: 800, height: 600 };

describe('fittedSize', () => {
    const wide = { width: 1600, height: 600 };
    const tall = { width: 400, height: 1800 };
    const small = { width: 200, height: 100 };

    it('contain fits the whole frame and does not upscale', () => {
        expect(fittedSize('contain', wide, CONTAINER)).toEqual({ width: 800, height: 300 });
        expect(fittedSize('contain', small, CONTAINER)).toEqual(small);
    });

    it('cover fills the whole container', () => {
        const size = fittedSize('cover', wide, CONTAINER);
        expect(size.width).toBeGreaterThanOrEqual(CONTAINER.width);
        expect(size.height).toBeGreaterThanOrEqual(CONTAINER.height);
    });

    it('width scales to the container width, upscaling included', () => {
        expect(fittedSize('width', tall, CONTAINER)).toEqual({ width: 800, height: 3600 });
        expect(fittedSize('width', small, CONTAINER)).toEqual({ width: 800, height: 400 });
    });

    it('height scales to the container height', () => {
        expect(fittedSize('height', wide, CONTAINER)).toEqual({ width: 1600, height: 600 });
    });

    it('actual keeps one image pixel per screen pixel', () => {
        expect(fittedSize('actual', wide, CONTAINER)).toEqual(wide);
        expect(fittedSize('actual', small, CONTAINER)).toEqual(small);
    });

    // At 125% UI scale one frame pixel covers 0.8 CSS pixels.
    it('actual size is measured in frame pixels, not CSS pixels', () => {
        expect(fittedSize('actual', small, CONTAINER, 0.8)).toEqual({ width: 160, height: 80 });
        expect(fittedSize('contain', small, CONTAINER, 0.8)).toEqual({ width: 160, height: 80 });
        expect(fittedSize('contain', wide, CONTAINER, 0.8)).toEqual({ width: 800, height: 300 });
        expect(fittedSize('width', small, CONTAINER, 0.8)).toEqual({ width: 800, height: 400 });
    });

    it('a zero-sized container does not produce NaN', () => {
        for (const mode of FIT_MODES) {
            expect(fittedSize(mode, wide, { width: 0, height: 0 })).toEqual({
                width: 0,
                height: 0
            });
        }
    });
});

describe('screenScale', () => {
    it('accounts for both fitting and zoom', () => {
        const wide = { width: 1600, height: 600 };
        expect(screenScale('contain', wide, CONTAINER, 1)).toBe(0.5);
        expect(screenScale('contain', wide, CONTAINER, 8)).toBe(4);
        expect(screenScale('actual', wide, CONTAINER, 2)).toBe(2);
    });

    it('without frame dimensions there is no scale', () => {
        expect(screenScale('contain', { width: 0, height: 0 }, CONTAINER, 4)).toBe(0);
    });
});

describe('isPixelated', () => {
    // Smoothing still applies exactly at the threshold: 300% is normal viewing, not pixel
    // inspection.
    it('turns smoothing off only strictly above the threshold', () => {
        expect(isPixelated(PIXELATED_SCALE)).toBe(false);
        expect(isPixelated(PIXELATED_SCALE + 0.01)).toBe(true);
        expect(isPixelated(0)).toBe(false);
    });
});

describe('nextFitMode', () => {
    it('cycles through all modes and wraps around to the start', () => {
        const seen: FitMode[] = [];
        let mode: FitMode = 'contain';
        for (let i = 0; i < FIT_MODES.length; i++) {
            seen.push(mode);
            mode = nextFitMode(mode);
        }
        expect(seen).toEqual([...FIT_MODES]);
        expect(mode).toBe('contain');
    });
});

describe('CSS rules mirror the formula', () => {
    // CSS sizes the raster, not `fittedSize`; a forgotten mode would render as the previous one.
    const CANVAS = readFileSync(
        resolve(process.cwd(), 'src/lib/components/viewer/ImageCanvas.svelte'),
        'utf-8'
    );

    it.each(FIT_MODES)('mode %s has a class and a rule', (mode) => {
        expect(CANVAS).toContain(`class:${mode}={imageStore.state.fitMode === '${mode}'}`);
        expect(CANVAS).toContain(`.image.${mode} {`);
    });
});
