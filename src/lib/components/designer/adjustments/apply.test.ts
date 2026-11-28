import { describe, it, expect } from 'vitest';
import { applyAdjustment, curveLut } from './apply';
import { gradientTable } from '../gradientGeometry';
import { hslToRgb01 } from '#lib/services/color.js';
import {
    ADJUSTMENT_KINDS,
    defaultAdjustment,
    HUE_RANGES,
    isNeutral,
    neutralHueRanges,
    neutralLevels,
    normalizeAdjustment,
    perChannel,
    type Adjustment,
    type ChannelKey,
    type HueRange,
    type HueShift,
    type LevelsChannel
} from './types';

function pixel(r: number, g: number, b: number, a = 255): Uint8ClampedArray {
    return new Uint8ClampedArray([r, g, b, a]);
}

/** Levels set on one channel; the other channels are neutral. */
function levelsOn(channel: ChannelKey, patch: Partial<LevelsChannel>): Adjustment {
    return {
        kind: 'levels',
        channels: perChannel((key) =>
            key === channel ? { ...neutralLevels(), ...patch } : neutralLevels()
        )
    };
}

function applied(adjustment: Adjustment, input: Uint8ClampedArray): number[] {
    const pixels = new Uint8ClampedArray(input);
    applyAdjustment(pixels, adjustment);
    return Array.from(pixels);
}

describe('neutral values', () => {
    it.each(ADJUSTMENT_KINDS)('adjustment "%s" is created with default parameters', (kind) => {
        expect(defaultAdjustment(kind).kind).toBe(kind);
    });

    it('a neutral adjustment leaves pixels untouched', () => {
        // Excluded kinds have no neutral state or default to a visible effect.
        const parametric = ADJUSTMENT_KINDS.filter(
            (kind) =>
                ![
                    'desaturate',
                    'invert',
                    'threshold',
                    'gradientMap',
                    'posterize',
                    'blackWhite',
                    'photoFilter',
                    'colorLookup'
                ].includes(kind)
        );
        for (const kind of parametric) {
            const adjustment = defaultAdjustment(kind);
            expect(isNeutral(adjustment), kind).toBe(true);
            expect(applied(adjustment, pixel(12, 200, 77)), kind).toEqual([12, 200, 77, 255]);
        }
    });
});

describe('brightness and contrast', () => {
    it('brightness shifts a channel by 2.55 per unit', () => {
        expect(
            applied({ kind: 'brightnessContrast', brightness: 10, contrast: 0 }, pixel(100, 0, 0))
        ).toEqual([126, 26, 26, 255]);
    });

    it('contrast spreads values away from the middle of the scale', () => {
        const result = applied(
            { kind: 'brightnessContrast', brightness: 0, contrast: 50 },
            pixel(200, 128, 50)
        );
        expect(result[0]).toBeGreaterThan(200);
        expect(result[1]).toBe(128);
        expect(result[2]).toBeLessThan(50);
    });

    it('leaves alpha untouched', () => {
        const result = applied(
            { kind: 'brightnessContrast', brightness: 40, contrast: 40 },
            pixel(10, 10, 10, 77)
        );
        expect(result[3]).toBe(77);
    });
});

describe('levels', () => {
    it('stretch the chosen range over the whole scale', () => {
        const levels = levelsOn('rgb', { inputBlack: 50, inputWhite: 200 });
        expect(applied(levels, pixel(50, 125, 200))).toEqual([0, 128, 255, 255]);
    });

    it('gamma raises the midtones without touching the ends', () => {
        const result = applied(levelsOn('rgb', { gamma: 2 }), pixel(0, 128, 255));
        expect(result[0]).toBe(0);
        expect(result[1]).toBeGreaterThan(128);
        expect(result[2]).toBe(255);
    });

    it('per-channel mode touches only its own channel', () => {
        const levels = levelsOn('red', { inputWhite: 128 });
        // 64 in the range 0..128 is exactly half the scale: 127.5, which `Uint8ClampedArray`
        // rounds to even.
        expect(applied(levels, pixel(64, 64, 64))).toEqual([128, 64, 64, 255]);
    });

    it('the composite channel adjusts a color already corrected per channel', () => {
        const levels: Adjustment = {
            kind: 'levels',
            channels: {
                ...perChannel(neutralLevels),
                red: { ...neutralLevels(), inputWhite: 128 },
                rgb: { ...neutralLevels(), outputWhite: 128 }
            }
        };
        // Red 64 is stretched to 128, then the shared channel halves the scale: 64.
        // Green and blue pass only the shared channel: 32.
        expect(applied(levels, pixel(64, 64, 64))).toEqual([64, 32, 32, 255]);
    });

    it('a project with old single-channel levels opens with the same pixels', () => {
        const legacy = normalizeAdjustment({
            kind: 'levels',
            channel: 'red',
            inputBlack: 0,
            inputWhite: 128,
            gamma: 1,
            outputBlack: 0,
            outputWhite: 255
        });
        expect(applied(legacy, pixel(64, 64, 64))).toEqual([128, 64, 64, 255]);
    });
});

