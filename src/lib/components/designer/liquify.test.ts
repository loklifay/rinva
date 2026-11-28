import { describe, it, expect } from 'vitest';
import type { LiquifyMode } from '#lib/types/designer.js';
import type { PixelImage } from './filters';
import { applyDab, createField, renderField, type LiquifyDab } from './liquify';

const SIZE = 40;

function image(fill: (x: number, y: number) => [number, number, number, number]): PixelImage {
    const data = new Uint8ClampedArray(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) data.set(fill(x, y), (y * SIZE + x) * 4);
    }
    return { data, width: SIZE, height: SIZE };
}

function dab(mode: LiquifyMode, patch: Partial<LiquifyDab> = {}): LiquifyDab {
    return { x: 20.5, y: 20.5, radius: 10, strength: 1, mode, dragX: 0, dragY: 0, ...patch };
}

function rendered(source: PixelImage, field: ReturnType<typeof createField>): PixelImage {
    const data = new Uint8ClampedArray(source.data.length);
    renderField(source, field, { x: 0, y: 0, width: SIZE, height: SIZE }, data);
    return { ...source, data };
}

function at(target: PixelImage, x: number, y: number): number[] {
    const i = (y * target.width + x) * 4;
    return Array.from(target.data.slice(i, i + 4));
}

/** Red column on black, to show where content moved. */
const stripe = image((x) => (x === 20 ? [255, 0, 0, 255] : [0, 0, 0, 255]));

describe('displacement field', () => {
    it('a zero field returns the source unchanged', () => {
        expect(rendered(stripe, createField(SIZE, SIZE)).data).toEqual(stripe.data);
    });

    it('a push drags the content along with the brush', () => {
        const field = createField(SIZE, SIZE);
        applyDab(field, dab('push', { dragX: 3 }));
        const result = rendered(stripe, field);

        expect(at(result, 23, 20)[0]).toBeGreaterThan(100);
        expect(at(result, 20, 20)[0]).toBeLessThan(50);
        expect(at(result, 17, 20)[0]).toBe(0);
    });

    it('the field is untouched beyond the brush radius', () => {
        const field = createField(SIZE, SIZE);
        const rect = applyDab(field, dab('push', { dragX: 3 }));

        expect(rect).toEqual({ x: 10, y: 10, width: 21, height: 21 });
        expect(field.dx[5 * SIZE + 5]).toBe(0);
        expect(field.dx[20 * SIZE + 31]).toBe(0);
    });

    it('bloat takes pixels closer to the center, pucker takes them farther from it', () => {
        const bloat = createField(SIZE, SIZE);
        applyDab(bloat, dab('bloat'));
        const pucker = createField(SIZE, SIZE);
        applyDab(pucker, dab('pucker'));
        const right = 20 * SIZE + 25;

        expect(bloat.dx[right]).toBeLessThan(0);
        expect(pucker.dx[right]).toBeGreaterThan(0);
        expect(bloat.dx[right]).toBeCloseTo(-pucker.dx[right], 6);
    });

    it('two consecutive pushes move farther than one', () => {
        const once = createField(SIZE, SIZE);
        applyDab(once, dab('push', { dragX: 2 }));
        const twice = createField(SIZE, SIZE);
        applyDab(twice, dab('push', { dragX: 2 }));
        applyDab(twice, dab('push', { dragX: 2 }));
        const center = 20 * SIZE + 20;

        expect(twice.dx[center]).toBeLessThan(once.dx[center] * 1.9);
        expect(twice.dx[center]).toBeLessThan(once.dx[center]);
    });

    it('reconstruct reduces the displacement by the brush strength', () => {
        const field = createField(SIZE, SIZE);
        applyDab(field, dab('push', { dragX: 4 }));
        const center = 20 * SIZE + 20;
        const before = field.dx[center];
        applyDab(field, dab('reconstruct', { strength: 0.5 }));

        expect(field.dx[center]).toBeCloseTo(before * 0.5, 6);
        applyDab(field, dab('reconstruct'));
        expect(field.dx[center]).toBeCloseTo(0, 6);
        expect(at(rendered(stripe, field), 20, 20)).toEqual([255, 0, 0, 255]);
    });

    it('zero strength changes nothing', () => {
        const field = createField(SIZE, SIZE);
        applyDab(field, dab('bloat', { strength: 0 }));
        expect(field.dx.every((value) => value === 0)).toBe(true);
    });
});

describe('resampling', () => {
    it('between an opaque and a transparent pixel the color does not darken, the alpha is shared', () => {
        const edge = image((x) => (x < 20 ? [255, 0, 0, 255] : [0, 0, 0, 0]));
        const field = createField(SIZE, SIZE);
        field.dx[10 * SIZE + 19] = 0.5;
        const result = rendered(edge, field);

        expect(at(result, 19, 10)).toEqual([255, 0, 0, 128]);
    });
});
