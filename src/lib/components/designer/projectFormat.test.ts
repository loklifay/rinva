import { describe, it, expect } from 'vitest';
import { getDefaultToolOptions } from '#lib/types/designer.js';
import { newShape, newText } from './vectorOptions';
import {
    MAX_CANVAS_SIDE,
    MAX_DECODED_BYTES,
    PROJECT_VERSION,
    ProjectFormatError,
    checkSurfaces,
    decodedBudget,
    parseManifest,
    type ProjectManifest
} from './projectFormat';
import { MAX_PATTERN_SIDE } from './patterns';

const WIDTH = 16;
const HEIGHT = 8;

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

function layer(index: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: `layer-${index}`,
        name: `Layer ${index}`,
        visible: true,
        opacity: 100,
        blendMode: 'normal',
        locked: false,
        maskEnabled: false,
        maskVisible: false,
        groupId: null,
        image: `layers/${index}.png`,
        kind: 'raster',
        ...fields
    };
}

function manifest(fields: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        version: PROJECT_VERSION,
        canvasWidth: WIDTH,
        canvasHeight: HEIGHT,
        layers: [layer(0)],
        groups: [],
        guides: [],
        activeLayerId: 'layer-0',
        layerCounter: 1,
        foregroundColor: '#000000',
        backgroundColor: '#FFFFFF',
        ...fields
    };
}

function reasonOf(action: () => unknown): string | null {
    try {
        action();
        return null;
    } catch (error) {
        return error instanceof ProjectFormatError ? error.reason : 'other';
    }
}

