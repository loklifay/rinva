import { describe, it, expect } from 'vitest';
import { applyFill, defaultFill, gradientPosition, normalizeFill, type Fill } from './fills';
import { DOCUMENT_FRAME, type PixelImage } from './filters';

function blank(width: number, height: number): PixelImage {
    return { data: new Uint8ClampedArray(width * height * 4), width, height };
}

function at(image: PixelImage, x: number, y: number): number[] {
    const i = (y * image.width + x) * 4;
    return Array.from(image.data.slice(i, i + 4));
}

function gradient(patch: Partial<Extract<Fill, { kind: 'gradientFill' }>>) {
    const base = defaultFill('gradientFill', '#000000', '#ffffff');
    if (base.kind !== 'gradientFill') throw new Error(base.kind);
    return { ...base, ...patch };
}

const DOCUMENT = { width: 100, height: 50 };

describe('fill layer', () => {
    it('a color covers the whole buffer opaquely', () => {
        const image = blank(3, 2);
        applyFill(image, { kind: 'solidFill', color: '#336699' }, DOCUMENT_FRAME, DOCUMENT);
        expect(at(image, 0, 0)).toEqual([0x33, 0x66, 0x99, 255]);
        expect(at(image, 2, 1)).toEqual([0x33, 0x66, 0x99, 255]);
    });

    it('a linear gradient at 0° runs from the left edge to the right', () => {
        const fill = gradient({ angle: 0 });
        expect(gradientPosition(fill, DOCUMENT, 0, 25)).toBeCloseTo(0);
        expect(gradientPosition(fill, DOCUMENT, 50, 0)).toBeCloseTo(0.5);
        expect(gradientPosition(fill, DOCUMENT, 100, 49)).toBeCloseTo(1);
    });

    it('a linear gradient at 90° runs from bottom to top', () => {
        const fill = gradient({ angle: 90 });
        expect(gradientPosition(fill, DOCUMENT, 30, 50)).toBeCloseTo(0);
        expect(gradientPosition(fill, DOCUMENT, 30, 0)).toBeCloseTo(1);
    });

    it('scale shrinks the gradient toward the center', () => {
        const fill = gradient({ angle: 0, scale: 50 });
        expect(gradientPosition(fill, DOCUMENT, 25, 0)).toBeCloseTo(0);
        expect(gradientPosition(fill, DOCUMENT, 75, 0)).toBeCloseTo(1);
    });

    it('radial, reflected and diamond gradients start at the document center', () => {
        for (const style of ['radial', 'reflected', 'diamond'] as const) {
            const fill = gradient({ style, angle: 0 });
            expect(gradientPosition(fill, DOCUMENT, 50, 25), style).toBeCloseTo(0);
            expect(gradientPosition(fill, DOCUMENT, 100, 25), style).toBeCloseTo(1);
        }
        expect(
            gradientPosition(gradient({ style: 'reflected', angle: 0 }), DOCUMENT, 0, 0)
        ).toBeCloseTo(1);
    });

    it('an angle gradient sweeps a full circle around the center from the angle direction', () => {
        const fill = gradient({ style: 'angle', angle: 0 });
        expect(gradientPosition(fill, DOCUMENT, 90, 25)).toBeCloseTo(0);
        expect(gradientPosition(fill, DOCUMENT, 50, 0)).toBeCloseTo(0.25);
        expect(gradientPosition(fill, DOCUMENT, 10, 25)).toBeCloseTo(0.5);
    });

    it('reverse swaps the ends', () => {
        const straight = blank(100, 1);
        applyFill(straight, gradient({ angle: 0 }), DOCUMENT_FRAME, DOCUMENT);
        const reversed = blank(100, 1);
        applyFill(reversed, gradient({ angle: 0, reverse: true }), DOCUMENT_FRAME, DOCUMENT);
        expect(at(straight, 0, 0)[0]).toBeLessThan(10);
        expect(at(reversed, 0, 0)[0]).toBeGreaterThan(245);
    });

    it('a piece filled with its own position in the document matches the document', () => {
        // This is how screen copies and partial builds fill.
        const fill = gradient({ style: 'radial', angle: 30 });
        const whole = blank(DOCUMENT.width, DOCUMENT.height);
        applyFill(whole, fill, DOCUMENT_FRAME, DOCUMENT);
        const part = blank(13, 9);
        applyFill(part, fill, { x: 61, y: 17, scale: 1 }, DOCUMENT);

        for (let y = 0; y < part.height; y++) {
            for (let x = 0; x < part.width; x++) {
                expect(at(part, x, y)).toEqual(at(whole, x + 61, y + 17));
            }
        }
    });

    it('is read from a project with limits and default values', () => {
        expect(
            normalizeFill({ kind: 'gradientFill', scale: 900, stops: [] } as unknown as Fill & {
                [key: string]: unknown;
            })
        ).toEqual(gradient({ scale: 150 }));
        expect(
            normalizeFill({ kind: 'patternFill', pattern: 'missing' } as unknown as Fill & {
                [key: string]: unknown;
            })
        ).toEqual(defaultFill('patternFill'));
        expect(
            normalizeFill({ kind: 'solidFill', color: 'red' } as unknown as Fill & {
                [key: string]: unknown;
            })
        ).toEqual(defaultFill('solidFill'));
    });
});
