import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

vi.mock('#lib/services/tauri/index.js', () => ({
    clearDesignerRecovery: vi.fn().mockResolvedValue(undefined),
    designerRecoverySavedAt: vi.fn().mockResolvedValue(null),
    loadDesignerProject: vi.fn(),
    loadDesignerRecovery: vi.fn(),
    physicalMemoryBytes: vi.fn().mockResolvedValue(null),
    saveDesignerProject: vi.fn().mockResolvedValue(null),
    saveDesignerRecovery: vi.fn().mockResolvedValue([]),
    setAsideDesignerRecovery: vi.fn().mockResolvedValue(true)
}));
vi.mock('./placeFile', () => ({ decodeFileImage: vi.fn() }));

import { designerStore } from '#lib/stores/designer.svelte.js';
import {
    clearDesignerRecovery,
    loadDesignerProject,
    loadDesignerRecovery,
    physicalMemoryBytes,
    saveDesignerProject,
    saveDesignerRecovery,
    setAsideDesignerRecovery,
    type ProjectBlob,
    type RecoveryBlob
} from '#lib/services/tauri/index.js';
import { decodeFileImage } from './placeFile';
import {
    getDefaultToolOptions,
    type Affine,
    type Assistant,
    type ProjectDocument
} from '#lib/types/designer.js';
import { FakeCanvas, installFakeCanvas } from './history/fakeCanvas';
import { newShape, newText } from './vectorOptions';
import { DEFAULT_LAYER_STYLE, STYLE_LIMITS } from './layerStyleFormat';
import { defaultFilter, type Filter } from './filters';
import {
    discardRecovery,
    onlyProjectKeeps,
    readProject,
    readRecovery,
    recoveryOrigin,
    saveProject,
    saveRecovery,
    setAsideRecovery
} from './project';
import type { ProjectManifest } from './projectFormat';
import {
    DEFAULT_PATTERN,
    isKnownPattern,
    newUserPatternId,
    registerUserPattern,
    userPattern,
    type UserPatternId
} from './patterns';
import { newSmartFilter, newSmartObject, sharedSurface } from './smartObjects';
import { newCloneLayer } from './cloneLayers';
import { newColorizeMask } from './colorizeMask';
import { bumpLayerPixels } from './pixelRevisions';
import { linkedPaths, updateLinkedLayers } from './linkedFiles';

const WIDTH = 8;
const HEIGHT = 8;

/** PNG signature plus the IHDR chunk, from which sizes are read before decoding. */
const PNG_HEADER_LENGTH = 33;

function pngHeader(width: number, height: number): Uint8Array {
    const header = new Uint8Array(PNG_HEADER_LENGTH);
    header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(header.buffer);
    view.setUint32(8, 13);
    header.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return header;
}

/** Browser-like codec: encoding copies pixels at call time; a "PNG" is a header plus raw pixels. */
function installPngCodec(): void {
    Object.assign(FakeCanvas.prototype, {
        convertToBlob(this: FakeCanvas) {
            const bytes = new Uint8Array(PNG_HEADER_LENGTH + this.data.length);
            bytes.set(pngHeader(this.width, this.height));
            bytes.set(this.data, PNG_HEADER_LENGTH);
            return Promise.resolve({ arrayBuffer: async () => bytes.buffer } as Blob);
        }
    });
    globalThis.createImageBitmap = vi.fn(async () => ({
        width: WIDTH,
        height: HEIGHT,
        close: () => {}
    })) as unknown as typeof createImageBitmap;
}

function paintActive(value: number): void {
    const ctx = designerStore.getActiveLayer()!.canvas!.getContext('2d')!;
    const patch = ctx.createImageData(WIDTH, HEIGHT);
    patch.data.fill(value);
    ctx.putImageData(patch, 0, 0);
}

function lastRecovery(): { manifest: ProjectManifest; blobs: RecoveryBlob[] } {
    const [manifest, blobs] = vi.mocked(saveDesignerRecovery).mock.lastCall!;
    return { manifest: manifest as ProjectManifest, blobs };
}

beforeAll(() => {
    installFakeCanvas();
    installPngCodec();
});

beforeEach(() => {
    vi.mocked(saveDesignerRecovery).mockReset().mockResolvedValue([]);
    vi.mocked(clearDesignerRecovery).mockReset().mockResolvedValue(undefined);
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
});

