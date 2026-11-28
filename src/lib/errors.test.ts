import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addMessages, init } from 'svelte-i18n';
import en from './i18n/en.json';
import ru from './i18n/ru.json';
import { errorText, isBackendError } from './errors';

const SNAPSHOT = resolve(process.cwd(), 'src-tauri/tests/snapshots/error_codes__error_codes.snap');

/** Strips the insta header: two `---` lines and the metadata between them. */
function readErrorCodes(): string[] {
    const raw = readFileSync(SNAPSHOT, 'utf-8');
    const body = raw
        .split(/^---\r?$|^---$/m)
        .slice(2)
        .join('---');
    if (!body.trim()) throw new Error(`empty error code snapshot: ${SNAPSHOT}`);
    return JSON.parse(body) as string[];
}

function lookup(dictionary: unknown, key: string): unknown {
    return key.split('.').reduce<unknown>((node, part) => {
        if (typeof node !== 'object' || node === null) return undefined;
        return (node as Record<string, unknown>)[part];
    }, dictionary);
}

describe('backend error codes', () => {
    const codes = readErrorCodes();

    it('the snapshot is not empty', () => {
        expect(codes.length).toBeGreaterThan(0);
    });

    it.each(['en', 'ru'] as const)('%s.json has a string for every code', (lang) => {
        const dictionary = lang === 'en' ? en : ru;
        const missing = codes.filter((code) => typeof lookup(dictionary.errors, code) !== 'string');
        expect(missing).toEqual([]);
    });

    it('placeholders are the same in en and ru', () => {
        const placeholders = (text: unknown) =>
            [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

        for (const code of codes) {
            expect(placeholders(lookup(en.errors, code)), code).toEqual(
                placeholders(lookup(ru.errors, code))
            );
        }
    });
});

describe('errorText', () => {
    beforeAll(async () => {
        addMessages('en', en);
        await init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    it('recognizes a backend error by its shape', () => {
        expect(isBackendError({ code: 'internal', params: {}, detail: 'boom' })).toBe(true);
        expect(isBackendError('boom')).toBe(false);
        expect(isBackendError({ code: 'internal' })).toBe(false);
    });

    it('substitutes parameters', () => {
        const text = errorText({ code: 'file.exists', params: { name: 'a.png' }, detail: '' });
        expect(text).toContain('a.png');
    });

    it('a byte count is shown as a file size', () => {
        const text = errorText({
            code: 'file.tooLarge',
            params: { sizeBytes: '2097152', maxBytes: '20971520' },
            detail: ''
        });
        expect(text).toContain('2.0 MB');
        expect(text).toContain('20.0 MB');
    });

    it('an unknown code is not lost but shown as an internal error', () => {
        const text = errorText({ code: 'no.such.code', params: {}, detail: 'raw detail' });
        expect(text).toContain('raw detail');
    });

    it('a plain JS error also goes through the dictionary', () => {
        expect(errorText(new Error('kaboom'))).toContain('kaboom');
    });
});

describe('errorText without an initialized locale', () => {
    it('returns the technical reason instead of throwing', async () => {
        // Fresh module so the locale from the previous describe does not leak in.
        vi.resetModules();
        const fresh = await import('./errors');
        expect(fresh.errorText(new Error('kaboom'))).toBe('kaboom');
    });
});
