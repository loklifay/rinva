import { describe, it, expect } from 'vitest';
import { shuffle, shuffledOrder, stepPosition } from './slideshowOrder';

/** Deterministic generator, so the distribution check is not flaky. */
function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 2 ** 32;
    };
}

describe('shuffle', () => {
    it('keeps all items and leaves the source list untouched', () => {
        const items = ['a', 'b', 'c', 'd', 'e'];
        const result = shuffle(items, seeded(1));

        expect([...result].sort()).toEqual(items);
        expect(items).toEqual(['a', 'b', 'c', 'd', 'e']);
    });

    it('yields all permutations of three items roughly equally often', () => {
        const random = seeded(42);
        const counts = new Map<string, number>();
        const rounds = 60_000;

        for (let round = 0; round < rounds; round += 1) {
            const key = shuffle(['a', 'b', 'c'], random).join('');
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }

        expect(counts.size).toBe(6);
        for (const count of counts.values()) {
            expect(Math.abs(count - rounds / 6)).toBeLessThan(rounds / 6 / 20);
        }
    });

    it('stays within the list bounds at the generator extremes', () => {
        expect(shuffle(['a', 'b', 'c'], () => 0)).toEqual(['b', 'c', 'a']);
        expect(shuffle(['a', 'b', 'c'], () => 0.999_999)).toEqual(['a', 'b', 'c']);
    });
});

describe('shuffledOrder', () => {
    it('puts the open image first', () => {
        const order = shuffledOrder(['a', 'b', 'c', 'd'], 'c', seeded(7));

        expect(order[0]).toBe('c');
        expect([...order].sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('shuffles the whole list when no image is open', () => {
        expect([...shuffledOrder(['a', 'b'], 'z', seeded(3))].sort()).toEqual(['a', 'b']);
        expect(shuffledOrder([], null)).toEqual([]);
    });
});

describe('stepPosition', () => {
    it('steps within the list', () => {
        expect(stepPosition(0, 1, 3, false)).toBe(1);
        expect(stepPosition(2, -1, 3, false)).toBe(1);
    });

    it('stops at the edge when not looping', () => {
        expect(stepPosition(2, 1, 3, false)).toBeNull();
        expect(stepPosition(0, -1, 3, false)).toBeNull();
    });

    it('wraps to the other end at the edge when looping', () => {
        expect(stepPosition(2, 1, 3, true)).toBe(0);
        expect(stepPosition(0, -1, 3, true)).toBe(2);
    });

    it('a single image looping leads nowhere', () => {
        expect(stepPosition(0, 1, 1, true)).toBeNull();
    });
});
