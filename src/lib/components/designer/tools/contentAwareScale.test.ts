import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getDefaultToolOptions, type CanvasApi, type ToolOptions } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { ContentAwareScalePayload } from '#lib/services/tauri/index.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import type { ToolContext } from './BaseTool';
import { TransformTool } from './TransformTool';
import { previewSizes } from './contentAwareScale';

// The backend computes seams; these tests cover what the frame mode requests, when, and what it
// does with the reply.

const requests: {
    source: { width: number; height: number };
    options: ContentAwareScalePayload;
}[] = [];
let answer: (options: ContentAwareScalePayload) => Promise<Uint8ClampedArray<ArrayBuffer>>;

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    contentAwareScale: async (source: ImageData, options: ContentAwareScalePayload) => {
        requests.push({ source: { width: source.width, height: source.height }, options });
        return answer(options);
    }
}));

vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('#lib/services/diagnostics.js', () => ({ logError: () => {}, logWarning: () => {} }));
vi.mock('#lib/services/batch-cancel.js', async (original) => ({
    ...(await original<typeof import('#lib/services/batch-cancel.js')>()),
    cancelBatch: () => {}
}));

installFakeCanvas();

const WIDTH = 64;
const HEIGHT = 32;
const GREEN = [0, 255, 0, 255];

type Surface = OffscreenCanvasRenderingContext2D;

interface Scene {
    ctx: ToolContext;
    layer: Surface;
    log: string[];
}

function scene(): Scene {
    const canvas = designerStore.getActiveLayer()?.canvas;
    const layer = canvas?.getContext('2d');
    if (!layer) throw new Error('fake canvas');
    layer.fillStyle = '#ff0000';
    layer.fillRect(0, 0, WIDTH, HEIGHT);

    const log: string[] = [];
    const surface = () => {
        const target = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
        if (!target) throw new Error('fake canvas');
        return target as unknown as CanvasRenderingContext2D;
    };
    const ctx: ToolContext = {
        mainCtx: surface(),
        overlayCtx: surface(),
        chromeCtx: surface(),
        repaintChrome: () => {},
        refreshCursor: () => {},
        selectionCtx: surface(),
        samplingCtx: surface(),
        screenCtx: null,
        canvasWidth: WIDTH,
        canvasHeight: HEIGHT,
        canvasApi: {
            saveHistoryState: (action: string) => log.push(`step ${action}`),
            discardStep: () => {}
        } as unknown as CanvasApi,
        activeLayerCtx: layer,
        sampleCtx: () => layer,
        compositeToMain: () => {},
        clipToSelection: () => false,
        docToScreen: (x, y) => ({ sx: x, sy: y }),
        screenToDoc: (x, y) => ({ x, y }),
        markDirty: () => {},
        setLiveStroke: () => {},
        quickMaskCtx: null,
        commitQuickMask: () => {}
    };
    return { ctx, layer, log };
}

function options(overrides: Partial<ToolOptions>): void {
    designerStore.setToolOptions({
        ...getDefaultToolOptions(),
        transformMode: 'contentAware',
        ...overrides
    });
}

function green(options: ContentAwareScalePayload): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const pixels = new Uint8ClampedArray(options.width * options.height * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set(GREEN, i);
    return Promise.resolve(pixels);
}

function pixel(target: Surface, x: number, y: number): number[] {
    return Array.from(target.getImageData(x, y, 1, 1).data);
}

/** Moves the right handle of a full-canvas frame 16 pixels left. */
function narrow(tool: TransformTool, target: Scene): void {
    const event = {} as MouseEvent;
    tool.onMouseDown({ x: WIDTH, y: HEIGHT / 2, pressure: 1 }, target.ctx, event);
    tool.onMouseMove({ x: WIDTH - 16, y: HEIGHT / 2, pressure: 1 }, target.ctx, event);
    tool.onMouseUp({ x: WIDTH - 16, y: HEIGHT / 2, pressure: 1 }, target.ctx);
}

function press(tool: TransformTool, target: Scene, key: string): void {
    tool.onKeyDown({ key, preventDefault: () => {} } as KeyboardEvent, target.ctx);
}

