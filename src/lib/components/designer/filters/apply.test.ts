import { describe, it, expect } from 'vitest';
import { applyFilter, filterReach, type PixelImage } from './apply';
import { gaussianBoxes, gaussianKernel } from './planes';
import { linearToSrgb, srgbToLinear } from '../colorMath';
import {
    FILTER_KINDS,
    FILTER_LIMITS,
    defaultFilter,
    isNeutralFilter,
    normalizeFilter,
    type Filter
} from './types';

// Checks are numeric, at frame edges, with opaque pixels and in the viewport copy window:
// filters read neighbours, and that is where their bugs are.

type Rgba = [number, number, number, number];

function image(width: number, height: number, fill: (x: number, y: number) => Rgba): PixelImage {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) data.set(fill(x, y), (y * width + x) * 4);
    }
    return { data, width, height };
}

function at(target: PixelImage, x: number, y: number): number[] {
    const i = (y * target.width + x) * 4;
    return Array.from(target.data.slice(i, i + 4));
}

function filtered(source: PixelImage, filter: Filter): PixelImage {
    const copy = { ...source, data: new Uint8ClampedArray(source.data) };
    applyFilter(copy, filter);
    return copy;
}

/** Image piece as cut for the viewport copy. */
function crop(source: PixelImage, left: number, top: number, width: number, height: number) {
    return image(width, height, (x, y) => at(source, left + x, top + y) as Rgba);
}

/** Structureless noise: every pixel differs from its neighbours. */
function texture(width: number, height: number): PixelImage {
    return image(width, height, (x, y) => [
        (x * 37 + y * 11) % 256,
        (x * 5 + y * 71) % 256,
        (x * y * 13) % 256,
        255 - ((x * 3 + y * 7) % 128)
    ]);
}

type CameraRaw = Extract<Filter, { kind: 'cameraRaw' }>;

function cameraRaw(settings: Partial<CameraRaw>): CameraRaw {
    return { ...(defaultFilter('cameraRaw') as CameraRaw), seed: 7, ...settings };
}

const SHADOWS_HIGHLIGHTS: Extract<Filter, { kind: 'shadowsHighlights' }> = {
    kind: 'shadowsHighlights',
    shadowsAmount: 60,
    shadowsTone: 50,
    shadowsRadius: 3,
    highlightsAmount: 40,
    highlightsTone: 50,
    highlightsRadius: 5
};

const SPATIAL: Filter[] = [
    { kind: 'gaussianBlur', radius: 3 },
    { kind: 'unsharpMask', amount: 150, radius: 2, threshold: 0 },
    { kind: 'motionBlur', angle: 30, distance: 12 },
    { kind: 'median', radius: 2 },
    { kind: 'pixelate', cellSize: 6 },
    { kind: 'highPass', radius: 3 },
    { kind: 'smartSharpen', amount: 150, radius: 2, noise: 20, remove: 'gaussian', angle: 0 },
    { kind: 'smartSharpen', amount: 150, radius: 3, noise: 0, remove: 'motion', angle: 30 },
    { kind: 'surfaceBlur', radius: 3, threshold: 60 },
    SHADOWS_HIGHLIGHTS
];

describe('neutral values', () => {
    it.each(FILTER_KINDS.filter((kind) => kind !== 'cameraRaw'))(
        'filter "%s" is created with default parameters',
        (kind) => {
            const filter = defaultFilter(kind);
            expect(filter.kind).toBe(kind);
            expect(isNeutralFilter(filter)).toBe(false);
        }
    );

    it('Camera Raw is created neutral', () => {
        expect(isNeutralFilter(defaultFilter('cameraRaw'))).toBe(true);
    });

    it('a filter with zero strength leaves pixels untouched', () => {
        const source = texture(8, 8);
        const neutral: Filter[] = [
            { kind: 'gaussianBlur', radius: 0 },
            { kind: 'unsharpMask', amount: 0, radius: 2, threshold: 0 },
            { kind: 'motionBlur', angle: 0, distance: 1 },
            { kind: 'median', radius: 0 },
            { kind: 'pixelate', cellSize: 1 },
            { kind: 'addNoise', amount: 0, monochrome: false, distribution: 'uniform', seed: 1 },
            { kind: 'smartSharpen', amount: 0, radius: 2, noise: 10, remove: 'gaussian', angle: 0 },
            { kind: 'surfaceBlur', radius: 0, threshold: 15 },
            { ...SHADOWS_HIGHLIGHTS, shadowsAmount: 0, highlightsAmount: 0 },
            { ...cameraRaw({}), vignetteMidpoint: 90, vignetteFeather: 0, grainSize: 80 }
        ];
        for (const filter of neutral) {
            expect(isNeutralFilter(filter), filter.kind).toBe(true);
            expect(filterReach(filter), filter.kind).toBe(0);
            expect(filtered(source, filter).data, filter.kind).toEqual(source.data);
        }
    });
});

