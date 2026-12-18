import type { PixelRect } from '#lib/types/designer.js';
import type { FilterFrame, PixelImage } from './filters';

/**
 * Patterns for the layer-style pattern overlay and pattern fill layers. Tiles are built
 * arithmetically, without a canvas, and anchored to document coordinates so partial and
 * screen-scale renders match the full document.
 */

export type PatternId = 'checker' | 'stripes' | 'diagonal' | 'dots' | 'grid' | 'bricks' | 'noise';

/** Also the order in pattern pickers. */
export const PATTERN_IDS: readonly PatternId[] = [
    'checker',
    'stripes',
    'diagonal',
    'dots',
    'grid',
    'bricks',
    'noise'
];

/** User pattern; the prefix keeps ids from colliding with built-in names. */
export type UserPatternId = `user:${string}`;

export type PatternRef = PatternId | UserPatternId;

/** Replacement for a pattern that is neither built in nor known. */
export const DEFAULT_PATTERN: PatternId = 'checker';

/** Largest user tile side; tiles are copied into the library and every project that uses them. */
export const MAX_PATTERN_SIDE = 512;

/** Pattern scale in percent; beyond these a tile shrinks to a pixel or fills the frame. */
export const PATTERN_SCALE = { min: 10, max: 1000 } as const;

/** RGBA tile repeated across the document; opaque, as a fill layer replaces what is below. */
export interface PatternTile {
    width: number;
    height: number;
    data: Uint8ClampedArray;
}

// Tile tones are document values, not UI colors.
const LIGHT = 236;
const DARK = 150;

function buildTile(
    width: number,
    height: number,
    tone: (x: number, y: number) => number
): PatternTile {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const value = tone(x, y);
            const i = (y * width + x) * 4;
            data[i] = value;
            data[i + 1] = value;
            data[i + 2] = value;
            data[i + 3] = 255;
        }
    }
    return { width, height, data };
}

function mix(coverage: number): number {
    return Math.round(LIGHT + (DARK - LIGHT) * Math.max(0, Math.min(1, coverage)));
}

/** Pixel coverage of a shape from a 4×4 sample grid, to antialias dots and diagonals. */
function supersampled(inside: (x: number, y: number) => boolean): (x: number, y: number) => number {
    return (x, y) => {
        let hits = 0;
        for (let sy = 0; sy < 4; sy++) {
            for (let sx = 0; sx < 4; sx++) {
                if (inside(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4)) hits++;
            }
        }
        return mix(hits / 16);
    };
}