describe('curves', () => {
    it('a straight line through the corners changes nothing', () => {
        const lut = curveLut([
            { input: 0, output: 0 },
            { input: 255, output: 255 }
        ]);
        expect(Array.from(lut.slice(0, 4))).toEqual([0, 1, 2, 3]);
        expect(lut[255]).toBe(255);
    });

    it('passes through the given nodes', () => {
        const lut = curveLut([
            { input: 0, output: 0 },
            { input: 128, output: 200 },
            { input: 255, output: 255 }
        ]);
        expect(lut[128]).toBe(200);
        expect(lut[0]).toBe(0);
        expect(lut[255]).toBe(255);
    });

    /** A plain cubic spline dips before the rise on these nodes; a monotone one does not. */
    it('has no dips between rising nodes', () => {
        const lut = curveLut([
            { input: 0, output: 0 },
            { input: 32, output: 8 },
            { input: 64, output: 200 },
            { input: 255, output: 255 }
        ]);
        for (let i = 1; i < 256; i++) {
            expect(lut[i], `step ${i}`).toBeGreaterThanOrEqual(lut[i - 1]);
        }
    });
});

describe('per-pixel adjustments', () => {
    it('invert reflects a channel', () => {
        expect(applied({ kind: 'invert' }, pixel(0, 128, 255))).toEqual([255, 127, 0, 255]);
    });

    it('desaturate reduces a pixel to its luminance', () => {
        const result = applied({ kind: 'desaturate' }, pixel(255, 0, 0));
        expect(result[0]).toBe(result[1]);
        expect(result[1]).toBe(result[2]);
        expect(result[0]).toBe(76);
    });

    it('threshold splits by luminance into black and white', () => {
        expect(applied({ kind: 'threshold', level: 128 }, pixel(255, 255, 255))).toEqual([
            255, 255, 255, 255
        ]);
        expect(applied({ kind: 'threshold', level: 128 }, pixel(10, 10, 10))).toEqual([
            0, 0, 0, 255
        ]);
    });

    it('posterize leaves the given number of levels', () => {
        const posterized = new Set<number>();
        for (let value = 0; value < 256; value++) {
            posterized.add(applied({ kind: 'posterize', levels: 4 }, pixel(value, 0, 0))[0]);
        }
        expect(posterized.size).toBe(4);
        expect([...posterized].sort((a, b) => a - b)).toEqual([0, 85, 170, 255]);
    });

    it('gradient map colors by luminance', () => {
        const map: Adjustment = {
            kind: 'gradientMap',
            stops: [
                { offset: 0, color: '#0000ff' },
                { offset: 1, color: '#ff0000' }
            ]
        };
        expect(applied(map, pixel(0, 0, 0))).toEqual([0, 0, 255, 255]);
        expect(applied(map, pixel(255, 255, 255))).toEqual([255, 0, 0, 255]);
    });

    it('the gradient scale is filled across all 256 steps', () => {
        const lut = gradientTable([
            { offset: 0, color: '#000000' },
            { offset: 1, color: '#ffffff' }
        ]);
        expect(lut[0]).toBe(0);
        expect(lut[255 * 4]).toBe(255);
    });
});