describe('Gaussian blur', () => {
    /** Three box blurs approximate a Gaussian when their variances add up to σ². */
    it.each([3, 10, 40])('windows for σ = %s give the same variance', (sigma) => {
        const variance = gaussianBoxes(sigma).reduce(
            (sum, radius) => sum + ((2 * radius + 1) ** 2 - 1) / 12,
            0
        );
        expect(Math.abs(variance - sigma * sigma) / (sigma * sigma)).toBeLessThan(0.15);
    });

    it.each([0.6, 1, 2.5])(
        'the kernel for σ = %s is normalized, symmetric and has the same variance',
        (sigma) => {
            const kernel = gaussianKernel(sigma);
            const radius = (kernel.length - 1) / 2;
            let sum = 0;
            let variance = 0;
            for (let i = 0; i < kernel.length; i++) {
                sum += kernel[i];
                variance += kernel[i] * (i - radius) ** 2;
                expect(kernel[i]).toBeCloseTo(kernel[kernel.length - 1 - i], 12);
            }
            expect(sum).toBeCloseTo(1, 12);
            expect(Math.abs(variance - sigma * sigma) / (sigma * sigma)).toBeLessThan(0.05);
        }
    );

    it('a single-tone image stays itself at the frame edge too', () => {
        const source = image(9, 7, () => [40, 120, 200, 255]);
        expect(filtered(source, { kind: 'gaussianBlur', radius: 5 }).data).toEqual(source.data);
    });

    it('a dot spreads symmetrically and loses no brightness', () => {
        const source = image(21, 21, (x, y) =>
            x === 10 && y === 10 ? [0, 0, 0, 255] : [0, 0, 0, 0]
        );
        const result = filtered(source, { kind: 'gaussianBlur', radius: 2 });
        expect(at(result, 8, 10)[3]).toBe(at(result, 12, 10)[3]);
        expect(at(result, 10, 8)[3]).toBe(at(result, 10, 12)[3]);
        expect(at(result, 10, 10)[3]).toBeLessThan(255);
        expect(at(result, 10, 10)[3]).toBeGreaterThan(at(result, 12, 10)[3]);
        let total = 0;
        for (let i = 3; i < result.data.length; i += 4) total += result.data[i];
        expect(Math.abs(total - 255)).toBeLessThanOrEqual(30);
    });

    /** Without premultiplication a transparent black neighbour would darken the edge to maroon. */
    it('the edge of an opaque area does not darken from transparent neighbors', () => {
        const source = image(12, 1, (x) => (x < 6 ? [255, 0, 0, 255] : [0, 0, 0, 0]));
        const result = filtered(source, { kind: 'gaussianBlur', radius: 2 });
        for (let x = 0; x < 12; x++) {
            const [r, g, b, a] = at(result, x, 0);
            if (a === 0) continue;
            expect([r, g, b]).toEqual([255, 0, 0]);
        }
        expect(at(result, 6, 0)[3]).toBeGreaterThan(0);
        expect(at(result, 5, 0)[3]).toBeLessThan(255);
    });
});

describe('unsharp mask', () => {
    const edge = image(16, 3, (x) => (x < 8 ? [60, 60, 60, 255] : [180, 180, 180, 255]));

    it('a step gets overshoot on both sides, a flat area does not change', () => {
        const result = filtered(edge, {
            kind: 'unsharpMask',
            amount: 100,
            radius: 1.5,
            threshold: 0
        });
        expect(at(result, 7, 1)[0]).toBeLessThan(60);
        expect(at(result, 8, 1)[0]).toBeGreaterThan(180);
        expect(at(result, 0, 1)).toEqual([60, 60, 60, 255]);
        expect(at(result, 15, 1)).toEqual([180, 180, 180, 255]);
    });

    it('a step below the threshold is left alone', () => {
        const result = filtered(edge, {
            kind: 'unsharpMask',
            amount: 300,
            radius: 1.5,
            threshold: 200
        });
        expect(result.data).toEqual(edge.data);
    });

    it('on a semi-transparent edge alpha stays, and the color does not go beyond it', () => {
        const source = image(10, 1, (x) => (x < 5 ? [255, 255, 255, 255] : [255, 255, 255, 40]));
        const result = filtered(source, {
            kind: 'unsharpMask',
            amount: 500,
            radius: 2,
            threshold: 0
        });
        for (let x = 0; x < 10; x++) {
            expect(at(result, x, 0)).toEqual([255, 255, 255, x < 5 ? 255 : 40]);
        }
    });
});

