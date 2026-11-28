import { describe, it, expect } from 'vitest';
import {
    maskFromModelAlpha,
    objectSelectionStatus,
    promptRegion,
    type ObjectPrompt
} from './objectSelection';
import type { PixelRect } from '#lib/types/designer.js';
import type { BackgroundRemovalSettings } from '#lib/types/settings.js';

const WIDTH = 40;
const HEIGHT = 30;

/** Model response whose alpha is a function of region coordinates. */
function response(region: PixelRect, alpha: (x: number, y: number) => number) {
    const data = new Uint8ClampedArray(region.width * region.height * 4);
    for (let y = 0; y < region.height; y++) {
        for (let x = 0; x < region.width; x++) {
            data.set([10, 20, 30, alpha(x, y)], (y * region.width + x) * 4);
        }
    }
    return { data, width: region.width, height: region.height };
}

function at(mask: { width: number; data: Uint8Array }, x: number, y: number): number {
    return mask.data[y * mask.width + x];
}

describe('region the model sees', () => {
    it('the box grows by a margin and is clamped to the document', () => {
        expect(
            promptRegion({ kind: 'box', rect: { x: 2, y: 4, width: 10, height: 6 } }, 40, 30)
        ).toEqual({ x: 0, y: 0, width: 28, height: 26 });
    });

    it('a point and "whole document" give the model the whole frame', () => {
        const whole = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        expect(promptRegion({ kind: 'point', point: { x: 5, y: 5 } }, WIDTH, HEIGHT)).toEqual(
            whole
        );
        expect(promptRegion(null, WIDTH, HEIGHT)).toEqual(whole);
    });
});

describe('mask from the model response', () => {
    it('the response alpha lands on the region and the box trims the excess', () => {
        const prompt: ObjectPrompt = { kind: 'box', rect: { x: 10, y: 8, width: 6, height: 4 } };
        const region = { x: 5, y: 5, width: 20, height: 12 };

        const mask = maskFromModelAlpha(
            response(region, () => 200),
            region,
            prompt,
            WIDTH,
            HEIGHT
        );

        expect(mask).not.toBeNull();
        if (!mask) return;
        expect(at(mask, 10, 8)).toBe(200);
        expect(at(mask, 15, 11)).toBe(200);
        expect(at(mask, 9, 8)).toBe(0);
        expect(at(mask, 16, 11)).toBe(0);
        expect(at(mask, 6, 6)).toBe(0);
    });

    it('the soft edge of the model is kept as coverage', () => {
        const region = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        const mask = maskFromModelAlpha(
            response(region, (x) => (x < 20 ? 255 : 64)),
            region,
            null,
            WIDTH,
            HEIGHT
        );

        expect(mask && at(mask, 25, 3)).toBe(64);
    });

    it('a point keeps the connected object beneath it together with its edge', () => {
        const region = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        const twoObjects = response(region, (x) => {
            if (x < 10) return 255;
            if (x === 10) return 60;
            if (x === 11) return 4;
            if (x >= 12 && x < 20) return 255;
            return 0;
        });

        const mask = maskFromModelAlpha(
            twoObjects,
            region,
            { kind: 'point', point: { x: 3, y: 3 } },
            WIDTH,
            HEIGHT
        );

        expect(mask).not.toBeNull();
        if (!mask) return;
        expect(at(mask, 3, 3)).toBe(255);
        expect(at(mask, 10, 3)).toBe(60);
        expect(at(mask, 11, 3)).toBe(0);
        expect(at(mask, 15, 3)).toBe(0);
    });

    it('a point that misses the object selects nothing', () => {
        const region = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        const mask = maskFromModelAlpha(
            response(region, (x) => (x < 10 ? 255 : 0)),
            region,
            { kind: 'point', point: { x: 30, y: 3 } },
            WIDTH,
            HEIGHT
        );

        expect(mask).toBeNull();
    });

    it('a response of the wrong size is rejected', () => {
        const region = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
        const smaller = response({ x: 0, y: 0, width: 20, height: 15 }, () => 255);

        expect(maskFromModelAlpha(smaller, region, null, WIDTH, HEIGHT)).toBeNull();
    });
});

describe('availability of "Select Object"', () => {
    const settings = {
        localModel: 'isnet',
        customModelPath: null,
        downloadedModels: ['isnet']
    } as unknown as BackgroundRemovalSettings;

    it('is unavailable without the plugin even if the model is downloaded', () => {
        expect(objectSelectionStatus(false, settings)).toBe('noPlugin');
    });

    it('with the plugin it requires a downloaded selected model', () => {
        expect(objectSelectionStatus(true, settings)).toBe('ready');
        expect(objectSelectionStatus(true, { ...settings, localModel: 'u2net' })).toBe('noModel');
    });

    it('a custom model is accepted when its path is set', () => {
        const custom = { ...settings, localModel: 'custom' as const, downloadedModels: [] };
        expect(objectSelectionStatus(true, custom)).toBe('noModel');
        expect(objectSelectionStatus(true, { ...custom, customModelPath: 'D:\\m.onnx' })).toBe(
            'ready'
        );
    });
});
