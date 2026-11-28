#!/usr/bin/env node
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const SRC_DIR = join(ROOT, 'src');

const EN_PATH = join(ROOT, 'src', 'lib', 'i18n', 'en.json');
const RU_PATH = join(ROOT, 'src', 'lib', 'i18n', 'ru.json');

function flattenKeys(obj, prefix = '') {
    const keys = new Set();

    for (const [k, v] of Object.entries(obj)) {
        const full = prefix ? `${prefix}.${k}` : k;

        if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
            for (const sub of flattenKeys(v, full)) keys.add(sub);
        } else {
            keys.add(full);
        }
    }

    return keys;
}

function collectFiles(dir, ext) {
    const results = [];

    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const stat = statSync(full);

        if (stat.isDirectory()) {
            if (entry === 'node_modules' || entry === '.svelte-kit') continue;
            results.push(...collectFiles(full, ext));
        } else if (full.endsWith(ext)) {
            results.push(full);
        }
    }

    return results;
}

function extractKeys(content) {
    const keys = new Set();
    const patterns = [/\$t\(\s*['"`]([^'"`]+)['"`]/g, /\$_\(\s*['"`]([^'"`]+)['"`]/g];

    for (const re of patterns) {
        let m;

        while ((m = re.exec(content)) !== null) {
            const key = m[1];

            if (!key.includes('${') && !key.includes('{') && /^[a-zA-Z0-9._]+$/.test(key)) {
                keys.add(key);
            }
        }
    }

    return keys;
}

const en = JSON.parse(readFileSync(EN_PATH, 'utf-8'));
const ru = JSON.parse(readFileSync(RU_PATH, 'utf-8'));

const enKeys = flattenKeys(en);
const ruKeys = flattenKeys(ru);

const svelteFiles = collectFiles(SRC_DIR, '.svelte');
const tsFiles = collectFiles(SRC_DIR, '.ts');

const usedKeys = new Set();
const keyLocations = new Map();
const fileContents = new Map();

for (const file of [...svelteFiles, ...tsFiles]) {
    const content = readFileSync(file, 'utf-8');
    fileContents.set(file, content);

    const keys = extractKeys(content);

    for (const key of keys) {
        usedKeys.add(key);

        if (!keyLocations.has(key)) keyLocations.set(key, []);

        keyLocations.get(key).push(relative(ROOT, file));
    }
}

let errors = 0;

const missingInEn = [];
const missingInRu = [];

for (const key of usedKeys) {
    if (!enKeys.has(key)) missingInEn.push(key);
    if (!ruKeys.has(key)) missingInRu.push(key);
}

if (missingInEn.length > 0) {
    console.error(`\n❌ Missing in en.json (${missingInEn.length}):`);

    for (const key of missingInEn.sort()) {
        const locs = keyLocations.get(key)?.join(', ') ?? '';
        console.error(`  ${key}  (${locs})`);
    }

    errors += missingInEn.length;
}

if (missingInRu.length > 0) {
    console.error(`\n❌ Missing in ru.json (${missingInRu.length}):`);

    for (const key of missingInRu.sort()) {
        const locs = keyLocations.get(key)?.join(', ') ?? '';
        console.error(`  ${key}  (${locs})`);
    }

    errors += missingInRu.length;
}

const dynamicPrefixes = new Set();
const DYNAMIC_PATTERNS = [/`([a-zA-Z0-9._]+?)\.?\$\{/g, /['"`]([a-zA-Z0-9._]+?)\.['"`]\s*\+/g];

for (const content of fileContents.values()) {
    for (const re of DYNAMIC_PATTERNS) {
        let m;
        while ((m = re.exec(content)) !== null) {
            if (m[1]) dynamicPrefixes.add(m[1]);
        }
    }
}

const MIN_PREFIX_LEN = 6;

function isReferenced(key) {
    for (const content of fileContents.values()) {
        if (
            content.includes(`'${key}'`) ||
            content.includes(`"${key}"`) ||
            content.includes(`\`${key}\``)
        ) {
            return true;
        }
    }

    for (const prefix of dynamicPrefixes) {
        if (prefix.length >= MIN_PREFIX_LEN && key.startsWith(prefix)) return true;
    }

    return false;
}

const LOCALIZABLE_ATTRS = ['title', 'aria-label', 'alt', 'placeholder', 'aria-description'];

const ATTR_VALUE_RE = new RegExp(
    `\\b(?:${LOCALIZABLE_ATTRS.join('|')})=(?:"([^"{}]+)"|'([^'{}]+)')`,
    'g'
);

const TEXT_NODE_RE = />([^<>{}]+)</g;

function looksLocalizable(text) {
    const value = text.trim();
    if (value.length < 4) return false;
    if (!/[A-Za-z]/.test(value)) return false;
    if (/[{}<>|\\]|:\/\/|--|\$|=>|;/.test(value)) return false;
    if (/^[A-Za-z0-9_.-]+$/.test(value)) return false;
    return /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(value);
}

const hardcoded = [];

const appSvelteFiles = svelteFiles.filter((file) => !file.endsWith('.fixture.svelte'));

for (const file of appSvelteFiles) {
    const content = fileContents.get(file);
    const markup = content
        .split(/<\/script>/)
        .slice(1)
        .join('</script>');
    if (!markup) continue;

    for (const re of [ATTR_VALUE_RE, TEXT_NODE_RE]) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(markup)) !== null) {
            const value = (match[1] ?? match[2] ?? '').trim();
            if (looksLocalizable(value)) {
                hardcoded.push(`${relative(ROOT, file)}: ${value}`);
            }
        }
    }
}

if (hardcoded.length > 0) {
    console.error(`\n❌ Hardcoded strings (${hardcoded.length}) — translate them with $t():`);
    for (const entry of hardcoded) console.error(`  ${entry}`);
    errors += hardcoded.length;
}

const CYRILLIC_ALLOWED = new Map([
    [
        'src/lib/components/settings/tabs/AppearanceTab.svelte',
        { count: 1, why: 'a language is named in itself, whatever the current locale' }
    ],
    [
        'src/lib/components/gallery/propertyFilter.ts',
        { count: 5, why: 'the size filter accepts Russian unit letters typed by the user' }
    ]
]);

const CYRILLIC_RE = /[Ѐ-ӿ]/;

function isAppSource(file) {
    return !/\.(test\.ts|fixture\.svelte)$/.test(file) && !file.endsWith('vitest.setup.ts');
}

const cyrillic = [];
const cyrillicSeen = new Set();

for (const file of [...svelteFiles, ...tsFiles].filter(isAppSource)) {
    const key = relative(ROOT, file).split(sep).join('/');
    const lines = fileContents
        .get(file)
        .split('\n')
        .map((line, index) => ({ number: index + 1, text: line.trim() }))
        .filter(({ text }) => CYRILLIC_RE.test(text));
    const allowed = CYRILLIC_ALLOWED.get(key);
    if (allowed) cyrillicSeen.add(key);

    if (lines.length === (allowed?.count ?? 0)) continue;
    const reason = allowed ? ` (${allowed.count} allowed: "${allowed.why}")` : '';
    cyrillic.push(
        `${key}: ${lines.length} line(s)${reason}\n` +
            lines.map(({ number, text }) => `     ${number}: ${text}`).join('\n')
    );
}

for (const key of CYRILLIC_ALLOWED.keys()) {
    if (!cyrillicSeen.has(key))
        cyrillic.push(`${key}: file is missing, the allowlist entry is stale`);
}

if (cyrillic.length > 0) {
    console.error(
        `\n❌ Cyrillic in app code (${cyrillic.length}) — move UI text to ru.json and en.json:`
    );
    for (const entry of cyrillic) console.error(`  ${entry}`);
    errors += cyrillic.length;
}

const unused = [...enKeys].filter((k) => !isReferenced(k)).sort();

if (unused.length > 0) {
    console.error(`\n❌ Unused keys (${unused.length}) — remove them from en.json and ru.json:`);
    for (const key of unused) console.error(`  ${key}`);
    errors += unused.length;
}

const enOnly = [...enKeys].filter((k) => !ruKeys.has(k)).sort();
const ruOnly = [...ruKeys].filter((k) => !enKeys.has(k)).sort();

if (enOnly.length > 0) {
    console.error(`\n⚠️  Keys in en.json but not ru.json (${enOnly.length}):`);
    for (const key of enOnly) console.error(`  ${key}`);
    errors += enOnly.length;
}

if (ruOnly.length > 0) {
    console.error(`\n⚠️  Keys in ru.json but not en.json (${ruOnly.length}):`);
    for (const key of ruOnly) console.error(`  ${key}`);
    errors += ruOnly.length;
}

if (errors === 0) {
    console.log(
        `✅ i18n check passed: ${usedKeys.size} keys used, ${enKeys.size} in en.json, ${ruKeys.size} in ru.json`
    );
} else {
    console.error(`\n${errors} i18n issue(s) found.`);
    process.exit(1);
}
