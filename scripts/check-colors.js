#!/usr/bin/env node
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');

const ALLOWED = new Map([
    [
        'src/lib/components/ui/HsvPicker.svelte',
        { count: 12, why: 'the square and strip are the HSV model itself: color is a coordinate' }
    ],
    [
        'src/lib/components/settings/AccentSelector.svelte',
        { count: 2, why: 'the custom accent swatch is a hue wheel: color is the subject' }
    ],
    [
        'src/lib/components/designer/ColorPickerPopup.svelte',
        { count: 18, why: 'swatch palette: values a click puts into the brush color' }
    ],
    [
        'src/lib/components/designer/DesignerMode.svelte',
        { count: 3, why: "the designer's own palette" }
    ],
    [
        'src/lib/components/settings/tabs/AppearanceTab.svelte',
        { count: 8, why: 'theme swatches show another theme while the app stays in its own' }
    ],
    [
        'src/lib/components/gallery/GalleryGrid.svelte',
        { count: 5, why: 'selection marks sit on the thumbnail itself, not on a surface' }
    ],
    [
        'src/lib/components/viewer/CropOverlay.svelte',
        { count: 3, why: 'the grid and frame edges sit on the image' }
    ],
    [
        'src/lib/components/ui/HistogramChart.svelte',
        { count: 3, why: 'RGB channel colors are the channels themselves, not UI colors' }
    ],
    [
        'src/lib/components/designer/BlendIfSlider.svelte',
        { count: 5, why: 'the Blend If scale runs from black to the pure channel color' }
    ],
    [
        'src/lib/components/settings/ConvertModal.svelte',
        { count: 3, why: 'background color under transparency is a value written to the file' }
    ],
    [
        'src/lib/components/gallery/GalleryPreview.svelte',
        { count: 2, why: "two steps of the preview's own opaque surface" }
    ],
    [
        'src/lib/components/viewer/Magnifier.svelte',
        { count: 3, why: 'the magnifier ring and crosshair sit on the image' }
    ],
    [
        'src/lib/components/settings/tabs/ToolsTab.svelte',
        { count: 1, why: 'default crop grid color is drawn over the image' }
    ],
    [
        'src/lib/components/viewer/ColorDisplay.svelte',
        { count: 1, why: 'the inner edge of a swatch sits on the swatch itself' }
    ],
    [
        'src/lib/components/viewer/ColorPicker.svelte',
        { count: 1, why: 'the swatch ring sits on the image' }
    ],
    [
        'src/lib/components/viewer/PrintDialog.svelte',
        { count: 2, why: 'page and caption in the print preview are paper and ink, not theme' }
    ],
    [
        'src/lib/components/slideshow/Slideshow.svelte',
        { count: 1, why: 'the slideshow is opaque black: images are viewed on black' }
    ],
    [
        'src/lib/components/designer/adjustments/GradientStopsEditor.svelte',
        { count: 1, why: 'a new gradient stop is an adjustment or fill value' }
    ],
    [
        'src/lib/components/ui/fields.fixture.svelte',
        { count: 1, why: 'test fixture: a field value that never reaches the app' }
    ]
]);

const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?)\([^)]*\)/g;

function collect(dir) {
    const files = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
            files.push(...collect(full));
        } else if (full.endsWith('.svelte') || full.endsWith('.css')) {
            files.push(full);
        }
    }
    return files;
}

function commentLines(source) {
    const lines = new Set();
    const spans = [/\/\*[\s\S]*?\*\//g, /<!--[\s\S]*?-->/g, /(^|[^:])\/\/[^\n]*/g];
    for (const re of spans) {
        for (const match of source.matchAll(re)) {
            const before = source.slice(0, match.index);
            const from = before.split('\n').length;
            const to = from + match[0].split('\n').length - 1;
            for (let line = from; line <= to; line += 1) lines.add(line);
        }
    }
    return lines;
}

function fallbackSpans(source) {
    const spans = [];
    for (const match of source.matchAll(/var\(\s*--[a-z0-9-]+\s*,/gi)) {
        let depth = 0;
        for (let i = match.index; i < source.length; i += 1) {
            if (source[i] === '(') depth += 1;
            else if (source[i] === ')') {
                depth -= 1;
                if (depth === 0) {
                    spans.push([match.index, i]);
                    break;
                }
            }
        }
    }
    return spans;
}

function literalsOf(file) {
    const source = readFileSync(file, 'utf-8');
    const comments = commentLines(source);
    const fallbacks = fallbackSpans(source);
    const lineStarts = [0];
    for (let i = 0; i < source.length; i += 1) {
        if (source[i] === '\n') lineStarts.push(i + 1);
    }

    const found = [];
    for (const match of source.matchAll(COLOR_RE)) {
        const value = match[0];
        if (value.startsWith('#') && ![4, 5, 7, 9].includes(value.length)) continue;
        if (value.includes('var(--') || value.includes('${')) continue;
        if (fallbacks.some(([from, to]) => match.index > from && match.index < to)) continue;

        let line = lineStarts.findIndex((start) => start > match.index);
        line = line === -1 ? lineStarts.length : line;
        if (comments.has(line)) continue;

        found.push({ line, value });
    }
    return found;
}

const problems = [];
const seen = new Set();

for (const file of collect(SRC)) {
    const key = relative(ROOT, file).split(sep).join('/');
    if (key === 'src/app.css') continue;

    const found = literalsOf(file);
    const allowed = ALLOWED.get(key);
    seen.add(key);

    if (!allowed) {
        if (found.length > 0) {
            problems.push(
                `❌ ${key}: ${found.length} color literal(s) outside tokens\n` +
                    found.map((hit) => `     ${hit.line}: ${hit.value}`).join('\n') +
                    '\n     Use a step from app.css. If a token is impossible here,' +
                    '\n     explain why next to the literal and add the file to ALLOWED.'
            );
        }
        continue;
    }

    if (found.length !== allowed.count) {
        problems.push(
            `❌ ${key}: ${found.length} literals, ${allowed.count} allowed` +
                ` ("${allowed.why}")\n` +
                found.map((hit) => `     ${hit.line}: ${hit.value}`).join('\n')
        );
    }
}

for (const key of ALLOWED.keys()) {
    if (!seen.has(key)) problems.push(`❌ ${key}: file is missing, the ALLOWED entry is stale`);
}

if (problems.length > 0) {
    console.error('\n' + problems.join('\n\n') + '\n');
    process.exit(1);
}

const total = [...ALLOWED.values()].reduce((sum, entry) => sum + entry.count, 0);
console.log(`✅ Colors: ${total} literals outside tokens, all allowed`);
