import { describe, it, expect, vi, beforeEach } from 'vitest';

let navigatorLanguage: string | null = 'ru-RU';

const localeSet = vi.hoisted(() => vi.fn());
const russianDictionary = vi.hoisted(() => {
    let release = () => {};
    const loaded = new Promise<void>((resolve) => (release = resolve));
    return { loaded, release };
});

vi.mock('svelte-i18n', () => ({
    getLocaleFromNavigator: () => navigatorLanguage,
    init: () => {},
    addMessages: () => {},
    locale: { subscribe: () => () => {}, set: localeSet },
    locales: { subscribe: () => () => {} },
    t: { subscribe: () => () => {} }
}));

vi.mock('./ru.json', async () => {
    await russianDictionary.loaded;
    return { default: {} };
});

vi.mock('./en.json', () => ({ default: {} }));

const { resolveLanguage, setLocale } = await import('./index');

describe('switching the language', () => {
    it('a dictionary that finishes loading late does not override a later choice', async () => {
        const toRussian = setLocale('ru');
        await expect(setLocale('en')).resolves.toBe(true);

        russianDictionary.release();

        await expect(toRussian).resolves.toBe(false);
        expect(localeSet.mock.calls).toEqual([['en']]);
    });
});

describe('interface language from the setting', () => {
    beforeEach(() => {
        navigatorLanguage = 'ru-RU';
    });

    it('"system" means the system language, not an unknown code', () => {
        expect(resolveLanguage('system')).toBe('ru');

        navigatorLanguage = 'en-US';
        expect(resolveLanguage('system')).toBe('en');
    });

    it('the chosen language overrides the system one', () => {
        expect(resolveLanguage('en')).toBe('en');

        navigatorLanguage = 'en-US';
        expect(resolveLanguage('ru')).toBe('ru');
    });

    it('the region is dropped: dictionaries are keyed by language', () => {
        expect(resolveLanguage('ru-RU')).toBe('ru');
        expect(resolveLanguage('en-GB')).toBe('en');
    });

    // An empty value comes from hand-edited settings or a missing boot payload.
    it('an empty setting is equivalent to the system one', () => {
        expect(resolveLanguage('')).toBe('ru');
        expect(resolveLanguage(null)).toBe('ru');
        expect(resolveLanguage(undefined)).toBe('ru');
    });

    it('a language without a dictionary falls back to English', () => {
        expect(resolveLanguage('de')).toBe('en');
        expect(resolveLanguage('__proto__')).toBe('en');
        expect(resolveLanguage('constructor')).toBe('en');

        navigatorLanguage = 'ja-JP';
        expect(resolveLanguage('system')).toBe('en');
    });

    it('a system the navigator reports nothing about also gives English', () => {
        navigatorLanguage = null;

        expect(resolveLanguage('system')).toBe('en');
    });
});