describe('color balance', () => {
    it('shifts shadows and leaves highlights in place', () => {
        const balance: Adjustment = {
            kind: 'colorBalance',
            shadows: { redCyan: 50, greenMagenta: 0, blueYellow: 0 },
            midtones: { redCyan: 0, greenMagenta: 0, blueYellow: 0 },
            highlights: { redCyan: 0, greenMagenta: 0, blueYellow: 0 },
            preserveLuminosity: false
        };
        const dark = applied(balance, pixel(10, 10, 10));
        const bright = applied(balance, pixel(250, 250, 250));
        expect(dark[0]).toBeGreaterThan(10);
        expect(bright[0]).toBe(250);
    });

    it('preserve luminosity keeps the pixel lightness', () => {
        const balance: Adjustment = {
            kind: 'colorBalance',
            shadows: { redCyan: 0, greenMagenta: 0, blueYellow: 0 },
            midtones: { redCyan: 60, greenMagenta: 0, blueYellow: 0 },
            highlights: { redCyan: 0, greenMagenta: 0, blueYellow: 0 },
            preserveLuminosity: true
        };
        const source = pixel(128, 128, 128);
        const result = applied(balance, source);
        const before = 0.299 * 128 + 0.587 * 128 + 0.114 * 128;
        const after = 0.299 * result[0] + 0.587 * result[1] + 0.114 * result[2];
        expect(Math.abs(after - before)).toBeLessThan(2);
    });
});

describe('channel mixer', () => {
    it('swaps channels by the matrix', () => {
        const mixer: Adjustment = {
            kind: 'channelMixer',
            red: { red: 0, green: 100, blue: 0, constant: 0 },
            green: { red: 100, green: 0, blue: 0, constant: 0 },
            blue: { red: 0, green: 0, blue: 100, constant: 0 },
            monochrome: false
        };
        expect(applied(mixer, pixel(10, 200, 30))).toEqual([200, 10, 30, 255]);
    });

    it('monochrome mode sets all channels from a single mix', () => {
        const mixer: Adjustment = {
            kind: 'channelMixer',
            red: { red: 100, green: 0, blue: 0, constant: 0 },
            green: { red: 0, green: 100, blue: 0, constant: 0 },
            blue: { red: 0, green: 0, blue: 100, constant: 0 },
            monochrome: true
        };
        expect(applied(mixer, pixel(10, 200, 30))).toEqual([10, 10, 10, 255]);
    });
});