describe('autosave draft', () => {
    it('the document snapshot is taken at the moment of the call', async () => {
        paintActive(10);
        designerStore.addLayer('Layer 2');

        const written = saveRecovery();
        designerStore.setLayerName(designerStore.state.layers[0].id, 'Another name');
        designerStore.setActiveLayer(designerStore.state.layers[0].id);
        paintActive(99);
        designerStore.removeLayer(designerStore.state.layers[1].id);
        designerStore.setCanvasSize(WIDTH / 2, HEIGHT / 2);
        await written;

        const { manifest, blobs } = lastRecovery();
        expect(manifest.canvasWidth).toBe(WIDTH);
        expect(manifest.layers.map((layer) => layer.name)).toEqual(['Background', 'Layer 2']);
        const background = blobs.find((blob) => blob.name === manifest.layers[0].image);
        expect(background?.bytes[PNG_HEADER_LENGTH]).toBe(10);
    });

    it('an unedited raster is taken from the previous snapshot, an edited one is re-encoded', async () => {
        paintActive(10);
        const layerId = designerStore.state.layers[0].id;

        await saveRecovery();
        const first = lastRecovery();
        await saveRecovery();
        const second = lastRecovery();
        paintActive(20);
        bumpLayerPixels(layerId);
        await saveRecovery();
        const third = lastRecovery();

        const image = (save: ReturnType<typeof lastRecovery>) =>
            save.blobs.find((blob) => blob.name === save.manifest.layers[0].image)?.bytes;
        expect(image(second)).toBe(image(first));
        expect(image(third)?.[PNG_HEADER_LENGTH]).toBe(20);
    });

    it('an immutable surface is taken from the previous snapshot, a replaced one is re-encoded', async () => {
        const layerId = designerStore.state.layers[0].id;
        const colorizeWith = (result: OffscreenCanvas) =>
            designerStore.setLayerColorize(layerId, {
                ...newColorizeMask(),
                result: sharedSurface(result)
            });
        colorizeWith(new OffscreenCanvas(WIDTH, HEIGHT));

        await saveRecovery();
        const first = lastRecovery();
        await saveRecovery();
        const second = lastRecovery();
        colorizeWith(new OffscreenCanvas(WIDTH, HEIGHT));
        await saveRecovery();
        const third = lastRecovery();

        const result = (save: ReturnType<typeof lastRecovery>) =>
            save.blobs.find((blob) => blob.name === save.manifest.layers[0].colorize?.result)
                ?.bytes;
        expect(result(first)).toBeDefined();
        expect(result(second)).toBe(result(first));
        expect(result(third)).not.toBe(result(second));
    });

    it('cleanup on exit waits for a write already in progress', async () => {
        let finishWrite: () => void = () => {};
        vi.mocked(saveDesignerRecovery).mockReturnValue(
            new Promise((resolve) => {
                finishWrite = () => resolve([]);
            })
        );

        const written = saveRecovery();
        const cleared = discardRecovery();
        await vi.waitFor(() => expect(saveDesignerRecovery).toHaveBeenCalled());

        expect(clearDesignerRecovery).not.toHaveBeenCalled();

        finishWrite();
        await Promise.all([written, cleared]);

        expect(clearDesignerRecovery).toHaveBeenCalledTimes(1);
    });

    it('a failed write does not stop the queue', async () => {
        vi.mocked(saveDesignerRecovery).mockRejectedValueOnce(new Error('disk full'));

        await expect(saveRecovery()).rejects.toThrow('disk full');
        await discardRecovery();

        expect(clearDesignerRecovery).toHaveBeenCalledTimes(1);
    });

    it('the next write treats only the files of the previous draft as written', async () => {
        paintActive(10);
        const layerId = designerStore.state.layers[0].id;

        await discardRecovery();
        await saveRecovery();
        const first = vi.mocked(saveDesignerRecovery).mock.lastCall!;
        paintActive(20);
        bumpLayerPixels(layerId);
        await saveRecovery();
        const second = vi.mocked(saveDesignerRecovery).mock.lastCall!;
        await discardRecovery();
        await saveRecovery();
        const third = vi.mocked(saveDesignerRecovery).mock.lastCall!;

        const imageId = ([manifest, blobs]: typeof first) =>
            blobs.find((blob) => blob.name === (manifest as ProjectManifest).layers[0].image)?.id;
        expect([...first[2]]).toEqual([]);
        expect([...second[2]]).toEqual(first[1].map((blob) => blob.id));
        expect(imageId(second)).not.toBe(imageId(first));
        expect([...third[2]]).toEqual([]);
        expect(imageId(third)).toBe(imageId(second));
    });

    it('a write after the draft was set aside treats no file as written', async () => {
        await saveRecovery();

        const aside = setAsideRecovery(false);
        await saveRecovery();
        await aside;

        expect(setAsideDesignerRecovery).toHaveBeenCalledTimes(1);
        expect([...vi.mocked(saveDesignerRecovery).mock.lastCall![2]]).toEqual([]);
    });

    it('a draft that opening would refuse as too large leaves the previous draft in place', async () => {
        await saveRecovery();
        // Half of physical memory is the budget: here one and a half layers.
        vi.mocked(physicalMemoryBytes).mockResolvedValueOnce(WIDTH * HEIGHT * 4 * 3);
        designerStore.addLayer('Layer 2');

        await expect(saveRecovery()).rejects.toMatchObject({ reason: 'tooLarge' });
        expect(saveDesignerRecovery).toHaveBeenCalledTimes(1);
    });

    it('a repeated write sends bytes only for files that were missing from the draft', async () => {
        designerStore.addLayer('Layer 2');
        await saveRecovery();
        const [lost, ...kept] = lastRecovery().blobs.map((blob) => blob.id);
        vi.mocked(saveDesignerRecovery).mockResolvedValueOnce([lost]);

        await saveRecovery();

        const calls = vi.mocked(saveDesignerRecovery).mock.calls;
        expect(calls).toHaveLength(3);
        expect([...calls[1][2]].sort()).toEqual([lost, ...kept].sort());
        expect([...calls[2][2]].sort()).toEqual(kept.sort());
        expect(calls[2][1]).toBe(calls[1][1]);
    });

    it('files that go missing one after another are all sent before the draft counts as written', async () => {
        designerStore.addLayer('Layer 2');
        await saveRecovery();
        const [first, second] = lastRecovery().blobs.map((blob) => blob.id);
        vi.mocked(saveDesignerRecovery)
            .mockResolvedValueOnce([first])
            .mockResolvedValueOnce([second]);

        await saveRecovery();

        const [, ...calls] = vi.mocked(saveDesignerRecovery).mock.calls;
        expect(calls.map(([, , stored]) => [...stored])).toEqual([[first, second], [second], []]);
    });

    it('a draft the backend keeps refusing is not taken for written', async () => {
        await saveRecovery();
        const [lost] = lastRecovery().blobs.map((blob) => blob.id);
        vi.mocked(saveDesignerRecovery).mockResolvedValue([lost]);

        await expect(saveRecovery()).rejects.toThrow();
        vi.mocked(saveDesignerRecovery).mockResolvedValue([]);
        await saveRecovery();

        expect([...vi.mocked(saveDesignerRecovery).mock.lastCall![2]]).toEqual([lost]);
    });

    it('selection, deferred selection and an unedited pattern are taken from the previous snapshot', async () => {
        const pattern = newUserPatternId();
        registerUserPattern({
            id: pattern,
            name: 'Custom',
            tile: { width: 2, height: 2, data: new Uint8ClampedArray(16) }
        });
        designerStore.addAdjustmentLayer({ kind: 'patternFill', pattern, scale: 100 }, 'Pattern');
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 1, y: 1, width: 4, height: 4 },
            feather: 0,
            antiAlias: false
        });
        designerStore.saveSelection('Channel', {
            width: WIDTH,
            height: HEIGHT,
            data: new Uint8Array(WIDTH * HEIGHT).fill(255)
        });

        await saveRecovery();
        const first = lastRecovery();
        designerStore.setLayerName(designerStore.state.layers[0].id, 'Another name');
        await saveRecovery();
        const second = lastRecovery();

        const idOf = (save: ReturnType<typeof lastRecovery>, name: string | undefined) =>
            save.blobs.find((blob) => blob.name === name)?.id;
        for (const name of [
            first.manifest.selection?.mask,
            first.manifest.saved?.[0]?.mask,
            first.manifest.patterns?.[0]?.image
        ]) {
            expect(idOf(first, name)).toBeDefined();
            expect(idOf(second, name)).toBe(idOf(first, name));
        }

        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 2, height: 2 },
            feather: 0,
            antiAlias: false
        });
        await saveRecovery();
        const third = lastRecovery();
        expect(idOf(third, third.manifest.selection?.mask)).not.toBe(
            idOf(second, second.manifest.selection?.mask)
        );
    });
});

