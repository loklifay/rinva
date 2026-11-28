import { describe, it, expect } from 'vitest';
import {
    DEFAULT_PATTERN,
    MAX_PATTERN_SIDE,
    PATTERN_IDS,
    fillPattern,
    flattenRegion,
    newUserPatternId,
    patternTile,
    registerUserPattern,
    type PatternRef
} from './patterns';
import { normalizeCorrection } from './corrections';
import { normalizeLayerStyle } from './layerStyleFormat';
import { DOCUMENT_FRAME, type PixelImage } from './filters';

function blank(width: number, height: number): PixelImage {
    return { data: new Uint8ClampedArray(width * height * 4), width, height };
}

function at(image: PixelImage, x: number, y: number): number[] {
    const i = (y * image.width + x) * 4;
    return Array.from(image.data.slice(i, i + 4));
}

describe('patterns', () => {
    it('tiles are opaque and not a single flat color', () => {
        for (const id of PATTERN_IDS) {
            const tile = patternTile(id);
            const tones = new Set<number>();
            for (let i = 0; i < tile.data.length; i += 4) {
                expect(tile.data[i + 3]).toBe(255);
                tones.add(tile.data[i]);
            }
            expect(tones.size).toBeGreaterThan(1);
        }
    });

    it('a piece filled with its own position in the document matches the document', () => {
        const whole = blank(40, 30);
        fillPattern(whole, 'bricks', DOCUMENT_FRAME, 150);
        const part = blank(13, 9);
        fillPattern(part, 'bricks', { x: 17, y: 11, scale: 1 }, 150);

        for (let y = 0; y < part.height; y++) {
            for (let x = 0; x < part.width; x++) {
                expect(at(part, x, y)).toEqual(at(whole, x + 17, y + 11));
            }
        }
    });

    it('a downscaled copy samples the pattern at the same document points', () => {
        const whole = blank(32, 32);
        fillPattern(whole, 'checker', DOCUMENT_FRAME, 100);
        const half = blank(16, 16);
        fillPattern(half, 'checker', { x: 0, y: 0, scale: 0.5 }, 100);

        for (let y = 0; y < half.height; y++) {
            for (let x = 0; x < half.width; x++) {
                expect(at(half, x, y)).toEqual(at(whole, x * 2 + 1, y * 2 + 1));
            }
        }
    });

    it('scale stretches the tile', () => {
        const normal = blank(16, 1);
        fillPattern(normal, 'checker', DOCUMENT_FRAME, 100);
        const doubled = blank(32, 1);
        fillPattern(doubled, 'checker', DOCUMENT_FRAME, 200);

        for (let x = 0; x < 16; x++) expect(at(doubled, x * 2, 0)).toEqual(at(normal, x, 0));
    });
});

describe('user patterns', () => {
    /** Document whose pixels encode their own coordinates in red and green. */
    function coordinates(width: number, height: number): PixelImage {
        const image = blank(width, height);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                image.data.set([x, y, 0, 255], (y * width + x) * 4);
            }
        }
        return image;
    }

    it('a tile from a selection starts at the selection corner and tiles from the document origin', () => {
        const document = coordinates(40, 30);
        const tile = flattenRegion(document, { x: 10, y: 5, width: 6, height: 4 });
        if (!tile) throw new Error('no tile');
        const id = newUserPatternId();
        registerUserPattern({ id, name: 'Checks', tile });

        const filled = blank(20, 12);
        fillPattern(filled, id, DOCUMENT_FRAME, 100);

        expect([tile.width, tile.height]).toEqual([6, 4]);
        expect(at(filled, 0, 0)).toEqual([10, 5, 0, 255]);
        expect(at(filled, 6, 4)).toEqual([10, 5, 0, 255]);
        expect(at(filled, 5, 3)).toEqual([15, 8, 0, 255]);
    });

    it('transparent pixels are composited over white and a large tile is downscaled to the limit', () => {
        const document = blank(1000, 10);
        const tile = flattenRegion(document, { x: 0, y: 0, width: 1000, height: 10 });

        expect(tile?.width).toBe(MAX_PATTERN_SIDE);
        expect(tile?.height).toBe(5);
        expect(tile && at(tile, 0, 0)).toEqual([255, 255, 255, 255]);
        expect(flattenRegion(document, { x: 2000, y: 0, width: 10, height: 10 })).toBeNull();
    });

    it('an unknown pattern becomes the default pattern on read and a known one is kept', () => {
        const known = newUserPatternId();
        registerUserPattern({
            id: known,
            name: 'Custom',
            tile: { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) }
        });
        const fill = (pattern: string) =>
            normalizeCorrection({
                kind: 'patternFill',
                pattern: pattern as PatternRef,
                scale: 100
            });
        const style = normalizeLayerStyle({
            patternOverlay: { enabled: true, pattern: 'user:no-such-pattern' },
            stroke: { enabled: true, fill: 'pattern', pattern: known }
        });

        expect(fill(known)).toEqual({ kind: 'patternFill', pattern: known, scale: 100 });
        expect(fill('user:no-such-pattern')).toEqual({
            kind: 'patternFill',
            pattern: DEFAULT_PATTERN,
            scale: 100
        });
        expect(style?.patternOverlay.pattern).toBe(DEFAULT_PATTERN);
        expect(style?.stroke.pattern).toBe(known);
    });
});