/** Deterministic noise: the same pattern in every composite and session. */
function hash(x: number, y: number): number {
    let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function makeTile(id: PatternId): PatternTile {
    switch (id) {
        case 'checker':
            return buildTile(16, 16, (x, y) => (x < 8 !== y < 8 ? DARK : LIGHT));
        case 'stripes':
            return buildTile(1, 8, (_x, y) => (y < 4 ? DARK : LIGHT));
        case 'diagonal':
            return buildTile(
                16,
                16,
                supersampled((x, y) => (((x + y) % 16) + 16) % 16 < 5)
            );
        case 'dots':
            return buildTile(
                16,
                16,
                supersampled((x, y) => (x - 8) ** 2 + (y - 8) ** 2 <= 16)
            );
        case 'grid':
            return buildTile(16, 16, (x, y) => (x === 0 || y === 0 ? DARK : LIGHT));
        case 'bricks':
            return buildTile(32, 16, (x, y) => {
                const shift = y < 8 ? 0 : 16;
                return y % 8 === 0 || (x + shift) % 32 === 0 ? DARK : LIGHT;
            });
        case 'noise':
            return buildTile(64, 64, (x, y) => mix(hash(x, y)));
    }
}

const tiles = new Map<PatternId, PatternTile>();

function builtinTile(id: PatternId): PatternTile {
    let tile = tiles.get(id);
    if (!tile) {
        tile = makeTile(id);
        tiles.set(id, tile);
    }
    return tile;
}

export interface UserPattern {
    id: UserPatternId;
    name: string;
    tile: PatternTile;
}

/** User patterns from the library and open projects; deleting from the library keeps them here. */
const userPatterns = new Map<UserPatternId, UserPattern>();

export function isUserPatternId(value: unknown): value is UserPatternId {
    return typeof value === 'string' && value.startsWith('user:') && value.length > 'user:'.length;
}

export function newUserPatternId(): UserPatternId {
    return `user:${crypto.randomUUID()}`;
}

/** Integer sides within limits and data of exactly that size. */
export function isPatternTile(tile: PatternTile): boolean {
    const side = (value: number) =>
        Number.isSafeInteger(value) && value >= 1 && value <= MAX_PATTERN_SIDE;
    return (
        side(tile.width) && side(tile.height) && tile.data.length === tile.width * tile.height * 4
    );
}

export function registerUserPattern(pattern: UserPattern): boolean {
    if (!isUserPatternId(pattern.id) || !isPatternTile(pattern.tile)) return false;
    userPatterns.set(pattern.id, pattern);
    return true;
}

export function userPattern(id: UserPatternId): UserPattern | undefined {
    return userPatterns.get(id);
}

export function registeredUserPatterns(): UserPattern[] {
    return [...userPatterns.values()];
}

export function patternTile(id: PatternRef): PatternTile {
    if (isUserPatternId(id)) return userPatterns.get(id)?.tile ?? builtinTile(DEFAULT_PATTERN);
    return builtinTile(id);
}

export function isPatternId(value: unknown): value is PatternId {
    return typeof value === 'string' && (PATTERN_IDS as readonly string[]).includes(value);
}

export type PatternCheck = (value: unknown) => value is PatternRef;

/**
 * The session may not know a user pattern yet: settings are read before the library, and replacing
 * the id there would lose it on the next write.
 */
export function isPatternRef(value: unknown): value is PatternRef {
    return isPatternId(value) || isUserPatternId(value);
}

export function isKnownPattern(value: unknown): value is PatternRef {
    return isPatternId(value) || (isUserPatternId(value) && userPatterns.has(value));
}

export function referencedUserPatterns(refs: Iterable<PatternRef>): UserPattern[] {
    const found = new Map<UserPatternId, UserPattern>();
    for (const ref of refs) {
        if (!isUserPatternId(ref) || found.has(ref)) continue;
        const pattern = userPatterns.get(ref);
        if (pattern) found.set(ref, pattern);
    }
    return [...found.values()];
}

/**
 * Image rectangle flattened onto white and downscaled to at most `maxSide`; `null` if the
 * rectangle misses the image. Downscaling averages by area in premultiplied alpha to avoid moiré.
 */
export function flattenRegion(
    image: PixelImage,
    rect: PixelRect,
    maxSide: number = MAX_PATTERN_SIDE
): PixelImage | null {
    const left = Math.max(0, Math.floor(rect.x));
    const top = Math.max(0, Math.floor(rect.y));
    const right = Math.min(image.width, Math.ceil(rect.x + rect.width));
    const bottom = Math.min(image.height, Math.ceil(rect.y + rect.height));
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) return null;

    const shrink = Math.min(1, maxSide / Math.max(width, height));
    const outWidth = Math.max(1, Math.round(width * shrink));
    const outHeight = Math.max(1, Math.round(height * shrink));
    const data = new Uint8ClampedArray(outWidth * outHeight * 4);
    for (let y = 0; y < outHeight; y++) {
        const fromY = top + Math.floor((y * height) / outHeight);
        const toY = Math.max(fromY + 1, top + Math.floor(((y + 1) * height) / outHeight));
        for (let x = 0; x < outWidth; x++) {
            const fromX = left + Math.floor((x * width) / outWidth);
            const toX = Math.max(fromX + 1, left + Math.floor(((x + 1) * width) / outWidth));
            let red = 0;
            let green = 0;
            let blue = 0;
            let count = 0;
            for (let sy = fromY; sy < toY; sy++) {
                for (let sx = fromX; sx < toX; sx++) {
                    const i = (sy * image.width + sx) * 4;
                    const alpha = image.data[i + 3] / 255;
                    const white = 255 * (1 - alpha);
                    red += image.data[i] * alpha + white;
                    green += image.data[i + 1] * alpha + white;
                    blue += image.data[i + 2] * alpha + white;
                    count++;
                }
            }
            const o = (y * outWidth + x) * 4;
            data[o] = Math.round(red / count);
            data[o + 1] = Math.round(green / count);
            data[o + 2] = Math.round(blue / count);
            data[o + 3] = 255;
        }
    }
    return { data, width: outWidth, height: outHeight };
}

/**
 * Pattern sampler at a document point: `row` is the tile row start for y, `at` the RGBA offset in
 * `tile.data`, `size` the tile pixel side in document pixels.
 */
export function patternSampler(
    id: PatternRef,
    scale: number
): {
    tile: PatternTile;
    size: number;
    row: (docY: number) => number;
    at: (row: number, docX: number) => number;
} {
    const tile = patternTile(id);
    const size = Math.max(PATTERN_SCALE.min, Math.min(PATTERN_SCALE.max, scale)) / 100;
    return {
        tile,
        size,
        row: (docY) =>
            (((Math.floor(docY / size) % tile.height) + tile.height) % tile.height) * tile.width,
        at: (row, docX) =>
            (row + (((Math.floor(docX / size) % tile.width) + tile.width) % tile.width)) * 4
    };
}

/**
 * Fills the buffer with the pattern, nearest-neighbor. `frame` gives the buffer's place in the
 * document and `scale` is the pattern scale in percent.
 */
export function fillPattern(
    image: PixelImage,
    id: PatternRef,
    frame: FilterFrame,
    scale: number
): void {
    const sampler = patternSampler(id, scale);
    const { tile } = sampler;
    const { data, width, height } = image;
    for (let y = 0; y < height; y++) {
        const row = sampler.row(frame.y + (y + 0.5) / frame.scale);
        for (let x = 0; x < width; x++) {
            const from = sampler.at(row, frame.x + (x + 0.5) / frame.scale);
            const to = (y * width + x) * 4;
            data[to] = tile.data[from];
            data[to + 1] = tile.data[from + 1];
            data[to + 2] = tile.data[from + 2];
            data[to + 3] = 255;
        }
    }
}
