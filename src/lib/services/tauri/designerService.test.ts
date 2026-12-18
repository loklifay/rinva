import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn()
}));

import { invoke } from '@tauri-apps/api/core';
import {
    beginTimelapse,
    colorizeLineart,
    contentAwareFill,
    contentAwareMove,
    contentAwareScale,
    fillRegion,
    loadDesignerProject,
    measureDesignerImage,
    removeObject,
    saveDesignerImage,
    saveDesignerProject,
    saveDesignerRecovery,
    selectObjectMask
} from './designerService';
import type { PngBytes } from '#lib/types/designer.js';

const PNG: PngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

const mockedInvoke = vi.mocked(invoke);

/** Same layout as the Rust test `envelope_splits_params_and_image`; change both together. */
function unpackEnvelope(payload: unknown): { args: unknown; image: Uint8Array } {
    expect(payload, 'the payload must be bytes, not a string').toBeInstanceOf(Uint8Array);
    const bytes = payload as Uint8Array;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const jsonLength = view.getUint32(0, true);
    const json = new TextDecoder().decode(bytes.subarray(4, 4 + jsonLength));
    return { args: JSON.parse(json), image: bytes.subarray(4 + jsonLength) };
}

function lastCall(): { command: string; args: unknown; image: Uint8Array } {
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    const [command, payload] = mockedInvoke.mock.calls[0];
    return { command, ...unpackEnvelope(payload) };
}

beforeEach(() => {
    mockedInvoke.mockReset();
    mockedInvoke.mockResolvedValue(new Uint8Array([7, 8, 9]).buffer);
});

function packedReply(header: object, tail: number[]): ArrayBuffer {
    const json = new TextEncoder().encode(JSON.stringify(header));
    const bytes = new Uint8Array(4 + json.length + tail.length);
    new DataView(bytes.buffer).setUint32(0, json.length, true);
    bytes.set(json, 4);
    bytes.set(tail, 4 + json.length);
    return bytes.buffer;
}

/** A 2x1 image without the DOM; the envelope needs only size and bytes. */
function rgba(values: number[]): ImageData {
    return { width: 2, height: 1, data: new Uint8ClampedArray(values) } as ImageData;
}