describe('hue and saturation', () => {
    /** Hue/saturation with global `master` shifts and the shifts of one range. */
    function hueSaturation(
        master: Partial<HueShift>,
        range?: [HueRange, Partial<HueShift>],
        colorize = false
    ): Extract<Adjustment, { kind: 'hueSaturation' }> {
        const ranges = neutralHueRanges();
        if (range) ranges[range[0]] = { ...ranges[range[0]], ...range[1] };
        return {
            kind: 'hueSaturation',
            hue: 0,
            saturation: 0,
            lightness: 0,
            ...master,
            colorize,
            ranges
        };
    }

    it('a 120° hue shift turns red into green', () => {
        const result = applied(hueSaturation({ hue: 120 }), pixel(255, 0, 0));
        expect(result[1]).toBeGreaterThan(240);
        expect(result[0]).toBeLessThan(10);
    });

    it('colorize paints the whole frame in a single hue', () => {
        const colorize = hueSaturation({ hue: 200 }, undefined, true);
        const first = applied(colorize, pixel(255, 0, 0));
        const second = applied(colorize, pixel(0, 255, 0));
        // Both points have equal HSL lightness, so colorize gives them the same colour.
        expect(first).toEqual(second);
    });

    it('a range shift touches only its own hues and leaves gray alone', () => {
        const reds = hueSaturation({}, ['reds', { hue: 120 }]);

        expect(applied(reds, pixel(255, 0, 0))).toEqual(
            applied(hueSaturation({ hue: 120 }), pixel(255, 0, 0))
        );
        expect(applied(reds, pixel(0, 0, 255))).toEqual([0, 0, 255, 255]);
        expect(applied(reds, pixel(128, 128, 128))).toEqual([128, 128, 128, 255]);
    });

    /** Hue wheel at full saturation and 50% lightness, one pixel per `step` degrees. */
    function rainbow(step: number): Uint8ClampedArray {
        const pixels: number[] = [];
        for (let hue = 0; hue < 360; hue += step) {
            const [r, g, b] = hslToRgb01(hue / 360, 1, 0.5);
            pixels.push(r * 255, g * 255, b * 255, 255);
        }
        return new Uint8ClampedArray(pixels);
    }

    /** Largest channel difference between neighbouring pixels, wrapping around. */
    function largestStep(pixels: readonly number[]): number {
        let largest = 0;
        for (let i = 0; i < pixels.length; i += 4) {
            const next = (i + 4) % pixels.length;
            for (let channel = 0; channel < 3; channel++) {
                largest = Math.max(largest, Math.abs(pixels[next + channel] - pixels[i + channel]));
            }
        }
        return largest;
    }

    it('an identical hue rotation in all ranges equals the master one for a saturated color', () => {
        const ranges = neutralHueRanges();
        for (const range of HUE_RANGES) ranges[range] = { ...ranges[range], hue: 30 };
        const everywhere: Adjustment = { ...hueSaturation({}), ranges };

        const master = applied(hueSaturation({ hue: 30 }), rainbow(7));
        applied(everywhere, rainbow(7)).forEach((value, index) =>
            expect(Math.abs(value - master[index])).toBeLessThanOrEqual(1)
        );
    });

    it('grays do not change under any range edit', () => {
        const grays = new Uint8ClampedArray(256 * 4);
        for (let level = 0; level < 256; level++) grays.set([level, level, level, 255], level * 4);
        for (const extreme of [100, -100]) {
            const ranges = neutralHueRanges();
            for (const range of HUE_RANGES) {
                ranges[range] = {
                    ...ranges[range],
                    hue: 180,
                    saturation: extreme,
                    lightness: extreme
                };
            }
            expect(applied({ ...hueSaturation({}), ranges }, grays)).toEqual(Array.from(grays));
        }
    });

    it('on the hue circle a range edit has no breaks, including across 0°', () => {
        const input = rainbow(0.25);
        const reds = hueSaturation({}, ['reds', { hue: 60, saturation: -50, lightness: 40 }]);

        expect(largestStep(Array.from(input))).toBeLessThanOrEqual(2);
        expect(largestStep(applied(reds, input))).toBeLessThanOrEqual(6);
    });

    // HSL saturation of a dark near-grey is high: 6% for (9, 8, 8), 33% for (16, 8, 8).
    // A weight scaled by it would amplify shadow noise.
    it('for near-grays the range shift grows with chroma, without a jump from gray', () => {
        const pale = new Uint8ClampedArray(41 * 4);
        for (let chroma = 0; chroma <= 40; chroma++) pale.set([8 + chroma, 8, 8, 255], chroma * 4);
        const result = applied(
            hueSaturation({}, ['reds', { saturation: 50, lightness: 100 }]),
            pale
        );

        expect(result.slice(0, 4)).toEqual([8, 8, 8, 255]);
        for (let i = 4; i < result.length; i += 4) {
            for (let channel = 0; channel < 3; channel++) {
                expect(Math.abs(result[i + channel] - result[i - 4 + channel])).toBeLessThanOrEqual(
                    3
                );
            }
        }
    });

    it('range saturation multiplies saturation, lightness leads to the extreme channel', () => {
        expect(
            applied(hueSaturation({}, ['reds', { saturation: 50 }]), pixel(191, 64, 64))
        ).toEqual([255, 0, 0, 255]);
        expect(
            applied(hueSaturation({}, ['reds', { saturation: 50 }]), pixel(160, 96, 96))
        ).toEqual([192, 64, 64, 255]);
        expect(applied(hueSaturation({}, ['blues', { lightness: 50 }]), pixel(0, 29, 115))).toEqual(
            [57, 72, 115, 255]
        );
        expect(
            applied(hueSaturation({}, ['blues', { lightness: -50 }]), pixel(102, 128, 204))
        ).toEqual([102, 115, 153, 255]);
    });

    it('shifted bounds move the edit to other hues', () => {
        const reds = hueSaturation({}, ['reds', { lightness: -100 }]);
        const moved: Adjustment = {
            ...reds,
            ranges: { ...reds.ranges, reds: { ...reds.ranges.reds, bounds: [15, 45, 75, 105] } }
        };

        expect(applied(moved, pixel(255, 255, 0))).toEqual([0, 0, 0, 255]);
        expect(applied(moved, pixel(255, 0, 0))).toEqual([255, 0, 0, 255]);
    });

    it('master shifts are computed bit for bit with the old formula', () => {
        const palette = new Uint8ClampedArray([
            255, 0, 0, 255, 200, 120, 40, 255, 30, 60, 90, 255, 128, 128, 128, 255, 250, 250, 10,
            255, 5, 3, 1, 255
        ]);

        expect(
            applied(hueSaturation({ hue: 37, saturation: 25, lightness: -10 }), palette)
        ).toEqual([
            204, 125, 0, 255, 160, 181, 7, 255, 14, 8, 60, 255, 128, 108, 76, 255, 80, 209, 0, 255,
            0, 0, 0, 255
        ]);
        expect(
            applied(
                hueSaturation({ hue: 200, saturation: 30, lightness: 10 }, undefined, true),
                palette
            )
        ).toEqual([
            71, 180, 234, 255, 57, 174, 233, 255, 17, 108, 153, 255, 72, 180, 234, 255, 75, 182,
            235, 255, 5, 36, 51, 255
        ]);
    });

    it('colorize ignores ranges', () => {
        expect(
            applied(hueSaturation({ hue: 30 }, ['reds', { lightness: 50 }], true), pixel(255, 0, 0))
        ).toEqual(applied(hueSaturation({ hue: 30 }, undefined, true), pixel(255, 0, 0)));
    });
});

