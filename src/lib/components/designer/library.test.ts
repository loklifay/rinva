import { describe, it, expect } from 'vitest';
import { addLibraryStyle, readLibraryStyles, renameLibraryStyle } from './library';
import { DEFAULT_LAYER_STYLE, withEffect } from './layerStyleFormat';
import { parseLibraryManifest } from './libraryFile';

const SHADOW = withEffect(DEFAULT_LAYER_STYLE, 'dropShadow', { enabled: true, size: 4 });

describe('layer style library', () => {
    it('broken entries and duplicate ids are dropped from settings', () => {
        const styles = readLibraryStyles([
            { id: 'a', name: 'Shadow', style: SHADOW },
            { id: 'a', name: 'Duplicate', style: SHADOW },
            { id: 'b', name: '  ', style: SHADOW },
            { id: 'c', name: 'No style', style: null },
            { id: 'd', name: 'List', style: [] },
            { name: 'No id', style: SHADOW },
            'string'
        ]);

        expect(styles).toEqual([{ id: 'a', name: 'Shadow', style: SHADOW }]);
        expect(readLibraryStyles(undefined)).toEqual([]);
    });

    it('a style from settings is normalized: the legacy format is converted and the limits hold', () => {
        const [legacy, huge] = readLibraryStyles([
            {
                id: 'a',
                name: 'Old shadow',
                style: {
                    shadow: { offsetX: 0, offsetY: 6, blur: 4, color: '#000000', opacity: 50 }
                }
            },
            { id: 'b', name: 'Huge stroke', style: { stroke: { enabled: true, width: 1e9 } } }
        ]);

        expect(legacy.style.dropShadow).toMatchObject({ enabled: true, distance: 6, size: 4 });
        expect(huge.style.stroke.width).toBeLessThanOrEqual(50);
    });

    it('a saved style is a copy, not a reference to the layer style', () => {
        const style = structuredClone(SHADOW);
        const [saved] = addLibraryStyle([], 'Shadow', style);

        style.dropShadow.size = 40;

        expect(saved.style.dropShadow.size).toBe(4);
    });

    it('an empty name is rejected', () => {
        const styles = [{ id: 'a', name: 'Shadow', style: SHADOW }];

        expect(renameLibraryStyle(styles, 'a', '   ')).toBe(styles);
        expect(renameLibraryStyle(styles, 'a', ' Light ')[0].name).toBe('Light');
    });
});

describe('pattern and brush tip library', () => {
    function pngHeader(width: number, height: number): Uint8Array {
        const header = new Uint8Array(33);
        header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const view = new DataView(header.buffer);
        view.setUint32(8, 13);
        header.set([0x49, 0x48, 0x44, 0x52], 12);
        view.setUint32(16, width);
        view.setUint32(20, height);
        return header;
    }

    it('entries without their own image, with a duplicate id, a foreign name or an oversized tile are dropped from the file', () => {
        const files = new Map([
            ['patterns/0.png', pngHeader(16, 16)],
            ['patterns/1.png', pngHeader(1024, 16)],
            ['tips/0.png', pngHeader(32, 32)]
        ]);
        const parsed = parseLibraryManifest(
            {
                version: 1,
                patterns: [
                    { id: 'user:a', name: 'Checks', file: 'patterns/0.png' },
                    { id: 'user:a', name: 'Duplicate', file: 'patterns/0.png' },
                    { id: 'user:b', name: 'Huge', file: 'patterns/1.png' },
                    { id: 'user:c', name: 'Missing', file: 'patterns/9.png' },
                    { id: 'checker', name: 'Built-in', file: 'patterns/0.png' },
                    { id: 'user:d', name: ' ', file: 'patterns/0.png' }
                ],
                brushTips: [
                    { id: 'tip:a', file: 'tips/0.png' },
                    { id: 'user:a', file: 'tips/0.png' }
                ]
            },
            files
        );

        expect(parsed).toEqual({
            patterns: [{ id: 'user:a', name: 'Checks', file: 'patterns/0.png' }],
            brushTips: [{ id: 'tip:a', file: 'tips/0.png' }]
        });
        expect(parseLibraryManifest(null, files)).toEqual({ patterns: [], brushTips: [] });
    });
});
