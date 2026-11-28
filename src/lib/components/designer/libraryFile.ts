import type { PngBytes } from '#lib/types/designer.js';
import { isBrushTipId, type BrushTipId } from './brushTips';
import { encodePng, pngSize, pngToCanvas } from './png';
import {
    MAX_PATTERN_SIDE,
    isUserPatternId,
    type PatternTile,
    type UserPatternId
} from './patterns';

/**
 * User library of patterns and brush tips, stored as a ZIP container in the data folder.
 * Kept out of settings because tiles weigh hundreds of kilobytes and settings are rewritten often.
 */

export const LIBRARY_VERSION = 1;

export interface LibraryPatternEntry {
    id: UserPatternId;
    name: string;
    file: string;
}

export interface LibraryTipEntry {
    id: BrushTipId;
    file: string;
}

export interface LibraryManifest {
    version: number;
    patterns: LibraryPatternEntry[];
    brushTips: LibraryTipEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fitsFile(files: ReadonlyMap<string, Uint8Array>, file: unknown): file is string {
    if (typeof file !== 'string') return false;
    const bytes = files.get(file);
    const size = bytes ? pngSize(bytes) : null;
    return !!size && size.width <= MAX_PATTERN_SIDE && size.height <= MAX_PATTERN_SIDE;
}

/** Lenient manifest parse: entries without a unique id, a name or a fitting image are dropped. */
export function parseLibraryManifest(
    raw: unknown,
    files: ReadonlyMap<string, Uint8Array>
): Pick<LibraryManifest, 'patterns' | 'brushTips'> {
    const patterns: LibraryPatternEntry[] = [];
    const brushTips: LibraryTipEntry[] = [];
    if (!isRecord(raw)) return { patterns, brushTips };
    const seen = new Set<string>();
    for (const item of Array.isArray(raw.patterns) ? raw.patterns : []) {
        if (!isRecord(item)) continue;
        const { id, name, file } = item;
        if (!isUserPatternId(id) || seen.has(id)) continue;
        if (typeof name !== 'string' || name.trim() === '' || !fitsFile(files, file)) continue;
        seen.add(id);
        patterns.push({ id, name, file });
    }
    for (const item of Array.isArray(raw.brushTips) ? raw.brushTips : []) {
        if (!isRecord(item)) continue;
        const { id, file } = item;
        if (!isBrushTipId(id) || seen.has(id) || !fitsFile(files, file)) continue;
        seen.add(id);
        brushTips.push({ id, file });
    }
    return { patterns, brushTips };
}

export async function encodeTile(tile: PatternTile): Promise<PngBytes> {
    const canvas = new OffscreenCanvas(tile.width, tile.height);
    const context = canvas.getContext('2d');
    if (context) {
        const image = context.createImageData(tile.width, tile.height);
        image.data.set(tile.data);
        context.putImageData(image, 0, 0);
    }
    return encodePng(canvas);
}

export async function decodeTile(bytes: PngBytes): Promise<PatternTile> {
    const canvas = await pngToCanvas(bytes);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No 2D context for a pattern tile');
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    return { width: canvas.width, height: canvas.height, data };
}
