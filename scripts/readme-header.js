// Usage: node scripts/readme-header.js
// The version is kept from the previous run: readme-version.yml swaps it on publication.
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

const repo = resolve(import.meta.dirname, '..');
const target = join(repo, '.github/readme');

const SANS = `-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif`;
const MONO = 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';
const TAU = Math.PI * 2;

const THEMES = {
    light: { paper: '#ffffff', ink: '#0b0b0c', edge: '#d0d7de', logo: 'logo-black.webp' },
    dark: { paper: '#000000', ink: '#ffffff', edge: null, logo: 'logo-white.webp' }
};

const round = (value) => Math.round(value * 10) / 10;

function random(index, salt) {
    const value = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
    return value - Math.floor(value);
}

// --- Banner

const WIDTH = 1200;
const HEIGHT = 340;

const TAGLINE = {
    en: 'A fast photo viewer for Windows, with a layered editor built in.',
    ru: 'Быстрый просмотрщик фото для Windows с редактором со слоями.'
};

const MOTION = `<style>
.t1{animation:tw 3.2s ease-in-out infinite}
.t2{animation:tw 4.6s ease-in-out infinite}
.t3{animation:tw 6.1s ease-in-out infinite}
@keyframes tw{50%{opacity:.15}}
.still{display:none}
@media (prefers-reduced-motion:reduce){.t1,.t2,.t3{animation:none}.live{display:none}.still{display:inline}}
</style>`;

const peak = (u, at, width) => Math.max(0, 1 - Math.abs(u - at) / width);
const SKYLINE = [0.45, 0.72, 0.38, 0.86, 0.58, 0.5, 0.66];

const PICTURES = [
    (u, v) => v > 0.78 - 0.42 * peak(u, 0.32, 0.3) - 0.3 * peak(u, 0.72, 0.26),
    (u, v) => Math.hypot(u - 0.5, v - 0.42) < 0.15 || (v > 0.62 && Math.sin(u * 26 + v * 14) > 0.1),
    (u, v) => {
        const column = Math.min(SKYLINE.length - 1, Math.floor(u * SKYLINE.length));
        const window = (Math.floor(u * 28) + Math.floor(v * 22)) % 3 === 0;
        return v > 1 - SKYLINE[column] && !window;
    },
    (u, v) =>
        Math.hypot(u - 0.5, v - 0.36) < 0.16 ||
        ((u - 0.5) / 0.38) ** 2 + ((v - 1.02) / 0.36) ** 2 < 1,
    (u, v) => Math.hypot(u - 0.5, v - 0.36) < 0.26 || (Math.abs(u - 0.5) < 0.05 && v > 0.58)
];

const TILE = 50;
const CELL = 64;
const ROWS = 5;
const COLUMNS = 18;
const CLEAR = 340;
const FLIP_PERIOD = 9;

function thumbnail(picture, salt) {
    const edge = 44;
    const fill = 60;
    const perimeter = TILE * 4;
    let result = '';
    for (let index = 0; index < edge; index++) {
        const along = (index / edge) * perimeter;
        const side = Math.floor(along / TILE);
        const offset = along - side * TILE;
        const x = [offset, TILE, TILE - offset, 0][side] - TILE / 2;
        const y = [0, offset, TILE, TILE - offset][side] - TILE / 2;
        const radius = round(1.15 + random(index, salt + 3) * 0.35);
        result += `<circle cx="${round(x)}" cy="${round(y)}" r="${radius}"/>`;
    }
    for (let index = 0; index < fill; index++) {
        let u = 0;
        let v = 0;
        let found = false;
        for (let attempt = 0; attempt < 14 && !found; attempt++) {
            u = 0.06 + random(index, salt + 80 + attempt) * 0.88;
            v = 0.06 + random(index, salt + 100 + attempt) * 0.88;
            found = picture(u, v);
        }
        if (!found) continue;
        const radius = round(0.8 + random(index, salt + 5) * 0.5);
        const opacity = round(0.45 + (1 - v) * 0.3);
        result += `<circle cx="${round((u - 0.5) * TILE)}" cy="${round((v - 0.5) * TILE)}" r="${radius}" opacity="${opacity}"/>`;
    }
    return result;
}