describe('filter layer in a project', () => {
    it.each<Filter>([
        {
            kind: 'addNoise',
            amount: 25,
            monochrome: true,
            distribution: 'uniform',
            seed: 1234
        },
        {
            ...(defaultFilter('cameraRaw') as Extract<Filter, { kind: 'cameraRaw' }>),
            exposure: -1.25,
            clarity: 40,
            vignetteAmount: -30,
            grainAmount: 20,
            seed: 99
        }
    ])('reopens with the same "$kind" filter', async (filter) => {
        designerStore.addAdjustmentLayer(filter, 'Noise');
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest, blobs });

        const document = await readRecovery();

        const reopened = document.layers.find((layer) => layer.name === 'Noise');
        expect(reopened?.kind).toBe('adjustment');
        expect(reopened?.canvas).toBeNull();
        expect(reopened?.adjustment).toEqual(filter);
    });

    // A billion-pixel radius would stall compositing on every frame.
    it('out-of-range parameters are clamped back into range on open', async () => {
        designerStore.addAdjustmentLayer({ kind: 'gaussianBlur', radius: 4 }, 'Blur');
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const layers = manifest.layers.map((layer) =>
            layer.name === 'Blur'
                ? { ...layer, adjustment: { kind: 'gaussianBlur' as const, radius: 1e9 } }
                : layer
        );
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: { ...manifest, layers },
            blobs
        });

        const document = await readRecovery();

        expect(document.layers.find((layer) => layer.name === 'Blur')?.adjustment).toEqual({
            kind: 'gaussianBlur',
            radius: 250
        });
    });
});

