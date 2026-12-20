import { init, addMessages, getLocaleFromNavigator, locale } from 'svelte-i18n';

/** Dictionaries load on demand so the initial chunk holds only the active language. */
const DICTIONARIES: Record<string, () => Promise<{ default: typeof import('./en.json') }>> = {
    en: () => import('./en.json'),
    ru: () => import('./ru.json')
};

/** Fallback language; it has a string for every key. */
const FALLBACK = 'en';

/** Value of the language setting that means "use the system language". */
const SYSTEM = 'system';

const loaded = new Set<string>();
let registered = false;

/** Reduces a language code to one that has a dictionary: `ru-RU` becomes `ru`. */
function normalize(lang: string | null | undefined): string {
    const base = (lang ?? '').split('-')[0].toLowerCase();
    return Object.hasOwn(DICTIONARIES, base) ? base : FALLBACK;
}

/**
 * Interface language for a language setting value. Only this function resolves `system`;
 * `normalize` would map it to English.
 */
export function resolveLanguage(setting: string | null | undefined): string {
    if (!setting || setting === SYSTEM) return normalize(getLocaleFromNavigator());
    return normalize(setting);
}

async function ensureDictionary(lang: string): Promise<void> {
    if (loaded.has(lang)) return;
    const module = await DICTIONARIES[lang]();
    addMessages(lang, module.default);
    loaded.add(lang);
}

/** `app.html` sets `lang="en"`; screen readers and hyphenation depend on `lang`. */
function trackDocumentLanguage() {
    if (typeof document === 'undefined') return;
    locale.subscribe((value) => {
        if (value) document.documentElement.lang = value;
    });
}

/** `languageSetting` is the setting value, so `system` is accepted. */
export async function initI18n(languageSetting?: string): Promise<void> {
    const lang = resolveLanguage(languageSetting);
    await ensureDictionary(lang);

    if (!registered) {
        trackDocumentLanguage();
        registered = true;
    }

    init({ fallbackLocale: FALLBACK, initialLocale: lang });

    if (lang !== FALLBACK) void ensureDictionary(FALLBACK);
}

let latestLocaleRequest = 0;

/**
 * Accepts a setting value: a language code or `system`. Resolves to `false` when a later call
 * superseded this one while its dictionary was loading, and the locale was left to that call.
 */
export async function setLocale(languageSetting: string): Promise<boolean> {
    const request = ++latestLocaleRequest;
    const next = resolveLanguage(languageSetting);
    await ensureDictionary(next);
    if (request !== latestLocaleRequest) return false;
    locale.set(next);
    return true;
}

export { t, locale, locales } from 'svelte-i18n';