function flip(phase) {
    const steps = 72;
    const values = [];
    for (let step = 0; step <= steps; step++) {
        const wave = Math.sin((step / steps) * TAU - phase);
        const scale = wave > 0.8 ? Math.cos(((wave - 0.8) / 0.2) * Math.PI) : 1;
        values.push(String(Math.round(scale * 100) / 100));
    }
    const last = values.length - 1;
    const kept = values
        .map((value, index) => ({ value, index }))
        .filter(
            ({ value, index }) =>
                index === 0 ||
                index === last ||
                value !== values[index - 1] ||
                value !== values[index + 1]
        );
    const times = kept.map(({ index }) => Math.round((index / last) * 1000) / 1000).join(';');
    const scales = kept.map(({ value }) => `${value} 1`).join(';');
    return `<animateTransform attributeName="transform" type="scale" additive="sum" values="${scales}" keyTimes="${times}" dur="${FLIP_PERIOD}s" repeatCount="indefinite"/>`;
}

function wall(ink) {
    let shapes = '';
    let live = '';
    let still = '';
    let index = 0;
    for (let row = 0; row < ROWS; row++) {
        for (let column = 0; column < COLUMNS; column++) {
            const x = WIDTH / 2 + (column - (COLUMNS - 1) / 2) * CELL;
            const y = 42 + row * CELL;
            const distance = Math.abs(x - WIDTH / 2);
            if (distance < CLEAR) continue;
            const opacity = round(Math.min(1, (distance - CLEAR) / 200) * 0.8 + 0.2);
            const picture = PICTURES[(index * 7 + row) % PICTURES.length];
            shapes += `<g id="p${index}">${thumbnail(picture, index * 13)}</g>`;
            const place = `transform="translate(${x} ${y})" opacity="${opacity}"`;
            live += `<g ${place}><g>${flip((column + row) * 0.42)}<use href="#p${index}"/></g></g>`;
            still += `<g ${place}><use href="#p${index}"/></g>`;
            index++;
        }
    }
    return `<defs>${shapes}</defs>
<g class="live" fill="${ink}">${live}</g>
<g class="still" fill="${ink}">${still}</g>`;
}

function logo(file, centerX, centerY, size) {
    const data = readFileSync(join(repo, '.github', file)).toString('base64');
    return `<image x="${centerX - size / 2}" y="${centerY - size / 2}" width="${size}" height="${size}" href="data:image/webp;base64,${data}"/>`;
}

function versionPill(centerX, y, version, ink) {
    const width = Math.round(11 * 9.2 + 28);
    const x = centerX - width / 2;
    return `<rect x="${x}" y="${y}" width="${width}" height="30" rx="15" fill="none" stroke="${ink}" stroke-opacity=".45"/>
<text id="version" x="${centerX}" y="${y + 20}" text-anchor="middle" fill="${ink}" fill-opacity=".85" font-family="${MONO}" font-size="15">${version}</text>`;
}

function banner(language, theme, version) {
    const { paper, ink, edge, logo: logoFile } = THEMES[theme];
    const tagline = TAGLINE[language];
    const card = edge
        ? `<rect x="0.75" y="0.75" width="${WIDTH - 1.5}" height="${HEIGHT - 1.5}" rx="28" fill="${paper}" stroke="${edge}" stroke-width="1.5"/>`
        : `<rect width="${WIDTH}" height="${HEIGHT}" rx="28" fill="${paper}"/>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-label="Rinva. ${tagline}">
${MOTION}
${card}
${wall(ink)}
${logo(logoFile, 452, 136, 128)}
<text x="522" y="160" fill="${ink}" font-family="${SANS}" font-size="92" font-weight="600" letter-spacing="-3.2">Rinva</text>
<text x="526" y="196" fill="${ink}" fill-opacity=".5" font-family="${MONO}" font-size="15" letter-spacing="3">WINDOWS 10 · 11</text>
<text x="${WIDTH / 2}" y="240" text-anchor="middle" fill="${ink}" fill-opacity=".72" font-family="${SANS}" font-size="20">${tagline}</text>
${versionPill(WIDTH / 2, 264, version, ink)}
</svg>
`;
}

// --- Links under the banner

const NAVIGATION = {
    en: [
        ['download', 'Download'],
        ['sparkles', 'Features'],
        ['file-image', 'Formats'],
        ['shield-check', 'Privacy']
    ],
    ru: [
        ['download', 'Скачать'],
        ['sparkles', 'Возможности'],
        ['file-image', 'Форматы'],
        ['shield-check', 'Приватность']
    ]
};
const LANGUAGES = [
    ['en', 'English'],
    ['ru', 'Русский']
];

