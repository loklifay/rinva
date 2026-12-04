import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    BATCH_OUTPUT_FORMATS,
    OUTPUT_FORMATS,
    codecOptions,
    frameChoice,
    initialFormat,
    keepsEveryFrame
} from './convertFormats';

// A Rust test writes the snapshot from converted files: which formats kept transparency.
const SNAPSHOT = resolve(
    process.cwd(),
    'src-tauri/tests/snapshots/file_ops__transparent_output_formats.snap'
);

/** Strips the insta header: two `---` lines and the metadata between them. */
function readRustTransparency(): Record<string, boolean> {
    const raw = readFileSync(SNAPSHOT, 'utf-8');
    const body = raw
        .split(/^---\r?$|^---$/m)
        .slice(2)
        .join('---');
    if (!body.trim()) throw new Error(`empty format snapshot: ${SNAPSHOT}`);
    return JSON.parse(body) as Record<string, boolean>;
}

describe('conversion format when the dialog opens', () => {
    it('uses the remembered format', () => {
        expect(initialFormat('webp', false)).toBe('webp');
        expect(initialFormat('svg', false)).toBe('svg');
    });

    it('for an SVG source it does not pick the unavailable SVG and falls back to the first available format', () => {
        expect(initialFormat('svg', true)).toBe('png');
    });

    it('without a remembered format, or with an unknown one, picks the first', () => {
        expect(initialFormat('', false)).toBe('png');
        expect(initialFormat('avif', true)).toBe('png');
    });
});

describe('batch conversion formats', () => {
    it('take labels and order from the shared catalog', () => {
        expect(BATCH_OUTPUT_FORMATS.map((format) => format.label)).toEqual([
            'PNG',
            'JPG',
            'WebP',
            'GIF',
            'BMP',
            'TIFF'
        ]);
        for (const format of BATCH_OUTPUT_FORMATS) {
            expect(OUTPUT_FORMATS).toContain(format);
        }
    });
});

describe('formats that keep every frame', () => {
    it('are the source container and every pair of animated formats', () => {
        for (const source of ['gif', 'png', 'webp']) {
            for (const target of ['gif', 'png', 'webp'] as const) {
                expect(keepsEveryFrame(source, target), `${source} to ${target}`).toBe(true);
            }
        }
        expect(keepsEveryFrame('tif', 'tiff')).toBe(true);
        expect(keepsEveryFrame('tiff', 'gif')).toBe(false);
        expect(keepsEveryFrame('gif', 'tiff')).toBe(false);
        expect(keepsEveryFrame('gif', 'jpg')).toBe(false);
    });
});

describe('frame controls of the conversion dialog', () => {
    it('a single frame needs neither the option nor the selector', () => {
        expect(frameChoice('gif', 'jpg', 1, true)).toEqual({
            showsKeepAllToggle: false,
            keepsAllFrames: false,
            showsFrameSelector: false,
            overwriteKeepsFrames: false
        });
    });

    it('a format without frames offers only the selector', () => {
        expect(frameChoice('gif', 'jpg', 5, true)).toEqual({
            showsKeepAllToggle: false,
            keepsAllFrames: false,
            showsFrameSelector: true,
            overwriteKeepsFrames: false
        });
    });

    it('an animated format follows the option', () => {
        expect(frameChoice('png', 'gif', 5, true)).toEqual({
            showsKeepAllToggle: true,
            keepsAllFrames: true,
            showsFrameSelector: false,
            overwriteKeepsFrames: false
        });
        expect(frameChoice('webp', 'png', 5, false)).toEqual({
            showsKeepAllToggle: true,
            keepsAllFrames: false,
            showsFrameSelector: true,
            overwriteKeepsFrames: false
        });
    });

    it('one frame of the source format warns that a write over the source keeps every frame', () => {
        for (const [source, target] of [
            ['gif', 'gif'],
            ['png', 'png'],
            ['webp', 'webp'],
            ['tif', 'tiff']
        ] as const) {
            expect(frameChoice(source, target, 5, false), source).toEqual({
                showsKeepAllToggle: true,
                keepsAllFrames: false,
                showsFrameSelector: true,
                overwriteKeepsFrames: true
            });
            expect(frameChoice(source, target, 5, true).overwriteKeepsFrames, source).toBe(false);
        }
    });
});

describe('codec parameters', () => {
    const fields = { jpegQuality: 91, webpQuality: 72, pngCompression: 3 };

    it('each format receives only its own setting', () => {
        expect(codecOptions('jpg', fields)).toEqual({ quality: 91, pngCompression: undefined });
        expect(codecOptions('webp', fields)).toEqual({ quality: 72, pngCompression: undefined });
        expect(codecOptions('png', fields)).toEqual({ quality: undefined, pngCompression: 3 });
        expect(codecOptions('tiff', fields)).toEqual({
            quality: undefined,
            pngCompression: undefined
        });
    });
});

describe('transparency of conversion formats', () => {
    // SVG comes from tracing, so it has no background to flatten.
    it('the background field is shown exactly for the formats where the backend flattens alpha', () => {
        const raster = OUTPUT_FORMATS.filter((format) => format.value !== 'svg');
        expect(
            Object.fromEntries(raster.map((format) => [format.value, format.supportsTransparency]))
        ).toEqual(readRustTransparency());
    });
});