describe('motion blur', () => {
    const dot = image(15, 15, (x, y) =>
        x === 7 && y === 7 ? [255, 255, 255, 255] : [0, 0, 0, 255]
    );

    it('at a zero angle it smears only along the row', () => {
        const result = filtered(dot, { kind: 'motionBlur', angle: 0, distance: 5 });
        expect(at(result, 5, 7)[0]).toBe(at(result, 9, 7)[0]);
        expect(at(result, 5, 7)[0]).toBeGreaterThan(0);
        expect(at(result, 7, 6)[0]).toBe(0);
        expect(at(result, 7, 8)[0]).toBe(0);
    });

    it('at a right angle only along the column', () => {
        const result = filtered(dot, { kind: 'motionBlur', angle: 90, distance: 5 });
        expect(at(result, 7, 5)[0]).toBeGreaterThan(0);
        expect(at(result, 6, 7)[0]).toBe(0);
    });

    it('at 45° it goes along the diagonal', () => {
        const result = filtered(dot, { kind: 'motionBlur', angle: 45, distance: 6 });
        expect(at(result, 8, 6)[0]).toBeGreaterThan(0);
        expect(at(result, 6, 8)[0]).toBeGreaterThan(0);
        expect(at(result, 8, 8)[0]).toBe(0);
    });
});

describe('median', () => {
    it('removes a single dot and does not blur a step', () => {
        const source = image(11, 11, (x, y) =>
            x === 3 && y === 5
                ? [255, 255, 255, 255]
                : x < 6
                  ? [20, 20, 20, 255]
                  : [200, 200, 200, 255]
        );
        const result = filtered(source, { kind: 'median', radius: 1 });
        expect(at(result, 3, 5)).toEqual([20, 20, 20, 255]);
        expect(at(result, 5, 5)).toEqual([20, 20, 20, 255]);
        expect(at(result, 6, 5)).toEqual([200, 200, 200, 255]);
    });
});

describe('noise', () => {
    const gray = image(16, 16, () => [128, 128, 128, 200]);

    it('is the same on every recomputation and leaves alpha unchanged', () => {
        const filter = defaultFilter('addNoise');
        const first = filtered(gray, filter);
        expect(filtered(gray, filter).data).toEqual(first.data);
        for (let i = 3; i < first.data.length; i += 4) expect(first.data[i]).toBe(200);
        expect(first.data).not.toEqual(gray.data);
    });

    it('monochromatic shifts the three channels equally', () => {
        const result = filtered(gray, {
            kind: 'addNoise',
            amount: 30,
            monochrome: true,
            distribution: 'gaussian',
            seed: 7
        });
        for (let i = 0; i < result.data.length; i += 4) {
            expect(result.data[i + 1]).toBe(result.data[i]);
            expect(result.data[i + 2]).toBe(result.data[i]);
        }
    });

    it('uniform stays within its amplitude', () => {
        const result = filtered(gray, {
            kind: 'addNoise',
            amount: 20,
            monochrome: false,
            distribution: 'uniform',
            seed: 3
        });
        for (let i = 0; i < result.data.length; i += 4) {
            expect(Math.abs(result.data[i] - 128)).toBeLessThanOrEqual(Math.ceil(20 * 1.275));
        }
    });
});

describe('pixelate', () => {
    it('a cell is filled with the average of its pixels', () => {
        const source = image(4, 2, (x) => (x < 2 ? [0, 0, 0, 255] : [100, 200, 40, 255]));
        const result = filtered(source, { kind: 'pixelate', cellSize: 4 });
        for (let x = 0; x < 4; x++) expect(at(result, x, 0)).toEqual([50, 100, 20, 255]);
    });
});

