import type { KeywordUse } from '#lib/types/index.js';

/** The dictionary lives in the settings file, which is rewritten in full on every save. */
export const KEYWORD_DICTIONARY_LIMIT = 1000;

const SUGGESTION_LIMIT = 8;

/** Days after which a word's usage weight halves. */
const HALF_LIFE_DAYS = 90;

const SECONDS_PER_DAY = 86_400;

function weight(entry: KeywordUse, now: number): number {
    const ageDays = Math.max(0, now - entry.lastUsed) / SECONDS_PER_DAY;
    return entry.uses * 0.5 ** (ageDays / HALF_LIFE_DAYS);
}

export function rankKeywords(dictionary: readonly KeywordUse[], now: number): string[] {
    return [...dictionary]
        .sort(
            (a, b) =>
                weight(b, now) - weight(a, now) ||
                b.lastUsed - a.lastUsed ||
                a.word.localeCompare(b.word)
        )
        .map((entry) => entry.word);
}

/**
 * Words match case-insensitively and are stored in their latest spelling. On overflow
 * the lowest-ranked older words are evicted first, then the last of the ones just saved.
 */
export function rememberKeywords(
    dictionary: readonly KeywordUse[],
    words: readonly string[],
    now: number
): KeywordUse[] {
    const byKey = new Map(dictionary.map((entry) => [entry.word.toLowerCase(), entry]));
    const fresh = new Map(
        words
            .map((item) => item.trim())
            .filter(Boolean)
            .map((word) => [word.toLowerCase(), word])
    );
    for (const [key, word] of fresh) {
        byKey.set(key, { word, uses: (byKey.get(key)?.uses ?? 0) + 1, lastUsed: now });
    }

    if (byKey.size <= KEYWORD_DICTIONARY_LIMIT) return [...byKey.values()];
    const older = [...byKey].filter(([key]) => !fresh.has(key)).map(([, entry]) => entry);
    const kept = new Set(
        [...fresh.keys(), ...rankKeywords(older, now).map((word) => word.toLowerCase())].slice(
            0,
            KEYWORD_DICTIONARY_LIMIT
        )
    );
    return [...byKey].filter(([key]) => kept.has(key)).map(([, entry]) => entry);
}

/** Words starting with the query first, then words containing it, each in `ranked` order. */
export function suggestKeywords(
    ranked: readonly string[],
    query: string,
    exclude: readonly string[]
): string[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const taken = new Set(exclude.map((item) => item.toLowerCase()));

    const prefix: string[] = [];
    const inside: string[] = [];
    for (const word of ranked) {
        const key = word.toLowerCase();
        if (taken.has(key) || key === needle) continue;
        if (key.startsWith(needle)) prefix.push(word);
        else if (key.includes(needle)) inside.push(word);
    }
    return [...prefix, ...inside].slice(0, SUGGESTION_LIMIT);
}