const LINK_HEIGHT = 34;
const LINK_PAD = 10;
const ICON_SPACE = 16 + 8;
const LABEL_SIZE = 13;
const LABEL_SPACING = 1.6;

const labelWidth = (label) => Math.round([...label].length * (LABEL_SIZE * 0.6 + LABEL_SPACING));
const linkWidth = (label, withIcon) =>
    LINK_PAD * 2 + (withIcon ? ICON_SPACE : 0) + labelWidth(label);

function iconBody(slug) {
    const source = readFileSync(join(repo, `.github/icons/light/${slug}.svg`), 'utf8');
    return [...source.matchAll(/<(path|circle|rect|line|polyline)\b[^>]*\/>/g)]
        .map((match) => match[0])
        .join('');
}

function link({ label, icon, current, lead = 0, trail = 0 }, ink) {
    const textX = lead + LINK_PAD + (icon ? ICON_SPACE : 0);
    const width = lead + linkWidth(label, Boolean(icon)) + trail;
    let underline = '';
    if (current) {
        for (let x = textX; x <= textX + labelWidth(label); x += 5) {
            underline += `<circle cx="${round(x)}" cy="30" r="1.3"/>`;
        }
    }
    const glyph = icon
        ? `<svg x="${lead + LINK_PAD}" y="7" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${ink}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${iconBody(icon)}</svg>\n`
        : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${LINK_HEIGHT}" width="${width}" height="${LINK_HEIGHT}" role="img" aria-label="${label}">
${glyph}<text x="${textX}" y="20.5" textLength="${labelWidth(label)}" lengthAdjust="spacing" fill="${ink}" font-family="${MONO}" font-size="${LABEL_SIZE}">${label.toUpperCase()}</text>
<g fill="${ink}">${underline}</g>
</svg>
`;
}

function balance(language) {
    const items = NAVIGATION[language];
    const half = items.length / 2;
    const widths = items.map(([, label]) => linkWidth(label, true));
    const sum = (values) => values.reduce((total, value) => total + value, 0);
    const skew = sum(widths.slice(0, half)) - sum(widths.slice(half));
    return { lead: skew < 0 ? -skew : 0, trail: skew > 0 ? skew : 0 };
}

// --- Output

function currentVersion() {
    const previous = join(target, 'header-en-light.svg');
    if (existsSync(previous)) {
        const found = /id="version"[^>]*>([^<]+)</.exec(readFileSync(previous, 'utf8'))?.[1];
        if (found) return found;
    }
    const latest = spawnSync(
        'gh',
        ['release', 'view', '--repo', 'loklifay/rinva', '--json', 'tagName', '--jq', '.tagName'],
        { encoding: 'utf8' }
    );
    const tag = latest.stdout?.trim();
    if (latest.status !== 0 || !tag) {
        console.error(
            'readme-header: no previous banner and no published release to take the version from'
        );
        process.exit(1);
    }
    return tag;
}

const version = currentVersion();
const files = {};

for (const language of ['en', 'ru']) {
    for (const theme of Object.keys(THEMES)) {
        files[`header-${language}-${theme}.svg`] = banner(language, theme, version);
    }
    const { lead, trail } = balance(language);
    const items = NAVIGATION[language];
    items.forEach(([icon, label], index) => {
        for (const [theme, { ink }] of Object.entries(THEMES)) {
            const edges = {
                lead: index === 0 ? lead : 0,
                trail: index === items.length - 1 ? trail : 0
            };
            files[`nav-${language}-${icon}-${theme}.svg`] = link(
                { label, icon, current: index === 0, ...edges },
                ink
            );
        }
    });
}
for (const [code, label] of LANGUAGES) {
    for (const [theme, { ink }] of Object.entries(THEMES)) {
        files[`language-${code}-current-${theme}.svg`] = link({ label, current: true }, ink);
        files[`language-${code}-link-${theme}.svg`] = link({ label, current: false }, ink);
    }
}

mkdirSync(target, { recursive: true });
for (const stale of readdirSync(target)) if (!(stale in files)) rmSync(join(target, stale));
for (const [name, content] of Object.entries(files)) writeFileSync(join(target, name), content);
console.log(`${Object.keys(files).length} files in ${target}, version ${version}`);