describe('designerService envelope', () => {
    it('sends the fill sample as raw RGBA with its size and reads the coverage back', async () => {
        mockedInvoke.mockResolvedValue(packedReply({ x: 1, y: 0, width: 1, height: 1 }, [200]));

        const coverage = await fillRegion(rgba([1, 2, 3, 4, 5, 6, 7, 8]), {
            x: 1,
            y: 0,
            tolerance: 32,
            contiguous: true,
            gap: 3,
            expand: 1
        });

        const { command, args, image } = lastCall();
        expect(command).toBe('fill_region');
        expect(args).toEqual({
            x: 1,
            y: 0,
            tolerance: 32,
            contiguous: true,
            gap: 3,
            expand: 1,
            width: 2,
            height: 1
        });
        expect(Array.from(image)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect({ ...coverage, alpha: Array.from(coverage.alpha) }).toEqual({
            x: 1,
            y: 0,
            width: 1,
            height: 1,
            alpha: [200]
        });
    });

    it('refuses a coverage shorter than its rectangle', async () => {
        mockedInvoke.mockResolvedValue(packedReply({ x: 0, y: 0, width: 2, height: 1 }, [255]));
        await expect(
            fillRegion(rgba([0, 0, 0, 0, 0, 0, 0, 0]), {
                x: 0,
                y: 0,
                tolerance: 0,
                contiguous: true,
                gap: 0,
                expand: 0
            })
        ).rejects.toThrow('Fill coverage does not match its declared size');
    });

    it('sends the line art and the hints one after another', async () => {
        const colored = [255, 0, 0, 255, 0, 0, 0, 0];
        const reply = packedReply({ colors: ['#ff0000'] }, colored);
        mockedInvoke.mockResolvedValue(reply);

        const result = await colorizeLineart(
            rgba([0, 0, 0, 255, 255, 255, 255, 255]),
            rgba([255, 0, 0, 255, 0, 0, 0, 0]),
            { gap: 4 }
        );

        const { command, args, image } = lastCall();
        expect(command).toBe('colorize_lineart');
        expect(args).toEqual({ gap: 4, width: 2, height: 1 });
        expect(Array.from(image)).toEqual([
            0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255, 0, 0, 0, 0
        ]);
        expect(Array.from(result.pixels)).toEqual(colored);
        expect(result.pixels.buffer).toBe(reply);
        expect(result.colors).toEqual(['#ff0000']);
    });

    it('sends the scale source as raw RGBA with its protection and reads pixels back', async () => {
        mockedInvoke.mockResolvedValue(new Uint8Array([9, 8, 7, 6]).buffer);

        const pixels = await contentAwareScale(rgba([1, 2, 3, 4, 5, 6, 7, 8]), {
            requestId: 3,
            width: 1,
            height: 1,
            amount: 80,
            protect: new Uint8Array([255, 0]),
            protectSkin: true
        });

        const { command, args, image } = lastCall();
        expect(command).toBe('content_aware_scale_layer');
        expect(args).toEqual({
            requestId: 3,
            width: 2,
            height: 1,
            targetWidth: 1,
            targetHeight: 1,
            amount: 80,
            protect: true,
            protectSkin: true
        });
        expect(Array.from(image)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 255, 0]);
        expect(Array.from(pixels)).toEqual([9, 8, 7, 6]);
    });

    it('refuses scaled pixels of another size', async () => {
        mockedInvoke.mockResolvedValue(new Uint8Array([9, 8, 7]).buffer);
        await expect(
            contentAwareScale(rgba([0, 0, 0, 0, 0, 0, 0, 0]), {
                requestId: 1,
                width: 1,
                height: 1,
                amount: 100,
                protectSkin: false
            })
        ).rejects.toThrow('Scaled pixels do not match the requested size');
    });

    it('sends the fill mask right after the image', async () => {
        const mask: PngBytes = new Uint8Array([9, 9, 9]);
        await contentAwareFill(PNG, mask, {
            requestId: 5,
            sampling: 'wholeLayer',
            colorAdaptation: 'default',
            rotationAdaptation: 'none',
            scale: false,
            mirror: false,
            expand: 4
        });

        const { command, args, image } = lastCall();
        expect(command).toBe('content_aware_fill');
        expect(args).toEqual({
            requestId: 5,
            imageLen: PNG.length,
            maskLen: mask.length,
            regionLen: 0,
            sampling: 'wholeLayer',
            colorAdaptation: 'default',
            rotationAdaptation: 'none',
            scale: false,
            mirror: false,
            expand: 4
        });
        expect(Array.from(image)).toEqual([...Array.from(PNG), ...Array.from(mask)]);
    });

    it('sends the stroke, the selection and the flattened document after the layer', async () => {
        const stroke: PngBytes = new Uint8Array([9, 9, 9]);
        const selection: PngBytes = new Uint8Array([7, 7]);
        const composite: PngBytes = new Uint8Array([4]);
        await removeObject(PNG, stroke, { requestId: 7, selection, composite });

        const { command, args, image } = lastCall();
        expect(command).toBe('remove_object');
        expect(args).toEqual({
            requestId: 7,
            imageLen: PNG.length,
            maskLen: stroke.length,
            selectionLen: selection.length
        });
        expect(Array.from(image)).toEqual([
            ...Array.from(PNG),
            ...Array.from(stroke),
            ...Array.from(selection),
            ...Array.from(composite)
        ]);
    });

    it('sends a zero selection length for a removal without a selection', async () => {
        const stroke: PngBytes = new Uint8Array([9, 9, 9]);
        await removeObject(PNG, stroke, { requestId: 8 });

        const { args, image } = lastCall();
        expect(args).toEqual({
            requestId: 8,
            imageLen: PNG.length,
            maskLen: stroke.length,
            selectionLen: 0
        });
        expect(Array.from(image)).toEqual([...Array.from(PNG), ...Array.from(stroke)]);
    });

    it('sends the selection mask of a content-aware move right after the layer', async () => {
        const mask: PngBytes = new Uint8Array([9, 9]);
        await contentAwareMove(PNG, mask, {
            requestId: 3,
            matrix: [1, 0, 0, 1, -4, 12],
            mode: 'extend',
            structure: 5,
            color: 8
        });

        const { command, args, image } = lastCall();
        expect(command).toBe('content_aware_move');
        expect(args).toEqual({
            requestId: 3,
            imageLen: PNG.length,
            matrix: [1, 0, 0, 1, -4, 12],
            mode: 'extend',
            structure: 5,
            color: 8
        });
        expect(Array.from(image)).toEqual([...Array.from(PNG), ...Array.from(mask)]);
    });

    it('sends the sampling area and the flattened document after the mask', async () => {
        const mask: PngBytes = new Uint8Array([9, 9, 9]);
        const region: PngBytes = new Uint8Array([7, 7]);
        const composite: PngBytes = new Uint8Array([4]);
        await contentAwareFill(PNG, mask, {
            requestId: 9,
            sampling: 'region',
            colorAdaptation: 'high',
            rotationAdaptation: 'full',
            scale: true,
            mirror: true,
            expand: 8,
            region,
            composite
        });

        const { args, image } = lastCall();
        expect(args).toEqual({
            requestId: 9,
            imageLen: PNG.length,
            maskLen: mask.length,
            regionLen: region.length,
            sampling: 'region',
            colorAdaptation: 'high',
            rotationAdaptation: 'full',
            scale: true,
            mirror: true,
            expand: 8
        });
        expect(Array.from(image)).toEqual([
            ...Array.from(PNG),
            ...Array.from(mask),
            ...Array.from(region),
            ...Array.from(composite)
        ]);
    });

    it('sends camelCase parameter names for every command', async () => {
        const cases: Array<[string, () => Promise<unknown>, unknown]> = [
            [
                'save_designer_image',
                () =>
                    saveDesignerImage(PNG, {
                        path: 'C:\\out.png',
                        format: null,
                        quality: 90,
                        existing: { replace: '1.2.3.4' }
                    }),
                {
                    path: 'C:\\out.png',
                    format: null,
                    quality: 90,
                    existing: { replace: '1.2.3.4' }
                }
            ],
            [
                'select_object',
                () =>
                    selectObjectMask(PNG, {
                        requestId: 3,
                        modelType: 'isnet',
                        customModelPath: null,
                        device: 'auto'
                    }),
                { requestId: 3, modelType: 'isnet', customModelPath: null, device: 'auto' }
            ],
            [
                'measure_designer_image',
                () =>
                    measureDesignerImage(
                        { key: 'export:7', png: PNG },
                        { format: 'webp', quality: 75 }
                    ),
                { format: 'webp', quality: 75, source: 'export:7' }
            ]
        ];

        for (const [command, call, expectedArgs] of cases) {
            mockedInvoke.mockClear();
            await call();

            const actual = lastCall();
            expect(actual.command).toBe(command);
            expect(actual.args).toEqual(expectedArgs);
            expect(Array.from(actual.image)).toEqual(Array.from(PNG));
        }
    });
});

