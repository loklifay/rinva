import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultSettings } from './settings';

// Defaults are duplicated on purpose: the frontend uses its own if the boot payload fails.
// The snapshot is the serialized `AppSettings::default()`.
const SNAPSHOT = resolve(
    process.cwd(),
    'src-tauri/tests/snapshots/default_settings__default_settings.snap'
);

/** Strips the insta header: two `---` lines and the metadata between them. */
function readRustDefaults(): unknown {
    const raw = readFileSync(SNAPSHOT, 'utf-8');
    const body = raw
        .split(/^---\r?$|^---$/m)
        .slice(2)
        .join('---');
    if (!body.trim()) throw new Error(`empty settings snapshot: ${SNAPSHOT}`);
    return JSON.parse(body);
}

/**
 * Flat map of leaf paths such as `appearance.theme` and `toolbar.left[0].id`. `null` and
 * `undefined` are skipped: a Rust `Option` arrives as `null`, while TS omits the field.
 */
function leaves(value: unknown, prefix = ''): Map<string, unknown> {
    const out = new Map<string, unknown>();
    if (Array.isArray(value)) {
        value.forEach((item, i) => {
            for (const [k, v] of leaves(item, `${prefix}[${i}]`)) out.set(k, v);
        });
        if (value.length === 0) out.set(prefix, '[]');
        return out;
    }
    if (value !== null && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            const path = prefix ? `${prefix}.${key}` : key;
            for (const [k, v] of leaves(item, path)) out.set(k, v);
        }
        return out;
    }
    if (value !== null && value !== undefined) out.set(prefix, value);
    return out;
}

describe('default settings match in Rust and TS', () => {
    const rust = leaves(readRustDefaults());
    const ts = leaves(defaultSettings as unknown as Record<string, unknown>);

    it('the set of keys matches', () => {
        const onlyInRust = [...rust.keys()].filter((k) => !ts.has(k)).sort();
        const onlyInTs = [...ts.keys()].filter((k) => !rust.has(k)).sort();

        expect({ onlyInRust, onlyInTs }).toEqual({ onlyInRust: [], onlyInTs: [] });
    });

    it('the values match', () => {
        const mismatched = [...rust.entries()]
            .filter(([key, value]) => ts.has(key) && ts.get(key) !== value)
            .map(
                ([key, value]) =>
                    `${key}: rust=${JSON.stringify(value)} ts=${JSON.stringify(ts.get(key))}`
            )
            .sort();

        expect(mismatched).toEqual([]);
    });
});