describe('layer style in a project', () => {
    async function reopenWithStyle(style: unknown) {
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const layers = manifest.layers.map((layer) => ({ ...layer, style: style as object }));
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: { ...manifest, layers },
            blobs
        });
        return (await readRecovery()).layers[0].style;
    }

    // Legacy format: stroke, offset shadow, glow, color overlay; a present section means enabled.
    it('a style in the legacy format opens with the same appearance', async () => {
        const style = await reopenWithStyle({
            stroke: { width: 3, color: '#112233', opacity: 90 },
            shadow: { offsetX: 4, offsetY: -3, blur: 8, color: '#000000', opacity: 60 },
            glow: { offsetX: 0, offsetY: 0, blur: 12, color: '#ffffff', opacity: 70 },
            colorOverlay: { color: '#ff0000', opacity: 50 }
        });

        expect(style?.stroke).toEqual({
            ...DEFAULT_LAYER_STYLE.stroke,
            enabled: true,
            width: 3,
            color: '#112233',
            opacity: 90
        });
        expect(style?.outerGlow).toEqual({
            ...DEFAULT_LAYER_STYLE.outerGlow,
            enabled: true,
            blendMode: 'normal',
            color: '#ffffff',
            opacity: 70,
            size: 12
        });
        expect(style?.colorOverlay).toEqual({
            enabled: true,
            blendMode: 'normal',
            color: '#ff0000',
            opacity: 50
        });
        const shadow = style?.dropShadow;
        expect(shadow?.enabled).toBe(true);
        expect(shadow?.blendMode).toBe('normal');
        expect(shadow?.size).toBe(8);
        expect(shadow?.distance).toBeCloseTo(5, 10);
        const radians = ((shadow?.angle ?? 0) * Math.PI) / 180;
        expect(-Math.cos(radians) * 5).toBeCloseTo(4, 10);
        expect(Math.sin(radians) * 5).toBeCloseTo(-3, 10);
        expect(style?.innerShadow.enabled).toBe(false);
        expect(style?.fillOpacity).toBe(100);
    });

    // A million-pass stroke would stall compositing for minutes.
    it('out-of-range values are clamped back into range on open', async () => {
        const style = await reopenWithStyle({
            fillOpacity: -20,
            stroke: { ...DEFAULT_LAYER_STYLE.stroke, enabled: true, width: 1_000_000 },
            dropShadow: { ...DEFAULT_LAYER_STYLE.dropShadow, size: 'big', angle: 270 },
            gradientOverlay: { ...DEFAULT_LAYER_STYLE.gradientOverlay, stops: [] },
            patternOverlay: { ...DEFAULT_LAYER_STYLE.patternOverlay, pattern: 'paisley' },
            bevel: { ...DEFAULT_LAYER_STYLE.bevel, highlightMode: 'glow', depth: 0 },
            blendIf: {
                gray: { layer: { black: [-10, 300], white: [100, 'light'] } },
                red: { underlying: { black: [50, 20], white: [240.6, 250] } }
            }
        });

        expect(style?.fillOpacity).toBe(0);
        expect(style?.stroke.width).toBe(STYLE_LIMITS.strokeWidth.max);
        expect(style?.dropShadow.size).toBe(DEFAULT_LAYER_STYLE.dropShadow.size);
        expect(style?.dropShadow.angle).toBe(-90);
        expect(style?.gradientOverlay.stops).toEqual(DEFAULT_LAYER_STYLE.gradientOverlay.stops);
        expect(style?.patternOverlay.pattern).toBe(DEFAULT_LAYER_STYLE.patternOverlay.pattern);
        expect(style?.bevel.highlightMode).toBe(DEFAULT_LAYER_STYLE.bevel.highlightMode);
        expect(style?.bevel.depth).toBe(STYLE_LIMITS.depth.min);
        expect(style?.blendIf.gray.layer).toEqual({ black: [0, 255], white: [255, 255] });
        expect(style?.blendIf.red.underlying).toEqual({ black: [50, 50], white: [241, 250] });
        expect(style?.blendIf.gray.underlying).toEqual(DEFAULT_LAYER_STYLE.blendIf.gray.underlying);
    });

    it('a saved style opens unchanged', async () => {
        const saved = {
            ...DEFAULT_LAYER_STYLE,
            fillOpacity: 35,
            satin: { ...DEFAULT_LAYER_STYLE.satin, enabled: true, invert: false },
            blendIf: {
                ...DEFAULT_LAYER_STYLE.blendIf,
                green: {
                    layer: { black: [10, 40], white: [200, 200] },
                    underlying: { black: [0, 0], white: [128, 255] }
                }
            }
        };

        expect(await reopenWithStyle(saved)).toEqual(saved);
    });

    // No blend, contour or global-light parameters: own angle, knocked-out shadow, linear contours.
    it('a style without the new fields opens with the same appearance', async () => {
        const style = await reopenWithStyle({
            dropShadow: { enabled: true, blendMode: 'multiply', opacity: 75, angle: 30 },
            bevel: { enabled: true, kind: 'emboss', angle: 45 }
        });

        expect(style?.dropShadow).toMatchObject({
            angle: 30,
            useGlobalLight: false,
            knockout: true,
            contour: 'linear',
            antiAliased: false,
            noise: 0
        });
        expect(style?.bevel).toMatchObject({
            angle: 45,
            useGlobalLight: false,
            technique: 'smooth'
        });
        expect(style?.outerGlow.range).toBe(50);
        expect(style?.stroke.fill).toBe('color');
        expect(style?.blendInteriorAsGroup).toBe(false);
        expect(style?.channels).toEqual({ red: true, green: true, blue: true });
        expect(style?.blendIf).toEqual(DEFAULT_LAYER_STYLE.blendIf);
    });
});

describe('global light in a project', () => {
    it('is saved and opened together with the document', async () => {
        designerStore.setGlobalLight({ angle: -45, altitude: 60 });
        await saveRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue(lastRecovery());

        expect((await readRecovery()).globalLight).toEqual({ angle: -45, altitude: 60 });
    });

    it('an invalid angle becomes the default, an out-of-range altitude is clamped', async () => {
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: { ...manifest, globalLight: { angle: 'north', altitude: 500 } },
            blobs
        });

        expect((await readRecovery()).globalLight).toEqual({ angle: 120, altitude: 90 });
    });
});

describe('drawing assistants in a project', () => {
    const ruler: Assistant = {
        id: 'ruler',
        kind: 'ruler',
        points: [
            { x: 1, y: 2 },
            { x: 6, y: 2 }
        ]
    };
    const perspective: Assistant = {
        id: 'perspective',
        kind: 'perspective',
        points: [
            { x: -40, y: 3 },
            { x: 50, y: 3 }
        ]
    };

    it('are saved and opened together with the document', async () => {
        designerStore.setAssistants([ruler, perspective]);
        await saveRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue(lastRecovery());

        expect((await readRecovery()).assistants).toEqual([ruler, perspective]);
    });

    it('a project without assistants writes no field and opens without them', async () => {
        await saveRecovery();
        const { manifest } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue(lastRecovery());

        expect(manifest.assistants).toBeUndefined();
        expect((await readRecovery()).assistants).toEqual([]);
    });

    it('a single layer with an assistant cannot be flattened without loss', () => {
        designerStore.setAssistants([ruler]);

        expect(onlyProjectKeeps(designerStore.state)).toBe(true);
    });
});

describe('fill layer in a project', () => {
    it('reopens with the same fill and mask, without a pixel file', async () => {
        const fill = {
            kind: 'gradientFill',
            stops: [
                { offset: 0, color: '#102030' },
                { offset: 1, color: '#f0c080' }
            ],
            style: 'diamond',
            angle: 45,
            scale: 120,
            reverse: true
        } as const;
        designerStore.addAdjustmentLayer(
            { ...fill, stops: fill.stops.map((stop) => ({ ...stop })) },
            'Gradient'
        );
        designerStore.addLayerMask(designerStore.state.activeLayerId ?? '');
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest, blobs });

        const document = await readRecovery();

        const reopened = document.layers.find((layer) => layer.name === 'Gradient');
        expect(manifest.layers.find((layer) => layer.name === 'Gradient')?.image).toBeUndefined();
        expect(reopened?.kind).toBe('adjustment');
        expect(reopened?.canvas).toBeNull();
        expect(reopened?.mask).not.toBeNull();
        expect(reopened?.adjustment).toEqual(fill);
    });
});

