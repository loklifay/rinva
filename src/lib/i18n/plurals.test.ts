import { describe, it, expect, beforeAll } from 'vitest';
import { get } from 'svelte/store';
import { addMessages, init, locale, t } from 'svelte-i18n';
import en from './en.json';
import ru from './ru.json';

// Russian plural forms: one (1, 21...), few (2-4, 22-24...), many (0, 5-20...).

type Dictionary = Record<string, unknown>;

function flatten(node: Dictionary, prefix = ''): Map<string, string> {
    const out = new Map<string, string>();
    for (const [key, value] of Object.entries(node)) {
        const full = prefix ? `${prefix}.${key}` : key;
        if (typeof value === 'string') out.set(full, value);
        else if (typeof value === 'object' && value !== null) {
            for (const [k, v] of flatten(value as Dictionary, full)) out.set(k, v);
        }
    }
    return out;
}

const PLURAL = /\{\s*\w+\s*,\s*plural\s*,/;

function pluralCategories(message: string): string[] {
    return [...message.matchAll(/(?:^|\s)(zero|one|two|few|many|other|=\d+)\s*\{/g)].map(
        (m) => m[1]
    );
}

describe('plural forms', () => {
    beforeAll(async () => {
        addMessages('en', en);
        addMessages('ru', ru);
        await init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    it('in ru every form declares one, few, many and other', () => {
        const missing: string[] = [];
        for (const [key, message] of flatten(ru)) {
            if (!PLURAL.test(message)) continue;
            const categories = pluralCategories(message);
            for (const required of ['one', 'few', 'many', 'other']) {
                if (!categories.includes(required)) missing.push(`${key}: missing ${required}`);
            }
        }
        expect(missing).toEqual([]);
    });

    it('en and ru agree on where plural forms are needed', () => {
        const withPlural = (dict: Dictionary) =>
            [...flatten(dict)]
                .filter(([, message]) => PLURAL.test(message))
                .map(([key]) => key)
                .sort();
        expect(withPlural(en)).toEqual(withPlural(ru));
    });

    it('Russian forms are chosen by number', async () => {
        locale.set('ru');
        const translate = get(t);
        const found = (count: number) => translate('duplicates.found', { values: { count } });

        expect(found(1)).toBe('Найдено 1 дубликат');
        expect(found(2)).toBe('Найдено 2 дубликата');
        expect(found(5)).toBe('Найдено 5 дубликатов');
        expect(found(21)).toBe('Найдено 21 дубликат');
        expect(found(0)).toBe('Найдено 0 дубликатов');
    });

    it('English forms are chosen by number', async () => {
        locale.set('en');
        const translate = get(t);
        const found = (count: number) => translate('duplicates.found', { values: { count } });

        expect(found(1)).toBe('Found 1 duplicate');
        expect(found(2)).toBe('Found 2 duplicates');
        expect(found(0)).toBe('Found 0 duplicates');
    });
});
