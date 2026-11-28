import { describe, it, expect } from 'vitest';
import {
    colorRangeCoverage,
    documentPixel,
    pickFor,
    presetWeight,
    sampleColor,
    withSample,
    type ColorRangeOptions
} from './colorRange';
import { screenToDoc } from './viewTransform';

function pixels(...colors: [number, number, number, number][]): Uint8ClampedArray {
    return Uint8ClampedArray.from(colors.flat());
}

function options(overrides: Partial<ColorRangeOptions>): ColorRangeOptions {
    return {
        source: 'sampled',
        samples: [],
        excluded: [],
        fuzziness: 40,
        invert: false,
        ...overrides
    };
}

describe('samples', () => {
    it('the sample itself is fully selected, coverage falls off toward the fuzziness and is zero beyond it', () => {
        const image = pixels([200, 40, 40, 255], [210, 40, 40, 255], [240, 40, 40, 255]);

        const coverage = colorRangeCoverage(
            image,
            options({ samples: [{ r: 200, g: 40, b: 40 }] })
        );

        expect(Array.from(coverage)).toEqual([255, 191, 0]);
    });

    it('zero fuzziness selects only an exact match', () => {
        const image = pixels([10, 10, 10, 255], [11, 10, 10, 255]);

        const coverage = colorRangeCoverage(
            image,
            options({ samples: [{ r: 10, g: 10, b: 10 }], fuzziness: 0 })
        );

        expect(Array.from(coverage)).toEqual([255, 0]);
    });

    it('an added sample widens the range, a subtracted one cuts out of it', () => {
        const image = pixels([0, 0, 255, 255], [0, 255, 0, 255], [0, 0, 240, 255]);
        const blue = { r: 0, g: 0, b: 255 };
        const green = { r: 0, g: 255, b: 0 };

        expect(Array.from(colorRangeCoverage(image, options({ samples: [blue, green] })))).toEqual([
            255, 255, 159
        ]);
        expect(
            Array.from(
                colorRangeCoverage(
                    image,
                    options({ samples: [blue], excluded: [{ r: 0, g: 0, b: 240 }] })
                )
            )
        ).toEqual([96, 0, 0]);
    });

    it('a transparent pixel is not selected, inversion selects everything else', () => {
        const image = pixels([0, 0, 0, 0], [0, 0, 0, 255], [255, 255, 255, 255]);
        const black = { r: 0, g: 0, b: 0 };

        expect(Array.from(colorRangeCoverage(image, options({ samples: [black] })))).toEqual([
            0, 255, 0
        ]);
        expect(
            Array.from(colorRangeCoverage(image, options({ samples: [black], invert: true })))
        ).toEqual([255, 0, 255]);
    });
});

describe('preset ranges', () => {
    it('a hue is selected by its own range and not by the neighbouring one', () => {
        expect(presetWeight('reds', 230, 20, 20)).toBe(1);
        expect(presetWeight('yellows', 230, 230, 20)).toBe(1);
        expect(presetWeight('reds', 230, 230, 20)).toBe(0);
        expect(presetWeight('blues', 20, 20, 230)).toBe(1);
        expect(presetWeight('magentas', 20, 20, 230)).toBe(0);
    });

    it('reds on both sides of hue zero are selected equally', () => {
        expect(presetWeight('reds', 230, 20, 60)).toBeCloseTo(presetWeight('reds', 230, 60, 20));
    });

    it('gray falls into none of the color ranges', () => {
        for (const preset of ['reds', 'greens', 'blues'] as const) {
            expect(presetWeight(preset, 128, 128, 128)).toBe(0);
        }
    });

    it('shadows, midtones and highlights divide the brightness scale', () => {
        expect([0, 128, 255].map((v) => presetWeight('shadows', v, v, v))).toEqual([1, 0, 0]);
        expect([0, 128, 255].map((v) => presetWeight('midtones', v, v, v))).toEqual([0, 1, 0]);
        expect([0, 128, 255].map((v) => presetWeight('highlights', v, v, v))).toEqual([0, 0, 1]);
    });
});

describe('eyedropper sample', () => {
    it('averages the square around the point, skipping transparent pixels', () => {
        const image = pixels([100, 0, 0, 255], [0, 0, 0, 0], [200, 0, 0, 255], [0, 0, 60, 255]);

        expect(sampleColor(image, 2, 2, 0, 0, 1)).toEqual({ r: 100, g: 0, b: 0 });
        expect(sampleColor(image, 2, 2, 1, 1, 3)).toEqual({ r: 100, g: 0, b: 20 });
        expect(sampleColor(pixels([5, 5, 5, 0]), 1, 1, 0, 0, 1)).toBeNull();
    });
});

describe('sample from the document', () => {
    const FRAME = {
        zoom: 4,
        panX: -50,
        panY: -30,
        rotation: 90,
        mirrored: false,
        centerX: 400,
        centerY: 300
    };

    /// Pixel (12, 40) centre, panned by (−37.5, 10.5), zoomed 4x and rotated 90° clockwise,
    /// lies at (−42, −150) from the window centre.
    it('a browser window point maps to a document pixel under view zoom and rotation', () => {
        expect(documentPixel(screenToDoc(FRAME, { x: 358, y: 150 }), 100, 60)).toEqual({
            x: 12,
            y: 40
        });
    });

    it('a point outside the document yields no sample', () => {
        expect(documentPixel({ x: -0.2, y: 5 }, 100, 60)).toBeNull();
        expect(documentPixel({ x: 5, y: 60 }, 100, 60)).toBeNull();
        expect(documentPixel({ x: 99.9, y: 59.9 }, 100, 60)).toEqual({ x: 99, y: 59 });
    });
});

describe('sample collection', () => {
    const RED = { r: 255, g: 0, b: 0 };
    const BLUE = { r: 0, g: 0, b: 255 };
    const START = { samples: [RED], excluded: [BLUE] };
    const NO_KEYS = { shiftKey: false, altKey: false };

    it('Shift adds, Alt subtracts, with no key the selected eyedropper applies', () => {
        expect(pickFor({ shiftKey: true, altKey: false }, 'sample')).toBe('add');
        expect(pickFor({ shiftKey: false, altKey: true }, 'add')).toBe('subtract');
        expect(pickFor(NO_KEYS, 'subtract')).toBe('subtract');
    });

    it('a sample replaces the previous ones, an added one is appended, a subtracted one goes to the subtracted list', () => {
        const green = { r: 0, g: 255, b: 0 };

        expect(withSample(START, green, 'sample')).toEqual({ samples: [green], excluded: [] });
        expect(withSample(START, green, 'add')).toEqual({
            samples: [RED, green],
            excluded: [BLUE]
        });
        expect(withSample(START, green, 'subtract')).toEqual({
            samples: [RED],
            excluded: [BLUE, green]
        });
    });
});