beforeEach(() => {
    requests.length = 0;
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    answer = green;
});

describe('content-aware scale', () => {
    it('requests a preview when the handle is released and applies the result in one step', async () => {
        options({ contentAwareAmount: 80 });
        const target = scene();
        const tool = new TransformTool();
        tool.onActivate(target.ctx);

        narrow(tool, target);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        expect(requests[0].source).toEqual({ width: WIDTH, height: HEIGHT });
        expect(requests[0].options).toMatchObject({
            width: WIDTH - 16,
            height: HEIGHT,
            amount: 80,
            protect: undefined,
            protectSkin: false
        });

        press(tool, target, 'Enter');
        await vi.waitFor(() => expect(target.log).toEqual(['step contentAwareScale']));

        expect(requests).toHaveLength(2);
        expect(requests[1].options).toMatchObject({ width: WIDTH - 16, height: HEIGHT });
        expect(pixel(target.layer, 0, 0)).toEqual(GREEN);
        expect(pixel(target.layer, WIDTH - 17, HEIGHT - 1)).toEqual(GREEN);
        expect(pixel(target.layer, WIDTH - 16, 0)).toEqual([0, 0, 0, 0]);
        expect(tool.measure()).toBeNull();
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('a cancelled result records no step and keeps the frame for editing', async () => {
        options({});
        const target = scene();
        const tool = new TransformTool();
        tool.onActivate(target.ctx);
        narrow(tool, target);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        answer = async () => {
            throw { code: 'cancelled', params: {}, detail: 'Content-aware scale was cancelled' };
        };

        press(tool, target, 'Enter');
        await vi.waitFor(() => expect(requests).toHaveLength(2));
        await vi.waitFor(() => expect(designerStore.state.isProcessing).toBe(false));

        expect(target.log).toEqual([]);
        expect(tool.measure()).toMatchObject({ width: WIDTH - 16, height: HEIGHT });

        press(tool, target, 'Escape');
        expect(pixel(target.layer, WIDTH - 1, 0)).toEqual([255, 0, 0, 255]);
        expect(tool.measure()).toBeNull();
    });

    it('sends protection: the saved selection under the frame', async () => {
        const mask = new Uint8Array(WIDTH * HEIGHT);
        for (let y = 0; y < HEIGHT; y++) mask.fill(255, y * WIDTH, y * WIDTH + 8);
        designerStore.saveSelection('People', { width: WIDTH, height: HEIGHT, data: mask });
        const saved = designerStore.state.savedSelections[0];
        options({ contentAwareProtect: saved.id, contentAwareSkin: true });
        const target = scene();
        const tool = new TransformTool();
        tool.onActivate(target.ctx);

        narrow(tool, target);
        await vi.waitFor(() => expect(requests).toHaveLength(1));

        const protect = Array.from(requests[0].options.protect ?? []);
        expect(protect).toHaveLength(WIDTH * HEIGHT);
        expect(protect.slice(0, 10)).toEqual([255, 255, 255, 255, 255, 255, 255, 255, 0, 0]);
        expect(requests[0].options.protectSkin).toBe(true);
    });

    it('a new setting on the options bar recomputes the preview', async () => {
        options({});
        const target = scene();
        const tool = new TransformTool();
        tool.onActivate(target.ctx);
        narrow(tool, target);
        await vi.waitFor(() => expect(requests).toHaveLength(1));

        designerStore.setToolOption('contentAwareAmount', 50);
        tool.onOptionsChange(target.ctx);

        await vi.waitFor(() => expect(requests).toHaveLength(2));
        expect(requests[1].options.amount).toBe(50);
    });

    it('the preview shrinks the source and the frame by the same factor', () => {
        expect(previewSizes({ width: 4000, height: 3000 }, { width: 3200, height: 3000 })).toEqual({
            source: { width: 800, height: 600 },
            target: { width: 640, height: 600 }
        });
        expect(previewSizes({ width: 300, height: 200 }, { width: 400, height: 200 })).toEqual({
            source: { width: 300, height: 200 },
            target: { width: 400, height: 200 }
        });
    });
});