describe('user patterns in a project', () => {
    /** Saves a document filled with a user pattern and returns what was written. */
    async function savedWithUserPattern(): Promise<{
        id: UserPatternId;
        manifest: ProjectManifest;
        blobs: ProjectBlob[];
    }> {
        const id = newUserPatternId();
        registerUserPattern({
            id,
            name: 'Custom',
            tile: { width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(WIDTH * HEIGHT * 4) }
        });
        designerStore.addAdjustmentLayer(
            { kind: 'patternFill', pattern: id, scale: 100 },
            'Pattern'
        );
        await saveRecovery();
        return { id, ...lastRecovery() };
    }

    /** The same project on a machine without the pattern, so the session does not know its id. */
    function elsewhere(manifest: ProjectManifest, from: string, to: string): ProjectManifest {
        return JSON.parse(JSON.stringify(manifest).replaceAll(from, to)) as ProjectManifest;
    }

    it('travels with the project and is recognized where it did not exist', async () => {
        const { id, manifest, blobs } = await savedWithUserPattern();
        const unseen = newUserPatternId();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: elsewhere(manifest, id, unseen),
            blobs
        });

        const document = await readRecovery();

        expect(manifest.patterns).toEqual([{ id, name: 'Custom', image: 'patterns/0.png' }]);
        expect(blobs.map((blob) => blob.name)).toContain('patterns/0.png');
        expect(document.layers.find((layer) => layer.name === 'Pattern')?.adjustment).toEqual({
            kind: 'patternFill',
            pattern: unseen,
            scale: 100
        });
        expect(isKnownPattern(unseen)).toBe(true);
    });

    it('a reference to a pattern that is in neither the session nor the project becomes the default pattern', async () => {
        const { id, manifest, blobs } = await savedWithUserPattern();
        const lost = { ...elsewhere(manifest, id, newUserPatternId()), patterns: undefined };
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest: lost, blobs });

        const document = await readRecovery();

        expect(document.layers.find((layer) => layer.name === 'Pattern')?.adjustment).toEqual({
            kind: 'patternFill',
            pattern: DEFAULT_PATTERN,
            scale: 100
        });
    });

    it('a project with a corrupted layer leaves the session tile under the same id', async () => {
        const { id, manifest, blobs } = await savedWithUserPattern();
        const known = userPattern(id);
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest, blobs });
        // The tile decodes first, then the background layer.
        vi.mocked(createImageBitmap)
            .mockResolvedValueOnce({ width: WIDTH, height: HEIGHT, close: () => {} } as ImageBitmap)
            .mockRejectedValueOnce(new Error('corrupted'));

        await expect(readRecovery()).rejects.toMatchObject({ reason: 'malformed' });
        expect(userPattern(id)).toBe(known);
    });
});

describe('linked layers in a project', () => {
    it('the link survives until open, and an unlinked layer stays without one', async () => {
        const background = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('First');
        const first = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('Second');
        const second = designerStore.state.activeLayerId ?? '';
        designerStore.linkLayers([first, second]);
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest, blobs });

        const document = await readRecovery();

        const linkOf = (id: string) => document.layers.find((layer) => layer.id === id)?.linkId;
        expect(linkOf(first)).toBeTruthy();
        expect(linkOf(second)).toBe(linkOf(first));
        expect(linkOf(background)).toBeNull();
        expect(manifest.layers.find((layer) => layer.id === background)?.linkId).toBeUndefined();
    });
});

describe('mask properties in a project', () => {
    it('density and feather survive until open, default values are not written', async () => {
        const background = designerStore.state.activeLayerId ?? '';
        designerStore.addLayer('Mask');
        const masked = designerStore.state.activeLayerId ?? '';
        designerStore.addLayerMask(masked);
        designerStore.setLayerMaskProperties(masked, { density: 40, feather: 12.5 });
        designerStore.addLayerMask(background);
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest, blobs });

        const document = await readRecovery();

        const reopened = (id: string) => document.layers.find((layer) => layer.id === id);
        expect(reopened(masked)).toMatchObject({ maskDensity: 40, maskFeather: 12.5 });
        expect(reopened(background)).toMatchObject({ maskDensity: 100, maskFeather: 0 });
        const plain = manifest.layers.find((layer) => layer.id === background);
        expect(plain?.maskDensity).toBeUndefined();
        expect(plain?.maskFeather).toBeUndefined();
    });

    it('out-of-range values are clamped back into range on open', async () => {
        designerStore.addLayerMask(designerStore.state.activeLayerId ?? '');
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const layers = manifest.layers.map((layer) => ({
            ...layer,
            maskDensity: -20,
            maskFeather: 1e9
        }));
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: { ...manifest, layers },
            blobs
        });

        expect((await readRecovery()).layers[0]).toMatchObject({
            maskDensity: 0,
            maskFeather: 1000
        });
    });
});

describe('saving a project', () => {
    it('a project that opening would refuse as too large is not written', async () => {
        // Half of physical memory is the budget: here one and a half layers.
        vi.mocked(physicalMemoryBytes).mockResolvedValueOnce(WIDTH * HEIGHT * 4 * 3);
        designerStore.addLayer('Layer 2');
        vi.mocked(saveDesignerProject).mockClear();

        await expect(saveProject('C:\\work\\poster.rinva', 'refuse')).rejects.toMatchObject({
            reason: 'tooLarge'
        });
        expect(saveDesignerProject).not.toHaveBeenCalled();
    });
});