function flat(value: number, width = 12, height = 12): PixelImage {
    return image(width, height, () => [value, value, value, 255]);
}

const edge = image(24, 3, (x) => (x < 12 ? [60, 60, 60, 255] : [180, 180, 180, 255]));

describe('high pass', () => {
    it('a flat area becomes gray 128, a step diverges from it on both sides', () => {
        expect(at(filtered(flat(40), { kind: 'highPass', radius: 3 }), 5, 5)).toEqual([
            128, 128, 128, 255
        ]);
        const result = filtered(edge, { kind: 'highPass', radius: 2 });
        expect(at(result, 11, 1)[0]).toBeLessThan(128);
        expect(at(result, 12, 1)[0]).toBeGreaterThan(128);
        expect(at(result, 0, 1)[0]).toBe(128);
    });
});

describe('smart sharpen', () => {
    const faint = image(24, 3, (x) => (x < 12 ? [100, 100, 100, 255] : [104, 104, 104, 255]));
    const sharpen = (noise: number): Extract<Filter, { kind: 'smartSharpen' }> => ({
        kind: 'smartSharpen',
        amount: 200,
        radius: 1.5,
        noise,
        remove: 'gaussian',
        angle: 0
    });

    /** A soft threshold suppresses a difference of a couple of levels and passes a large step. */
    it('"reduce noise" suppresses a weak step and leaves a strong one', () => {
        expect(filtered(faint, sharpen(0)).data).not.toEqual(faint.data);
        const quiet = filtered(faint, sharpen(100));
        for (let x = 0; x < 24; x++) {
            expect(Math.abs(at(quiet, x, 1)[0] - at(faint, x, 1)[0])).toBeLessThanOrEqual(1);
        }
        const strong = filtered(edge, sharpen(100));
        expect(at(strong, 11, 1)[0]).toBeLessThan(50);
        expect(at(strong, 12, 1)[0]).toBeGreaterThan(190);
    });

    it('motion blur at a zero angle sharpens only across the row', () => {
        const rows = image(12, 12, (_, y) => (y < 6 ? [60, 60, 60, 255] : [180, 180, 180, 255]));
        const motion: Filter = { ...sharpen(0), remove: 'motion', radius: 3 };
        expect(filtered(rows, motion).data).toEqual(rows.data);
        expect(filtered(rows, { ...motion, angle: 90 }).data).not.toEqual(rows.data);
    });
});

describe('surface blur', () => {
    it('a step above the threshold stays, fine noise is smoothed', () => {
        const source = image(16, 16, (x, y) => {
            const ripple = (x + y) % 2 === 0 ? 4 : -4;
            return x < 8 ? [40 + ripple, 40, 40, 255] : [200 + ripple, 200, 200, 255];
        });
        const result = filtered(source, { kind: 'surfaceBlur', radius: 2, threshold: 15 });
        for (let y = 0; y < 16; y++) {
            for (let x = 0; x < 16; x++) {
                const red = at(result, x, y)[0];
                expect(Math.abs(red - (x < 8 ? 40 : 200))).toBeLessThanOrEqual(2);
            }
        }
    });

    it('transparent neighbors do not bleed into the color, alpha does not change', () => {
        const source = image(10, 3, (x) => (x < 5 ? [255, 0, 0, 255] : [0, 0, 0, 0]));
        const result = filtered(source, { kind: 'surfaceBlur', radius: 3, threshold: 255 });
        for (let x = 0; x < 5; x++) expect(at(result, x, 1)).toEqual([255, 0, 0, 255]);
        for (let x = 5; x < 10; x++) expect(at(result, x, 1)[3]).toBe(0);
    });
});

describe('shadows and highlights', () => {
    it('shadows lift the dark areas, black and white stay in place', () => {
        const filter = { ...SHADOWS_HIGHLIGHTS, highlightsAmount: 0 };
        expect(at(filtered(flat(40), filter), 5, 5)[0]).toBeGreaterThan(48);
        expect(at(filtered(flat(0), filter), 5, 5)[0]).toBe(0);
        expect(at(filtered(flat(255), filter), 5, 5)[0]).toBe(255);
    });

    it('highlights lower the light areas, tone limits how far the edit reaches', () => {
        const filter = { ...SHADOWS_HIGHLIGHTS, shadowsAmount: 0, highlightsAmount: 100 };
        expect(at(filtered(flat(230), filter), 5, 5)[0]).toBeLessThan(215);
        expect(at(filtered(flat(40), filter), 5, 5)[0]).toBe(40);
        const narrow = { ...SHADOWS_HIGHLIGHTS, shadowsTone: 10, highlightsAmount: 0 };
        expect(at(filtered(flat(128), narrow), 5, 5)[0]).toBe(128);
    });
});

