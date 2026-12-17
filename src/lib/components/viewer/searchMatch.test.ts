import { describe, it, expect } from 'vitest';
import { searchMatchAfter } from './searchMatch';

describe('searchMatchAfter', () => {
    it('opens the edge match first, even when the shown file is another match', () => {
        expect(searchMatchAfter(-1, 5, 1, false)).toBe(0);
        expect(searchMatchAfter(3, 5, 1, false)).toBe(0);
        expect(searchMatchAfter(1, 5, -1, false)).toBe(4);
    });

    it('moves on when the edge match is already shown', () => {
        expect(searchMatchAfter(0, 5, 1, false)).toBe(1);
    });

    it('then steps through the matches and wraps', () => {
        expect(searchMatchAfter(2, 5, 1, true)).toBe(3);
        expect(searchMatchAfter(4, 5, 1, true)).toBe(0);
        expect(searchMatchAfter(0, 5, -1, true)).toBe(4);
    });

    it('opens nothing without matches', () => {
        expect(searchMatchAfter(-1, 0, 1, false)).toBeNull();
    });
});