describe('write path of a restored draft', () => {
    it('a draft remembers the image of its document, and it survives until read', async () => {
        designerStore.activate('', WIDTH, HEIGHT, 'D:\\a.png');
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({ manifest, blobs });

        const document = await readRecovery();

        expect(manifest.sourcePath).toBe('D:\\a.png');
        expect(document.sourcePath).toBe('D:\\a.png');
    });

    it('an oversized surface is rejected before the first decode', async () => {
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const bomb = {
            name: 'saved/0.png',
            bytes: pngHeader(30_000, 30_000) as Uint8Array<ArrayBuffer>
        };
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: { ...manifest, saved: [{ name: 'Bomb', mask: bomb.name }] },
            blobs: [...blobs, bomb]
        });
        vi.mocked(createImageBitmap).mockClear();

        await expect(readRecovery()).rejects.toMatchObject({ reason: 'tooLarge' });
        expect(createImageBitmap).not.toHaveBeenCalled();
    });

    it('a draft of image A restored over an open image B does not write to B', () => {
        const document = { sourcePath: 'D:\\a.png' } as ProjectDocument;

        expect(recoveryOrigin(document, 'D:\\b.png')).toEqual({
            imagePath: null,
            projectPath: null,
            saved: false
        });
        expect(recoveryOrigin(document, 'D:\\a.png').imagePath).toBe('D:\\a.png');
    });
});

describe('vector layers in a project', () => {
    // The manifest round-trips through JSON like the backend path.
    it('text and a shape reopen as the same vector layers', async () => {
        const options = getDefaultToolOptions();
        const text = {
            ...newText(options, '#112233', 2, 3, 40),
            text: 'Hello\nworld',
            transform: [2, 0, 0, 2, 1, 1] as Affine
        };
        const shape = newShape('star', { ...options, shapeFill: true }, '#445566', {
            x: 1,
            y: 1,
            width: 5,
            height: 4
        });
        designerStore.addVectorLayer('Hello', { kind: 'text', text });
        designerStore.addVectorLayer('Star', { kind: 'shape', shape });
        designerStore.addAdjustmentLayer({ kind: 'gaussianBlur', radius: 4 }, 'Blur');

        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: JSON.parse(JSON.stringify(manifest)),
            blobs
        });
        const document = await readRecovery();

        expect(manifest.layers.slice(1).map((layer) => layer.image)).toEqual([
            undefined,
            undefined,
            undefined
        ]);
        expect(document.layers[3]).toMatchObject({
            kind: 'adjustment',
            adjustment: { kind: 'gaussianBlur', radius: 4 },
            text: null,
            shape: null
        });
        expect(
            document.layers.slice(0, 3).map((layer) => ({
                kind: layer.kind,
                name: layer.name,
                text: layer.text,
                shape: layer.shape,
                canvas: layer.canvas
            }))
        ).toEqual([
            expect.objectContaining({ kind: 'raster', text: null, shape: null }),
            { kind: 'text', name: 'Hello', text, shape: null, canvas: null },
            { kind: 'shape', name: 'Star', text: null, shape, canvas: null }
        ]);
    });
});

describe('file layers in a project', () => {
    const FILE = 'C:\\work\\art\\logo.png';

    /** Image as the decoder returns it: a canvas with `<img>` dimensions. */
    function fileImage(width: number, height: number): HTMLImageElement {
        return Object.assign(new OffscreenCanvas(width, height), {
            naturalWidth: width,
            naturalHeight: height
        }) as unknown as HTMLImageElement;
    }

    async function savedLinkedProject(): Promise<{
        manifest: ProjectManifest;
        blobs: ProjectBlob[];
    }> {
        designerStore.addVectorLayer('Logo', {
            kind: 'smart',
            smart: {
                ...newSmartObject(new OffscreenCanvas(WIDTH, HEIGHT), [1, 0, 0, 1, 0, 0]),
                link: { path: FILE }
            }
        });
        await saveProject('C:\\work\\poster.rinva', 'refuse');
        const [, , manifest, blobs] = vi.mocked(saveDesignerProject).mock.lastCall!;
        return { manifest: JSON.parse(JSON.stringify(manifest)), blobs };
    }

    it('opens by the path relative to the project, and the absolute one stays as a fallback', async () => {
        const saved = await savedLinkedProject();
        expect(saved.manifest.layers[1].smart?.link).toEqual({
            path: FILE,
            relativePath: 'art\\logo.png'
        });
        vi.mocked(loadDesignerProject).mockResolvedValue(saved);
        vi.mocked(decodeFileImage).mockImplementation(async (path) => {
            if (path === 'D:\\moved\\art\\logo.png') return fileImage(4, 2);
            throw new Error('missing');
        });

        const document = await readProject('D:\\moved\\poster.rinva');

        expect(document.layers[1].smart?.link).toEqual({ path: 'D:\\moved\\art\\logo.png' });
        expect(document.layers[1].smart?.source.canvas).toMatchObject({ width: 4, height: 2 });
    });

    it('an unavailable file opens with the last content stored in the project', async () => {
        const saved = await savedLinkedProject();
        vi.mocked(loadDesignerProject).mockResolvedValue(saved);
        vi.mocked(decodeFileImage).mockRejectedValue(new Error('missing'));

        const document = await readProject('D:\\moved\\poster.rinva');

        expect(document.layers[1].smart?.link).toEqual({
            path: FILE,
            candidates: ['D:\\moved\\art\\logo.png', FILE]
        });
        expect(linkedPaths(document.layers)).toEqual(['D:\\moved\\art\\logo.png', FILE]);
        expect(document.layers[1].smart?.source.canvas).toMatchObject({
            width: WIDTH,
            height: HEIGHT
        });
    });

    // Saving while the file is missing everywhere must keep the relative path as is.
    it('a file that appears at the relative path after opening is picked up', async () => {
        const saved = await savedLinkedProject();
        vi.mocked(loadDesignerProject).mockResolvedValue(saved);
        vi.mocked(decodeFileImage).mockRejectedValue(new Error('missing'));
        const document = await readProject('D:\\moved\\poster.rinva');
        designerStore.activate('D:\\moved\\poster.rinva', WIDTH, HEIGHT);
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
        designerStore.insertLayer(document.layers[1]);

        await saveProject('D:\\moved\\poster.rinva', 'refuse');
        const [, , resaved] = vi.mocked(saveDesignerProject).mock.lastCall!;
        expect((resaved as ProjectManifest).layers[1].smart?.link?.relativePath).toBe(
            'art\\logo.png'
        );

        vi.mocked(decodeFileImage).mockImplementation(async (path) => {
            if (path === 'D:\\moved\\art\\logo.png') return fileImage(4, 2);
            throw new Error('missing');
        });
        expect(await updateLinkedLayers(['d:/moved/art/logo.png'], vi.fn())).toBe(true);

        const smart = designerStore.state.layers[1].smart;
        expect(smart?.link).toEqual({ path: 'D:\\moved\\art\\logo.png' });
        expect(smart?.source.canvas).toMatchObject({ width: 4, height: 2 });
    });

    it('a file over the rest of the memory budget opens with the content stored in the project', async () => {
        const saved = await savedLinkedProject();
        vi.mocked(loadDesignerProject).mockResolvedValue(saved);
        vi.mocked(decodeFileImage).mockImplementation(async (_path, admit) => {
            if (admit && !admit(64, 64)) throw new Error('too large');
            return fileImage(64, 64);
        });
        // Half of physical memory is the budget: the two stored surfaces and a little more.
        vi.mocked(physicalMemoryBytes).mockResolvedValueOnce((2 * WIDTH * HEIGHT * 4 + 100) * 2);

        const document = await readProject('C:\\work\\poster.rinva');

        expect(document.layers[1].smart?.source.canvas).toMatchObject({
            width: WIDTH,
            height: HEIGHT
        });
    });

    it('layers linked to one file store its content once', async () => {
        for (const name of ['Logo', 'Logo again']) {
            designerStore.addVectorLayer(name, {
                kind: 'smart',
                smart: {
                    ...newSmartObject(new OffscreenCanvas(WIDTH, HEIGHT), [1, 0, 0, 1, 0, 0]),
                    link: { path: FILE }
                }
            });
        }
        vi.mocked(decodeFileImage).mockResolvedValue(fileImage(4, 2));
        await updateLinkedLayers([FILE], vi.fn());

        await saveProject('C:\\work\\poster.rinva', 'refuse');

        const [, , manifest, blobs] = vi.mocked(saveDesignerProject).mock.lastCall!;
        const sources = (manifest as ProjectManifest).layers.flatMap((layer) =>
            layer.smart ? [layer.smart.source] : []
        );
        expect(sources).toEqual(['smart/0.png', 'smart/0.png']);
        expect(blobs.filter((blob) => blob.name.startsWith('smart/'))).toHaveLength(1);
    });
});