describe('Camera Raw', () => {
    function linearLuma([r, g, b]: number[]): number {
        return (
            0.2126 * srgbToLinear(r / 255) +
            0.7152 * srgbToLinear(g / 255) +
            0.0722 * srgbToLinear(b / 255)
        );
    }

    it('exposure is a 2^stops multiplier in linear light', () => {
        const result = at(filtered(flat(118), cameraRaw({ exposure: 1 })), 5, 5);
        const expected = 255 * linearToSrgb(2 * srgbToLinear(118 / 255));
        for (const channel of result.slice(0, 3)) {
            expect(Math.abs(channel - expected)).toBeLessThanOrEqual(1);
        }
    });

    /** White balance is luminance-normalised: grey changes colour but not lightness. */
    it('temperature and tint shift the color of gray without changing its luminance', () => {
        const source = flat(128);
        const warm = at(filtered(source, cameraRaw({ temperature: 60 })), 5, 5);
        const cool = at(filtered(source, cameraRaw({ temperature: -60 })), 5, 5);
        const magenta = at(filtered(source, cameraRaw({ tint: 60 })), 5, 5);
        expect(warm[0]).toBeGreaterThan(warm[2] + 10);
        expect(cool[2]).toBeGreaterThan(cool[0] + 10);
        expect(magenta[1]).toBeLessThan(Math.min(magenta[0], magenta[2]) - 5);
        for (const pixel of [warm, cool, magenta]) {
            expect(linearLuma(pixel)).toBeCloseTo(linearLuma([128, 128, 128]), 2);
        }
    });

    it('contrast spreads tones away from 18 % gray, whites and blacks move the ends', () => {
        const contrast = cameraRaw({ contrast: 100 });
        expect(at(filtered(flat(40), contrast), 5, 5)[0]).toBeLessThan(35);
        expect(at(filtered(flat(200), contrast), 5, 5)[0]).toBeGreaterThan(210);
        expect(Math.abs(at(filtered(flat(117), contrast), 5, 5)[0] - 117)).toBeLessThanOrEqual(1);
        expect(at(filtered(flat(255), cameraRaw({ whites: -100 })), 5, 5)[0]).toBeLessThan(200);
        expect(at(filtered(flat(0), cameraRaw({ blacks: 100 })), 5, 5)[0]).toBeGreaterThan(30);
    });

    it('shadows lift the dark areas, highlights lower the light areas, and they do not affect each other', () => {
        const shadows = cameraRaw({ shadows: 100 });
        expect(at(filtered(flat(40), shadows), 5, 5)[0]).toBeGreaterThan(52);
        expect(at(filtered(flat(0), shadows), 5, 5)[0]).toBe(0);
        expect(at(filtered(flat(235), shadows), 5, 5)[0]).toBe(235);
        const highlights = cameraRaw({ highlights: -100 });
        expect(at(filtered(flat(235), highlights), 5, 5)[0]).toBeLessThan(215);
        expect(at(filtered(flat(40), highlights), 5, 5)[0]).toBe(40);
    });

    /** Clarity and texture amplify the difference from the neighbourhood, so flat areas stay. */
    it('clarity and texture leave flat areas alone and strengthen a step', () => {
        for (const settings of [{ clarity: 100 }, { texture: 100 }]) {
            expect(filtered(flat(100), cameraRaw(settings)).data).toEqual(flat(100).data);
            const result = filtered(edge, cameraRaw(settings));
            expect(at(result, 11, 1)[0]).toBeLessThan(60);
            expect(at(result, 12, 1)[0]).toBeGreaterThan(180);
        }
    });

    it('dehaze darkens haze, a negative value adds it', () => {
        const hazy = image(12, 12, () => [200, 205, 210, 255]);
        const cleared = at(filtered(hazy, cameraRaw({ dehaze: 60 })), 5, 5);
        for (let channel = 0; channel < 3; channel++) {
            expect(cleared[channel]).toBeLessThan(at(hazy, 5, 5)[channel] - 20);
        }
        expect(at(filtered(flat(40), cameraRaw({ dehaze: -100 })), 5, 5)[0]).toBeGreaterThan(100);
    });

    it('the vignette leaves the frame center alone and darkens or lightens the corners', () => {
        const source = flat(128, 41, 31);
        const dark = filtered(source, cameraRaw({ vignetteAmount: -100 }));
        const light = filtered(source, cameraRaw({ vignetteAmount: 100 }));
        expect(at(dark, 20, 15)).toEqual([128, 128, 128, 255]);
        expect(at(dark, 0, 0)[0]).toBeLessThan(40);
        expect(at(light, 0, 0)[0]).toBeGreaterThan(220);
        const late = filtered(source, cameraRaw({ vignetteAmount: -100, vignetteMidpoint: 100 }));
        expect(at(late, 8, 6)[0]).toBeGreaterThan(at(dark, 8, 6)[0]);
    });

    /** The viewport copy is half the document size; the vignette uses the document frame. */
    it('the vignette in a downscaled copy matches the document', () => {
        const filter = cameraRaw({ vignetteAmount: -80, vignetteRoundness: -50 });
        const whole = filtered(flat(128, 40, 30), filter);
        const copy = flat(128, 20, 15);
        applyFilter(copy, filter, { x: 0, y: 0, scale: 0.5 }, { width: 40, height: 30 });
        for (const [x, y] of [
            [0, 0],
            [5, 3],
            [10, 7],
            [19, 14]
        ]) {
            expect(Math.abs(at(copy, x, y)[0] - at(whole, 2 * x, 2 * y)[0])).toBeLessThanOrEqual(8);
        }
    });

    it('grain is the same on every recomputation and changes neither alpha nor the mean', () => {
        const source = image(32, 32, () => [128, 128, 128, 200]);
        const filter = cameraRaw({ grainAmount: 80 });
        const first = filtered(source, filter);
        expect(filtered(source, filter).data).toEqual(first.data);
        expect(first.data).not.toEqual(source.data);
        let sum = 0;
        for (let i = 0; i < first.data.length; i += 4) {
            expect(first.data[i + 3]).toBe(200);
            expect(first.data[i + 1]).toBe(first.data[i]);
            sum += first.data[i];
        }
        expect(Math.abs(sum / (32 * 32) - 128)).toBeLessThan(4);
    });
});