describe('exposure', () => {
    it('plus one stop doubles the linear light without touching black', () => {
        // sRGB 128 is 0.2159 linear; doubled it is 0.4317, which is 175.6 in sRGB.
        // White clips.
        expect(
            applied({ kind: 'exposure', exposure: 1, offset: 0, gamma: 1 }, pixel(0, 128, 255))
        ).toEqual([0, 176, 255, 255]);
    });

    it('offset raises black, gamma changes the midtones', () => {
        const offset = applied(
            { kind: 'exposure', exposure: 0, offset: 0.1, gamma: 1 },
            pixel(0, 0, 0)
        );
        expect(offset[0]).toBeGreaterThan(80);
        const gamma = applied(
            { kind: 'exposure', exposure: 0, offset: 0, gamma: 2 },
            pixel(0, 128, 255)
        );
        expect(gamma[0]).toBe(0);
        expect(gamma[1]).toBeGreaterThan(128);
        expect(gamma[2]).toBe(255);
    });
});

describe('vibrance', () => {
    it('a pale color is boosted, a saturated one stays', () => {
        const vibrance: Adjustment = { kind: 'vibrance', vibrance: 100, saturation: 0 };
        expect(applied(vibrance, pixel(255, 0, 0))).toEqual([255, 0, 0, 255]);
        const pale = applied(vibrance, pixel(150, 120, 120));
        expect(pale[0] - pale[1]).toBeGreaterThan(30);
    });

    it('saturation −100 gives a gray by luminance', () => {
        expect(
            applied({ kind: 'vibrance', vibrance: 0, saturation: -100 }, pixel(255, 0, 0))
        ).toEqual([76, 76, 76, 255]);
    });
});

describe('black and white', () => {
    const blackWhite = {
        kind: 'blackWhite',
        weights: { reds: 40, yellows: 60, greens: 40, cyans: 60, blues: 20, magentas: 80 },
        tint: false,
        tintColor: '#e1d3b3'
    } satisfies Adjustment;

    it('the primary and secondary colors each take their own weight', () => {
        expect(applied(blackWhite, pixel(255, 0, 0))).toEqual([102, 102, 102, 255]);
        expect(applied(blackWhite, pixel(255, 255, 0))).toEqual([153, 153, 153, 255]);
        expect(applied(blackWhite, pixel(0, 0, 255))).toEqual([51, 51, 51, 255]);
    });

    it('gray stays itself under any weights', () => {
        const extreme: Adjustment = {
            kind: 'blackWhite',
            weights: { reds: 300, yellows: -200, greens: 0, cyans: 300, blues: -200, magentas: 0 },
            tint: false,
            tintColor: '#e1d3b3'
        };
        expect(applied(extreme, pixel(90, 90, 90))).toEqual([90, 90, 90, 255]);
    });

    it('tint paints gray in its own hue', () => {
        const tinted = applied(
            { ...blackWhite, tint: true, tintColor: '#ff0000' },
            pixel(128, 128, 128)
        );
        expect(tinted[0]).toBeGreaterThan(tinted[1]);
        expect(tinted[1]).toBe(tinted[2]);
    });
});