describe('project description', () => {
    it('a description saved by the editor passes', () => {
        expect(reasonOf(() => parseManifest(manifest()))).toBeNull();
    });

    it('invalid sizes, version and layers are rejected', () => {
        const broken = {
            version: -1,
            canvasWidth: -1,
            canvasHeight: 1_000_000_000,
            layers: [null],
            groups: [],
            guides: []
        };

        expect(reasonOf(() => parseManifest(broken))).toBe('malformed');
    });

    it('version: newer than ours is a separate reason, fractional and zero are corruption', () => {
        expect(reasonOf(() => parseManifest(manifest({ version: PROJECT_VERSION + 1 })))).toBe(
            'version'
        );
        expect(reasonOf(() => parseManifest(manifest({ version: 0 })))).toBe('malformed');
        expect(reasonOf(() => parseManifest(manifest({ version: 0.5 })))).toBe('malformed');
    });

    it('a canvas above the canvas limit is too large, a non-integer one is corrupted', () => {
        expect(reasonOf(() => parseManifest(manifest({ canvasWidth: MAX_CANVAS_SIDE + 1 })))).toBe(
            'tooLarge'
        );
        expect(
            reasonOf(() => parseManifest(manifest({ canvasWidth: 20_000, canvasHeight: 20_000 })))
        ).toBe('tooLarge');
        expect(reasonOf(() => parseManifest(manifest({ canvasWidth: 10.5 })))).toBe('malformed');
    });

    it('layers: an empty list, a duplicate identifier and foreign fields are rejected', () => {
        expect(reasonOf(() => parseManifest(manifest({ layers: [] })))).toBe('malformed');
        expect(
            reasonOf(() =>
                parseManifest(manifest({ layers: [layer(0), layer(1, { id: 'layer-0' })] }))
            )
        ).toBe('malformed');
        expect(
            reasonOf(() => parseManifest(manifest({ layers: [layer(0, { blendMode: 'glow' })] })))
        ).toBe('malformed');
        expect(
            reasonOf(() => parseManifest(manifest({ layers: [layer(0, { image: undefined })] })))
        ).toBe('malformed');
    });

    it('a layer link is a string; without the field the layer is linked to nothing', () => {
        const linked = manifest({
            layers: [layer(0, { linkId: 'link' }), layer(1, { linkId: 'link' })]
        });
        expect(parseManifest(linked).layers.map((item) => item.linkId)).toEqual(['link', 'link']);
        expect(parseManifest(manifest()).layers[0].linkId).toBeUndefined();
        expect(reasonOf(() => parseManifest(manifest({ layers: [layer(0, { linkId: 7 })] })))).toBe(
            'malformed'
        );
    });

    it('pass-through is a group mode, not a layer mode', () => {
        const group = {
            id: 'group-0',
            name: 'group-0',
            visible: true,
            collapsed: false,
            opacity: 100,
            blendMode: 'pass-through',
            parentId: null
        };

        expect(reasonOf(() => parseManifest(manifest({ groups: [group] })))).toBeNull();
        expect(
            reasonOf(() =>
                parseManifest(manifest({ layers: [layer(0, { blendMode: 'pass-through' })] }))
            )
        ).toBe('malformed');
    });

    it('an adjustment layer needs no pixels but does need its adjustment', () => {
        const adjustment = layer(1, {
            kind: 'adjustment',
            image: undefined,
            adjustment: { kind: 'invert' }
        });

        expect(reasonOf(() => parseManifest(manifest({ layers: [layer(0), adjustment] })))).toBe(
            null
        );
        expect(
            reasonOf(() =>
                parseManifest(
                    manifest({ layers: [layer(0), { ...adjustment, adjustment: undefined }] })
                )
            )
        ).toBe('malformed');
    });

    it('a vector layer needs no pixels but does need its full parameters', () => {
        const options = getDefaultToolOptions();
        const text = layer(1, {
            kind: 'text',
            image: undefined,
            text: { ...newText(options, '#000000', 0, 0, null), text: 'A' }
        });
        const shape = layer(2, {
            kind: 'shape',
            image: undefined,
            shape: newShape('polygon', options, '#000000', { x: 0, y: 0, width: 4, height: 4 })
        });
        const parse = (...layers: Record<string, unknown>[]) =>
            reasonOf(() => parseManifest(manifest({ layers: [layer(0), ...layers] })));

        const filter = layer(3, {
            kind: 'adjustment',
            image: undefined,
            adjustment: { kind: 'gaussianBlur', radius: 4 }
        });
        expect(parse(text, shape, filter)).toBeNull();
        expect(parse({ ...text, text: { ...(text.text as object), size: undefined } })).toBe(
            'malformed'
        );
        expect(parse({ ...text, text: { ...(text.text as object), transform: [1, 0, 0] } })).toBe(
            'malformed'
        );
        expect(parse({ ...shape, shape: { ...(shape.shape as object), shape: 'heart' } })).toBe(
            'malformed'
        );
        expect(parse({ ...text, image: 'layers/1.png' })).toBe('malformed');
        expect(parse({ ...shape, kind: 'raster', image: 'layers/2.png' })).toBe('malformed');
    });

    it('a clone refers to a project layer with pixels, but not to a clone or an adjustment', () => {
        const clone = (sourceId: string, index = 2) =>
            layer(index, {
                kind: 'clone',
                image: undefined,
                clone: { sourceId, transform: [1, 0, 0, 1, 4, 2] }
            });
        const adjustment = layer(1, {
            kind: 'adjustment',
            image: undefined,
            adjustment: { kind: 'invert' }
        });
        const parse = (...layers: Record<string, unknown>[]) =>
            reasonOf(() => parseManifest(manifest({ layers: [layer(0), adjustment, ...layers] })));

        expect(parse(clone('layer-0'))).toBeNull();
        expect(parse(clone('layer-9'))).toBe('malformed');
        expect(parse(clone('layer-1'))).toBe('malformed');
        expect(parse(clone('layer-2'))).toBe('malformed');
        expect(parse(clone('layer-0'), clone('layer-2', 3))).toBe('malformed');
        expect(parse({ ...clone('layer-0'), image: 'layers/2.png' })).toBe('malformed');
    });

    // Invalid style fields do not reject the project; `normalizeLayerStyle` clamps them.
    it('a layer style is an object or null', () => {
        const styled = (style: unknown) =>
            reasonOf(() => parseManifest(manifest({ layers: [layer(0, { style })] })));

        expect(styled(null)).toBeNull();
        expect(styled({ stroke: { width: 1_000_000, color: 7 } })).toBeNull();
        expect(styled('fx')).toBe('malformed');
        expect(styled([{ stroke: {} }])).toBe('malformed');
    });
});