interface Area {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * Compares the interior of a separately filtered window with the same area of the document.
 * The window is padded by `filterReach`, as the viewport copy does.
 */
function windowAndDocument(
    full: PixelImage,
    window: Area,
    filter: Filter,
    margin: number
): { ofWindow: number[]; ofDocument: number[] } {
    const left = window.x - margin;
    const top = window.y - margin;
    const piece = crop(full, left, top, window.width + margin * 2, window.height + margin * 2);
    applyFilter(
        piece,
        filter,
        { x: left, y: top, scale: 1 },
        { width: full.width, height: full.height }
    );
    const whole = filtered(full, filter);
    const ofWindow: number[] = [];
    const ofDocument: number[] = [];
    for (let y = 0; y < window.height; y++) {
        for (let x = 0; x < window.width; x++) {
            ofWindow.push(...at(piece, x + margin, y + margin));
            ofDocument.push(...at(whole, window.x + x, window.y + y));
        }
    }
    return { ofWindow, ofDocument };
}

describe('screen copy window', () => {
    const full = texture(64, 48);
    const window = { x: 20, y: 14, width: 24, height: 18 };
    const inner = (filter: Filter, margin: number) =>
        windowAndDocument(full, window, filter, margin);

    it.each(SPATIAL)('$kind with a window margin matches the document', (filter) => {
        const { ofWindow, ofDocument } = inner(filter, filterReach(filter));
        expect(ofWindow).toEqual(ofDocument);
    });

    it.each(SPATIAL)('$kind without a margin gives a seam', (filter) => {
        const { ofWindow, ofDocument } = inner(filter, 0);
        expect(ofWindow).not.toEqual(ofDocument);
    });

    it('noise in the window is the same as in the document', () => {
        const filter = defaultFilter('addNoise');
        expect(filterReach(filter)).toBe(0);
        const { ofWindow, ofDocument } = inner(filter, 0);
        expect(ofWindow).toEqual(ofDocument);
    });

    it('the Camera Raw vignette and grain in the window are the same as in the document', () => {
        const filter = cameraRaw({ vignetteAmount: -60, grainAmount: 70, saturation: 30 });
        expect(filterReach(filter)).toBe(0);
        const { ofWindow, ofDocument } = inner(filter, 0);
        expect(ofWindow).toEqual(ofDocument);
    });

    it('the margin grows with the radius and is counted in document pixels at any scale', () => {
        const small = filterReach({ kind: 'gaussianBlur', radius: 2 });
        const large = filterReach({ kind: 'gaussianBlur', radius: 20 });
        expect(large).toBeGreaterThan(small);
        expect(filterReach({ kind: 'gaussianBlur', radius: 20 }, 0.25)).toBeGreaterThanOrEqual(
            Math.ceil(gaussianBoxes(5).reduce((sum, radius) => sum + radius, 0) / 0.25)
        );
    });
});

// The document is larger here: Camera Raw reach is tens of pixels and dehaze stacks with tone.
describe('screen copy window for Camera Raw', () => {
    const full = texture(360, 360);
    const window = { x: 160, y: 165, width: 40, height: 30 };
    const local: Filter[] = [
        cameraRaw({ clarity: 80, shadows: 60, highlights: -50 }),
        cameraRaw({ texture: 70, contrast: 40 }),
        cameraRaw({ dehaze: 50, clarity: -40, temperature: 30, exposure: 0.5 }),
        cameraRaw({ dehaze: 30, texture: -50, vignetteAmount: -40, grainAmount: 50 })
    ];

    it.each(local)('with a window margin matches the document (%#)', (filter) => {
        const margin = filterReach(filter);
        expect(window.x - margin).toBeGreaterThanOrEqual(0);
        expect(window.y + window.height + margin).toBeLessThanOrEqual(full.height);
        const { ofWindow, ofDocument } = windowAndDocument(full, window, filter, margin);
        expect(ofWindow).toEqual(ofDocument);
    });

    it.each(local)('without a margin gives a seam (%#)', (filter) => {
        const { ofWindow, ofDocument } = windowAndDocument(full, window, filter, 0);
        expect(ofWindow).not.toEqual(ofDocument);
    });

    it('without neighborhood edits no margin is needed', () => {
        expect(
            filterReach(cameraRaw({ exposure: 1, contrast: 50, temperature: -20, dehaze: -40 }))
        ).toBe(0);
    });
});

describe('filter from a project', () => {
    it('Camera Raw is clamped back into range, missing fields take defaults', () => {
        const restored = normalizeFilter({
            kind: 'cameraRaw',
            exposure: 99,
            contrast: -500,
            temperature: 'warm',
            seed: 5
        });
        expect(restored).toMatchObject({
            exposure: FILTER_LIMITS.exposure.max,
            contrast: -100,
            temperature: 0,
            vignetteMidpoint: 50,
            grainSize: 25,
            seed: 5
        });
    });

    it('new filters are clamped to their limits', () => {
        expect(normalizeFilter({ kind: 'surfaceBlur', radius: 3.6, threshold: 0 })).toEqual({
            kind: 'surfaceBlur',
            radius: 4,
            threshold: FILTER_LIMITS.surfaceThreshold.min
        });
        expect(
            normalizeFilter({ kind: 'smartSharpen', radius: 900, remove: 'lens', amount: 50 })
        ).toMatchObject({
            radius: FILTER_LIMITS.sharpenRadius.max,
            remove: 'gaussian',
            amount: 50
        });
        expect(normalizeFilter({ kind: 'shadowsHighlights', shadowsAmount: 400 })).toEqual({
            ...defaultFilter('shadowsHighlights'),
            shadowsAmount: 100
        });
    });

    it('out-of-range parameters are clamped back, missing ones take defaults', () => {
        expect(normalizeFilter({ kind: 'gaussianBlur', radius: 1e9 })).toEqual({
            kind: 'gaussianBlur',
            radius: FILTER_LIMITS.radius.max
        });
        expect(normalizeFilter({ kind: 'median', radius: 'many' })).toEqual(
            defaultFilter('median')
        );
        const noise = normalizeFilter({ kind: 'addNoise', amount: 12, seed: 42 });
        expect(noise).toMatchObject({ amount: 12, seed: 42, distribution: 'gaussian' });
    });
});
