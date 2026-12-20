import { describe, it, expect } from 'vitest';
import {
    KEYWORD_DICTIONARY_LIMIT,
    rankKeywords,
    rememberKeywords,
    suggestKeywords
} from './keyword-dictionary';

const DAY = 86_400;
const NOW = 1_800_000_000;

describe('keyword dictionary', () => {
    it('saving counts uses and remembers the latest', () => {
        const once = rememberKeywords([], ['sea', 'sunset'], NOW - DAY);
        const twice = rememberKeywords(once, ['sea', ' ', 'sea'], NOW);

        expect(twice).toEqual([
            { word: 'sea', uses: 2, lastUsed: NOW },
            { word: 'sunset', uses: 1, lastUsed: NOW - DAY }
        ]);
    });

    it('a word is compared case-insensitively and stored in its latest spelling', () => {
        const dictionary = rememberKeywords(
            [{ word: 'москва', uses: 3, lastUsed: 0 }],
            ['Москва'],
            NOW
        );

        expect(dictionary).toEqual([{ word: 'Москва', uses: 4, lastUsed: NOW }]);
    });

    it('spellings of one word in one save count as one use', () => {
        expect(rememberKeywords([], ['Sea', 'sea'], NOW)).toEqual([
            { word: 'sea', uses: 1, lastUsed: NOW }
        ]);
    });

    it('one save cannot exceed the limit', () => {
        const words = Array.from({ length: KEYWORD_DICTIONARY_LIMIT + 1 }, (_, i) => `word${i}`);

        const next = rememberKeywords([{ word: 'older', uses: 9, lastUsed: NOW }], words, NOW);

        expect(next.map((entry) => entry.word)).toEqual(words.slice(0, KEYWORD_DICTIONARY_LIMIT));
        expect(rememberKeywords(next, words, NOW)).toHaveLength(KEYWORD_DICTIONARY_LIMIT);
    });

    it('frequent and recent words come first', () => {
        const ranked = rankKeywords(
            [
                { word: 'rare', uses: 1, lastUsed: NOW },
                { word: 'frequent', uses: 10, lastUsed: NOW },
                { word: 'forgotten', uses: 10, lastUsed: NOW - 3 * 365 * DAY }
            ],
            NOW
        );

        expect(ranked).toEqual(['frequent', 'rare', 'forgotten']);
    });

    it('an overfull dictionary drops the least useful of the older words', () => {
        const full = Array.from({ length: KEYWORD_DICTIONARY_LIMIT }, (_, index) => ({
            word: `word${index}`,
            uses: index === 0 ? 1 : 5,
            lastUsed: NOW
        }));

        const next = rememberKeywords(full, ['fresh'], NOW);

        expect(next).toHaveLength(KEYWORD_DICTIONARY_LIMIT);
        expect(next.some((entry) => entry.word === 'word0')).toBe(false);
        expect(next.some((entry) => entry.word === 'fresh')).toBe(true);
    });

    it('suggestions: word start first, then the middle, excluding selected ones', () => {
        expect(suggestKeywords(['поморье', 'морской', 'море', 'лес'], 'МОР', ['море'])).toEqual([
            'морской',
            'поморье'
        ]);
        expect(suggestKeywords(['море'], '  ', [])).toEqual([]);
    });
});