describe('photo filter', () => {
    it('without preserving luminosity it multiplies channels by the transmittance', () => {
        expect(
            applied(
                {
                    kind: 'photoFilter',
                    color: '#ff0000',
                    density: 100,
                    preserveLuminosity: false
                },
                pixel(100, 100, 100)
            )
        ).toEqual([100, 0, 0, 255]);
    });

    it('preserving luminosity restores the Rec. 601 luminance', () => {
        // Luminance after the filter is 29.9; the missing 70.1 is added to every channel.
        expect(
            applied(
                { kind: 'photoFilter', color: '#ff0000', density: 100, preserveLuminosity: true },
                pixel(100, 100, 100)
            )
        ).toEqual([170, 70, 70, 255]);
    });
});

describe('color lookup', () => {
    it('intensity blends the look with the original', () => {
        const full = applied(
            { kind: 'colorLookup', look: 'nightVision', intensity: 100 },
            pixel(128, 128, 128)
        );
        const half = applied(
            { kind: 'colorLookup', look: 'nightVision', intensity: 50 },
            pixel(128, 128, 128)
        );
        expect(full[1]).toBeGreaterThan(full[0]);
        expect(full[1]).toBeGreaterThan(full[2]);
        for (let channel = 0; channel < 3; channel++) {
            expect(Math.abs(half[channel] - (128 + full[channel]) / 2)).toBeLessThanOrEqual(1);
        }
    });
});

describe('selective color', () => {
    function selective(method: 'relative' | 'absolute'): Adjustment {
        const base = defaultAdjustment('selectiveColor');
        if (base.kind !== 'selectiveColor') throw new Error(base.kind);
        return {
            ...base,
            method,
            ranges: { ...base.ranges, reds: { cyan: 100, magenta: 0, yellow: 0, black: 0 } }
        };
    }

    it('the relative method does not add ink where there is none', () => {
        expect(applied(selective('relative'), pixel(255, 0, 0))).toEqual([255, 0, 0, 255]);
        expect(applied(selective('relative'), pixel(200, 50, 50))[0]).toBeLessThan(200);
    });

    it('the absolute method adds ink even to a pure color', () => {
        expect(applied(selective('absolute'), pixel(255, 0, 0))).toEqual([0, 0, 0, 255]);
    });

    it('the reds range leaves gray alone', () => {
        expect(applied(selective('absolute'), pixel(128, 128, 128))).toEqual([128, 128, 128, 255]);
    });
});

describe('reading new adjustments from a project', () => {
    it('missing fields take neutral values, out-of-range ones are clamped back', () => {
        expect(
            normalizeAdjustment({ kind: 'exposure', exposure: 50 } as unknown as Adjustment)
        ).toEqual({ kind: 'exposure', exposure: 20, offset: 0, gamma: 1 });
        expect(normalizeAdjustment({ kind: 'selectiveColor' } as unknown as Adjustment)).toEqual(
            defaultAdjustment('selectiveColor')
        );
        expect(
            normalizeAdjustment({ kind: 'colorLookup', look: 'missing' } as unknown as Adjustment)
        ).toEqual(defaultAdjustment('colorLookup'));
    });

    it('hue and saturation of an old project get neutral ranges', () => {
        expect(
            normalizeAdjustment({
                kind: 'hueSaturation',
                hue: 30,
                saturation: 0,
                lightness: 0,
                colorize: false
            })
        ).toEqual({ ...defaultAdjustment('hueSaturation'), hue: 30 });
    });

    it('ranges without bounds get default bounds and the same result', () => {
        const stored = {
            kind: 'hueSaturation',
            hue: 0,
            saturation: 0,
            lightness: 0,
            colorize: false,
            ranges: { reds: { hue: 40, saturation: -20, lightness: 10 } }
        } as unknown as Adjustment;
        const explicit = defaultAdjustment('hueSaturation');
        if (explicit.kind !== 'hueSaturation') throw new Error(explicit.kind);
        explicit.ranges.reds = { ...explicit.ranges.reds, hue: 40, saturation: -20, lightness: 10 };

        const normalized = normalizeAdjustment(stored);
        expect(normalized).toEqual(explicit);
        const colors = new Uint8ClampedArray([255, 0, 0, 255, 240, 90, 60, 255, 200, 40, 160, 255]);
        expect(applied(normalized, colors)).toEqual(applied(explicit, colors));
    });
});