describe('project surfaces', () => {
    function check(
        fields: Record<string, unknown>,
        files: Record<string, Uint8Array>,
        budget = MAX_DECODED_BYTES
    ) {
        return reasonOf(() =>
            checkSurfaces(
                parseManifest(manifest(fields)) as ProjectManifest,
                new Map(Object.entries(files)),
                budget
            )
        );
    }

    it('a layer the size of the canvas passes', () => {
        expect(check({}, { 'layers/0.png': pngHeader(WIDTH, HEIGHT) })).toBeNull();
    });

    it('a missing layer mask is corruption, not "no mask"', () => {
        expect(
            check(
                { layers: [layer(0, { mask: 'masks/0.png' })] },
                { 'layers/0.png': pngHeader(WIDTH, HEIGHT) }
            )
        ).toBe('malformed');
    });

    it('a layer of the wrong size or not a PNG is rejected before decoding', () => {
        expect(check({}, { 'layers/0.png': pngHeader(WIDTH * 2, HEIGHT) })).toBe('malformed');
        expect(check({}, { 'layers/0.png': new Uint8Array(40) })).toBe('malformed');
    });

    it('a deferred selection may have a different size, but not above the limit', () => {
        const files = {
            'layers/0.png': pngHeader(WIDTH, HEIGHT),
            'saved/0.png': pngHeader(4, 4)
        };
        expect(check({ saved: [{ name: 'A', mask: 'saved/0.png' }] }, files)).toBeNull();

        files['saved/0.png'] = pngHeader(MAX_CANVAS_SIDE, MAX_CANVAS_SIDE);
        expect(check({ saved: [{ name: 'A', mask: 'saved/0.png' }] }, files)).toBe('tooLarge');
    });

    it('a project pattern needs its own identifier and a tile within the limit, otherwise the project is corrupted', () => {
        const files = {
            'layers/0.png': pngHeader(WIDTH, HEIGHT),
            'patterns/0.png': pngHeader(32, 32)
        };
        const patterns = (fields: Record<string, unknown> = {}) => [
            { id: 'user:a', name: 'Custom', image: 'patterns/0.png', ...fields }
        ];
        expect(check({ patterns: patterns() }, files)).toBeNull();
        expect(check({ patterns: patterns({ id: 'checker' }) }, files)).toBe('malformed');
        expect(check({ patterns: patterns({ image: 'patterns/9.png' }) }, files)).toBe('malformed');

        files['patterns/0.png'] = pngHeader(MAX_PATTERN_SIDE + 1, 32);
        expect(check({ patterns: patterns() }, files)).toBe('malformed');
    });

    it('the total of unpacked layers is limited even if each one is within the limit', () => {
        const side = 16_384;
        const layers = Array.from({ length: 9 }, (_, index) =>
            layer(index, { image: 'layers/shared.png' })
        );

        expect(
            check(
                { canvasWidth: side, canvasHeight: side, layers },
                { 'layers/shared.png': pngHeader(side, side) }
            )
        ).toBe('tooLarge');
        expect(
            check(
                { canvasWidth: side, canvasHeight: side, layers: layers.slice(0, 2) },
                { 'layers/shared.png': pngHeader(side, side) }
            )
        ).toBeNull();
        expect(
            check(
                { canvasWidth: side, canvasHeight: side, layers: layers.slice(0, 2) },
                { 'layers/shared.png': pngHeader(side, side) },
                decodedBudget(2 * 1024 ** 3)
            )
        ).toBe('tooLarge');
    });

    it('the machine limit is half of its memory, but not above the ceiling', () => {
        expect(decodedBudget(8 * 1024 ** 3)).toBe(4 * 1024 ** 3);
        expect(decodedBudget(64 * 1024 ** 3)).toBe(MAX_DECODED_BYTES);
        expect(decodedBudget(null)).toBe(MAX_DECODED_BYTES);
        expect(decodedBudget(0)).toBe(MAX_DECODED_BYTES);
    });
});
