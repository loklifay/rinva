import { describe, it, expect } from 'vitest';
import {
    addHueToBounds,
    canonicalHueBounds,
    centerHueBounds,
    hueBoundLabel,
    hueBoundsMask,
    hueBoundsWeight,
    hueBoundsZone,
    moveHueBounds,
    subtractHueFromBounds
} from './hueBounds';
import { defaultHueBounds, HUE_RANGE_CENTERS, HUE_RANGES, nearestHueRange } from './types';

const REDS = defaultHueBounds('reds');

describe('color range bounds', () => {
    it('by default the weight matches that of the fixed ranges', () => {
        const fixed = (hue: number, center: number) => {
            const distance = Math.abs(((((hue - center) % 360) + 540) % 360) - 180);
            return Math.min(1, Math.max(0, (45 - distance) / 30));
        };
        for (const range of HUE_RANGES) {
            for (let hue = 0; hue < 360; hue += 0.5) {
                expect(hueBoundsWeight(hue, defaultHueBounds(range))).toBeCloseTo(
                    fixed(hue, HUE_RANGE_CENTERS[range]),
                    12
                );
            }
        }
    });

    it('the weight of the reds crosses 0° without a seam', () => {
        expect(hueBoundsWeight(359.5, REDS)).toBe(1);
        expect(hueBoundsWeight(330, REDS)).toBeCloseTo(0.5, 12);
        expect(hueBoundsWeight(30, REDS)).toBeCloseTo(0.5, 12);
        expect(hueBoundsWeight(180, REDS)).toBe(0);
    });

    it('zero falloff gives a step, not a division by zero', () => {
        const sharp = [10, 10, 20, 20] as const;
        expect(hueBoundsWeight(10, sharp)).toBe(1);
        expect(hueBoundsWeight(9.9, sharp)).toBe(0);
        expect(hueBoundsWeight(20.1, sharp)).toBe(0);
        expect(hueBoundsMask(sharp)).toContain(
            'rgb(0 0 0 / 0.000) 2.778%, rgb(0 0 0 / 1.000) 2.778%'
        );
    });

    it('the canonical form does not depend on how the circle was wrapped', () => {
        expect(canonicalHueBounds([315, 345, 15, 45], REDS)).toEqual([-45, -15, 15, 45]);
        expect(canonicalHueBounds([675, 705, 735, 765], REDS)).toEqual([-45, -15, 15, 45]);
        expect(canonicalHueBounds([0, 100, 200, 400], REDS)).toEqual([0, 100, 200, 359]);
        expect(canonicalHueBounds([0, Number.NaN, 1, 2], REDS)).toBe(REDS);
        expect(canonicalHueBounds(undefined, REDS)).toBe(REDS);
    });

    it('each slider drags in its own way, as in Photoshop', () => {
        expect(moveHueBounds(REDS, 'start', -10)).toEqual([-55, -15, 15, 45]);
        expect(moveHueBounds(REDS, 'fullEnd', 10)).toEqual([-45, -15, 25, 45]);
        expect(moveHueBounds(REDS, 'rise', -10)).toEqual([-55, -25, 15, 45]);
        expect(moveHueBounds(REDS, 'fall', 10)).toEqual([-45, -15, 25, 55]);
        expect(moveHueBounds(REDS, 'all', 60)).toEqual([15, 45, 75, 105]);
    });

    it('a slider does not pass its neighbor and does not stretch the range past a full turn', () => {
        expect(moveHueBounds(REDS, 'fullStart', 100)).toEqual([-45, 15, 15, 45]);
        expect(moveHueBounds(REDS, 'start', 100)).toEqual([-15, -15, 15, 45]);
        expect(moveHueBounds(REDS, 'end', 1000)).toEqual([-45, -15, 15, 314]);
        expect(moveHueBounds(REDS, 'fall', -100)).toEqual([-45, -15, -15, 15]);
    });

    it('the slider strip is split into falloff and middle', () => {
        expect(hueBoundsZone(REDS, 340)).toBe('rise');
        expect(hueBoundsZone(REDS, 5)).toBe('all');
        expect(hueBoundsZone(REDS, 40)).toBe('fall');
        expect(hueBoundsZone(REDS, 90)).toBeNull();
    });

    it('"Pick color" puts the range middle on the sample hue by the shorter way', () => {
        expect(centerHueBounds(REDS, 20)).toEqual([-25, 5, 35, 65]);
        expect(centerHueBounds(REDS, 350)).toEqual([-55, -25, 5, 35]);
    });

    it('"Add" stretches the full weight to the sample from the nearer side', () => {
        expect(addHueToBounds(REDS, 40)).toEqual([-45, -15, 40, 70]);
        expect(addHueToBounds(REDS, 320)).toEqual([-70, -40, 15, 45]);
        expect(addHueToBounds(REDS, 5)).toBe(REDS);
    });

    it('"Subtract" takes the sample out of the full weight, and out of the falloff it takes it out of the range', () => {
        expect(subtractHueFromBounds(REDS, 10)).toEqual([-45, -15, 9, 39]);
        expect(subtractHueFromBounds(REDS, 350)).toEqual([-39, -9, 15, 45]);
        expect(subtractHueFromBounds(REDS, 30)).toEqual([-45, -15, 15, 30]);
        expect(hueBoundsWeight(30, subtractHueFromBounds(REDS, 30))).toBe(0);
        expect(subtractHueFromBounds(REDS, 180)).toBe(REDS);
    });

    it('bound labels are whole degrees on the circle', () => {
        expect(REDS.map(hueBoundLabel)).toEqual([315, 345, 15, 45]);
        expect(hueBoundLabel(359.6)).toBe(0);
    });

    it('the nearest range is by the middle on the hue circle', () => {
        expect(nearestHueRange(350)).toBe('reds');
        expect(nearestHueRange(100)).toBe('greens');
        expect(nearestHueRange(30)).toBe('reds');
        expect(nearestHueRange(275)).toBe('magentas');
    });
});