describe('clone layers in a project', () => {
    // A clone is stored as a source reference plus a matrix, without PNG pixels of its own.
    it('a clone reopens as a clone of the same source', async () => {
        const source = designerStore.getActiveLayer()!;
        const clone = newCloneLayer(source, 'Clone')!;
        const data = { sourceId: source.id, transform: [1, 0, 0, 1, 3, 2] as Affine };
        designerStore.insertLayer({ ...clone, clone: data });

        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: JSON.parse(JSON.stringify(manifest)),
            blobs
        });
        const document = await readRecovery();

        expect(manifest.layers[1].image).toBeUndefined();
        expect(document.layers[1]).toMatchObject({
            kind: 'clone',
            name: 'Clone',
            canvas: null,
            clone: data
        });
        expect(document.layers[0].clone).toBeNull();
    });
});

describe('smart objects in a project', () => {
    // A duplicate shares its source and filter mask with the original.
    it('reopen with the source, filters and the filter mask', async () => {
        const source = new OffscreenCanvas(WIDTH, HEIGHT);
        const transform: Affine = [0.5, 0, 0, 0.5, 2, 1];
        const filter = {
            ...newSmartFilter({ kind: 'gaussianBlur', radius: 3 }),
            opacity: 40,
            blendMode: 'screen' as const
        };
        designerStore.addVectorLayer('Object', {
            kind: 'smart',
            smart: {
                ...newSmartObject(source, transform),
                filters: [filter],
                filtersVisible: false,
                filterMask: sharedSurface(new OffscreenCanvas(WIDTH, HEIGHT)),
                filterMaskEnabled: false
            }
        });
        designerStore.duplicateLayer(designerStore.state.activeLayerId!, 'copy');

        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: JSON.parse(JSON.stringify(manifest)),
            blobs
        });
        const document = await readRecovery();

        expect(blobs.filter((blob) => blob.name.startsWith('smart/'))).toHaveLength(1);
        expect(blobs.filter((blob) => blob.name.startsWith('smart-masks/'))).toHaveLength(1);
        const [original, copy] = document.layers.slice(1);
        expect(original).toMatchObject({
            kind: 'smart',
            canvas: null,
            text: null,
            shape: null,
            smart: {
                transform,
                filters: [filter],
                filtersVisible: false,
                filterMaskEnabled: false
            }
        });
        expect(original.smart?.filterMask?.canvas.width).toBe(WIDTH);
        expect(copy.smart?.source).toBe(original.smart?.source);
        expect(copy.smart?.filterMask).toBe(original.smart?.filterMask);
    });

    it('filter masks stored under a name per layer reopen as separate masks', async () => {
        designerStore.addVectorLayer('Object', {
            kind: 'smart',
            smart: {
                ...newSmartObject(new OffscreenCanvas(WIDTH, HEIGHT), [1, 0, 0, 1, 0, 0]),
                filterMask: sharedSurface(new OffscreenCanvas(WIDTH, HEIGHT))
            }
        });
        designerStore.duplicateLayer(designerStore.state.activeLayerId!, 'copy');
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const [, original, copy] = manifest.layers;
        const mask = blobs.find((blob) => blob.name === original.smart?.filterMask)!;
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: {
                ...manifest,
                layers: [
                    manifest.layers[0],
                    original,
                    { ...copy, smart: { ...copy.smart!, filterMask: 'smart-masks/2.png' } }
                ]
            },
            blobs: [...blobs, { ...mask, name: 'smart-masks/2.png' }]
        });

        const document = await readRecovery();

        const [reopened, reopenedCopy] = document.layers.slice(1);
        expect(reopened.smart?.filterMask).not.toBeNull();
        expect(reopenedCopy.smart?.filterMask).not.toBeNull();
        expect(reopenedCopy.smart?.filterMask).not.toBe(reopened.smart?.filterMask);
    });

    it('a smart object with vector parameters is rejected as corrupted', async () => {
        designerStore.addVectorLayer('Object', {
            kind: 'smart',
            smart: newSmartObject(new OffscreenCanvas(WIDTH, HEIGHT), [1, 0, 0, 1, 0, 0])
        });
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const [, smart] = manifest.layers;
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: { ...manifest, layers: [manifest.layers[0], { ...smart, text: {} }] },
            blobs
        });

        await expect(readRecovery()).rejects.toMatchObject({ reason: 'malformed' });
    });
});