describe('timelapse recording', () => {
    it('sends the start parameters as one object, with the answer of the save dialog', async () => {
        mockedInvoke.mockClear();
        const start = {
            id: 7,
            path: 'C:\\timelapse.gif',
            existing: { replace: '1.2.3.4' },
            format: 'gif',
            width: 4,
            height: 3,
            frames: 2
        } as const;

        await beginTimelapse(start);

        expect(mockedInvoke.mock.calls).toEqual([['begin_timelapse', { start }]]);
    });
});

describe('project container', () => {
    it('sends the document description in the parameters and the layers as bytes after it', async () => {
        const layer: PngBytes = new Uint8Array([1, 2, 3, 4]);
        const mask: PngBytes = new Uint8Array([5, 6]);

        await saveDesignerProject('C:/doc.rinva', { replace: '1.2.3.4' }, { version: 1 }, [
            { name: 'layers/0.png', bytes: layer },
            { name: 'masks/0.png', bytes: mask }
        ]);

        const { command, args, image } = lastCall();
        expect(command).toBe('save_designer_project');
        expect(args).toEqual({
            path: 'C:/doc.rinva',
            existing: { replace: '1.2.3.4' },
            manifest: { version: 1 },
            blobs: [
                { name: 'layers/0.png', len: 4 },
                { name: 'masks/0.png', len: 2 }
            ]
        });
        expect(Array.from(image)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('sends all surfaces to the draft, with bytes only for those not already there', async () => {
        mockedInvoke.mockResolvedValue([]);

        await saveDesignerRecovery(
            { version: 1 },
            [
                { name: 'layers/0.png', id: 'kept', bytes: new Uint8Array([1, 2, 3]) },
                { name: 'layers/1.png', id: 'fresh', bytes: new Uint8Array([4, 5]) },
                { name: 'masks/1.png', id: 'fresh', bytes: new Uint8Array([4, 5]) }
            ],
            new Set(['kept'])
        );

        const { command, args, image } = lastCall();
        expect(command).toBe('save_designer_recovery');
        expect(args).toEqual({
            manifest: { version: 1 },
            surfaces: [
                { name: 'layers/0.png', id: 'kept', len: 3 },
                { name: 'layers/1.png', id: 'fresh', len: 2 },
                { name: 'masks/1.png', id: 'fresh', len: 2 }
            ],
            sent: ['fresh']
        });
        expect(Array.from(image)).toEqual([4, 5]);
    });

    it('parses the response with the same envelope the request is sent in', async () => {
        const json = new TextEncoder().encode(
            JSON.stringify({
                manifest: { version: 1, canvasWidth: 8 },
                blobs: [
                    { name: 'layers/0.png', len: 3 },
                    { name: 'sampling.png', len: 1 }
                ]
            })
        );
        const reply = new Uint8Array(4 + json.length + 4);
        new DataView(reply.buffer).setUint32(0, json.length, true);
        reply.set(json, 4);
        reply.set([10, 11, 12, 13], 4 + json.length);
        mockedInvoke.mockResolvedValue(reply.buffer);

        const { manifest, blobs } = await loadDesignerProject('C:/doc.rinva');

        expect(manifest).toEqual({ version: 1, canvasWidth: 8 });
        expect(blobs.map((blob) => blob.name)).toEqual(['layers/0.png', 'sampling.png']);
        expect(Array.from(blobs[0].bytes)).toEqual([10, 11, 12]);
        expect(Array.from(blobs[1].bytes)).toEqual([13]);
        // Copying every layer would double peak memory when opening a large project.
        expect(blobs.every((blob) => blob.bytes.buffer === reply.buffer)).toBe(true);
    });

    it('rejects a response shorter than the declared layers', async () => {
        const json = new TextEncoder().encode(
            JSON.stringify({ manifest: {}, blobs: [{ name: 'layers/0.png', len: 5 }] })
        );
        const reply = new Uint8Array(4 + json.length + 2);
        new DataView(reply.buffer).setUint32(0, json.length, true);
        reply.set(json, 4);
        mockedInvoke.mockResolvedValue(reply.buffer);

        await expect(loadDesignerProject('C:/doc.rinva')).rejects.toThrow(
            'Project reply is shorter than its blobs'
        );
    });

    it('rejects a response longer than the declared layers', async () => {
        const json = new TextEncoder().encode(
            JSON.stringify({ manifest: {}, blobs: [{ name: 'layers/0.png', len: 1 }] })
        );
        const reply = new Uint8Array(4 + json.length + 2);
        new DataView(reply.buffer).setUint32(0, json.length, true);
        reply.set(json, 4);
        mockedInvoke.mockResolvedValue(reply.buffer);

        await expect(loadDesignerProject('C:/doc.rinva')).rejects.toThrow(
            'Project reply is longer than its blobs'
        );
    });
});