describe('colorize mask in a project', () => {
    function addColorized(): string {
        designerStore.addLayer('Colorize');
        const layerId = designerStore.state.activeLayerId!;
        designerStore.setLayerColorize(layerId, {
            ...newColorizeMask(),
            result: sharedSurface(new OffscreenCanvas(WIDTH, HEIGHT)),
            showHints: false,
            gap: 7,
            transparent: '#00ff00',
            colors: ['#ff0000', '#00ff00']
        });
        return layerId;
    }

    async function reopen(edit?: (manifest: ProjectManifest) => ProjectManifest) {
        await saveRecovery();
        const { manifest, blobs } = lastRecovery();
        const stored = JSON.parse(JSON.stringify(manifest)) as ProjectManifest;
        vi.mocked(loadDesignerRecovery).mockResolvedValue({
            manifest: edit ? edit(stored) : stored,
            blobs
        });
        return { blobs, document: await readRecovery() };
    }

    // Hints are the layer's own pixels; the colorized result is a separate file.
    it('opens with hints, the colorized result and parameters', async () => {
        addColorized();

        const { blobs, document } = await reopen();

        expect(blobs.map((blob) => blob.name)).toContain('colorize/1.png');
        const colorized = document.layers[1];
        expect(colorized.canvas?.width).toBe(WIDTH);
        expect(colorized.colorize).toMatchObject({
            showHints: false,
            gap: 7,
            transparent: '#00ff00',
            colors: ['#ff0000', '#00ff00']
        });
        expect(colorized.colorize?.result?.canvas.width).toBe(WIDTH);
        expect(document.layers[0].colorize).toBeNull();
    });

    it('an out-of-range gap and a transparent color not from the hints are clamped into range', async () => {
        addColorized();

        const { document } = await reopen((manifest) => ({
            ...manifest,
            layers: manifest.layers.map((layer) =>
                layer.colorize
                    ? {
                          ...layer,
                          colorize: { ...layer.colorize, gap: 900, transparent: '#123456' }
                      }
                    : layer
            )
        }));

        expect(document.layers[1].colorize).toMatchObject({ gap: 32, transparent: null });
    });

    it('a colorize mask on a non-raster layer is rejected as corrupted', async () => {
        addColorized();

        const reading = reopen((manifest) => ({
            ...manifest,
            layers: manifest.layers.map((layer) =>
                layer.colorize ? { ...layer, kind: 'adjustment' as const } : layer
            )
        }));

        await expect(reading).rejects.toMatchObject({ reason: 'malformed' });
    });

    it('a single layer with a colorize mask would lose its hints', () => {
        designerStore.setLayerColorize(designerStore.state.activeLayerId!, newColorizeMask());

        expect(
            onlyProjectKeeps({ ...designerStore.state, layers: [designerStore.getActiveLayer()!] })
        ).toBe(true);
    });
});

describe('what only a project preserves', () => {
    function documentWith(layers = designerStore.state.layers) {
        return { ...designerStore.state, layers };
    }

    it('a single raster layer without a mask or style flattens without loss', () => {
        expect(onlyProjectKeeps(documentWith())).toBe(false);
    });

    it('a single smart object would lose its filters and source', () => {
        designerStore.addVectorLayer('Object', {
            kind: 'smart',
            smart: newSmartObject(new OffscreenCanvas(WIDTH, HEIGHT), [1, 0, 0, 1, 0, 0])
        });

        expect(onlyProjectKeeps(documentWith([designerStore.getActiveLayer()!]))).toBe(true);
    });

    it('a hidden or translucent single layer would be flattened with its look', () => {
        const [layer] = designerStore.state.layers;

        for (const change of [{ visible: false }, { opacity: 60 }] as const) {
            expect(onlyProjectKeeps(documentWith([{ ...layer, ...change }]))).toBe(true);
        }
    });

    it('a selection and a sampling area have no place in an image', () => {
        const selection = {
            type: 'rectangle' as const,
            bounds: { x: 1, y: 1, width: 4, height: 4 },
            feather: 0,
            antiAlias: true
        };
        const samplingArea = new OffscreenCanvas(WIDTH, HEIGHT);

        expect(onlyProjectKeeps({ ...documentWith(), selection })).toBe(true);
        expect(onlyProjectKeeps({ ...documentWith(), samplingArea })).toBe(true);
    });

    it('the style of a single layer would be baked into pixels', () => {
        designerStore.setLayerStyle(designerStore.state.activeLayerId!, DEFAULT_LAYER_STYLE);

        expect(onlyProjectKeeps(documentWith())).toBe(true);
    });
});
