import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    getDefaultToolOptions,
    type CanvasApi,
    type PixelRect,
    type PngBytes,
    type ToolOptions
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { cancelBatch } from '#lib/services/batch-cancel.js';
import type { RemoveObjectPayload } from '#lib/services/tauri/index.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import type { ToolContext } from './BaseTool';
import { RemoveTool } from './RemoveTool';

// The backend fills the hole; these tests cover what the tool sends and does with the reply.

const requests: { stroke: number[]; options: RemoveObjectPayload }[] = [];
let answer: () => Promise<PngBytes>;
let progress: ((event: { payload: { requestId: number; percent: number } }) => void) | null;

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    cancelBatches: async () => {},
    removeObject: async (_png: PngBytes, stroke: PngBytes, options: RemoveObjectPayload) => {
        requests.push({ stroke: Array.from(stroke), options });
        return answer();
    }
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async (_name: string, handler: typeof progress) => {
        progress = handler;
        return () => {
            progress = null;
        };
    }
}));

vi.mock('#lib/services/diagnostics.js', () => ({ logError: () => {} }));

// The test canvas is fake and does not encode PNG: the "PNG" here is the red channel per pixel,
// enough to read the stroke mask, and the backend reply is a green canvas.
vi.mock('../png', () => ({
    encodePng: async (canvas: OffscreenCanvas) => {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('fake canvas');
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
        return Uint8Array.from({ length: data.length / 4 }, (_, i) => data[i * 4]);
    },
    withPngBitmap: async (_bytes: PngBytes, use: (bitmap: OffscreenCanvas) => unknown) =>
        use(surface('#00ff00').canvas)
}));

installFakeCanvas();

const WIDTH = 8;
const HEIGHT = 4;

type Surface = OffscreenCanvasRenderingContext2D;

interface Scene {
    ctx: ToolContext;
    layer: Surface;
    overlay: Surface;
    log: string[];
}

function surface(fill: string): Surface {
    const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    return ctx;
}

function scene(layer: Surface, composite: Surface): Scene {
    const log: string[] = [];
    const view = (target: Surface) => target as unknown as CanvasRenderingContext2D;
    const overlay = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!overlay) throw new Error('fake canvas');
    const other = view(surface('#000000'));
    return {
        layer,
        overlay,
        log,
        ctx: {
            mainCtx: view(composite),
            overlayCtx: view(overlay),
            chromeCtx: other,
            repaintChrome: () => {},
            refreshCursor: () => {},
            selectionCtx: other,
            samplingCtx: other,
            screenCtx: null,
            canvasWidth: WIDTH,
            canvasHeight: HEIGHT,
            canvasApi: {
                saveHistoryState: (action: string) => log.push(`step ${action}`)
            } as unknown as CanvasApi,
            activeLayerCtx: layer,
            sampleCtx: () => (designerStore.state.toolOptions.sampleAllLayers ? composite : layer),
            compositeToMain: () => {},
            clipToSelection: () => false,
            docToScreen: (x, y) => ({ sx: x, sy: y }),
            screenToDoc: (x, y) => ({ x, y }),
            markDirty: (rect: PixelRect) =>
                log.push(`mark ${rect.x},${rect.y} ${rect.width}×${rect.height}`),
            setLiveStroke: () => {},
            quickMaskCtx: null,
            commitQuickMask: () => {}
        }
    };
}

function options(overrides: Partial<ToolOptions>): void {
    designerStore.setToolOptions({ ...getDefaultToolOptions(), ...overrides });
}

/** One-pixel brush stroke along the second row, from the second to the sixth column. */
function drag(tool: RemoveTool, target: Scene): void {
    tool.onMouseDown({ x: 1.5, y: 1.5, pressure: 1 }, target.ctx);
    tool.onMouseMove({ x: 5.5, y: 1.5, pressure: 1 }, target.ctx);
    tool.onMouseUp({ x: 5.5, y: 1.5, pressure: 1 }, target.ctx);
}

function row(target: Surface, y: number): number[][] {
    const data = target.getImageData(0, y, WIDTH, 1).data;
    return Array.from({ length: WIDTH }, (_, x) => Array.from(data.subarray(x * 4, x * 4 + 4)));
}

beforeEach(() => {
    requests.length = 0;
    progress = null;
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    answer = async () => new Uint8Array([1]);
});

describe('remove', () => {
    it('sends the stroke as a hard mask and replaces the layer with the response in one step', async () => {
        options({ size: 1 });
        const target = scene(surface('#ff0000'), surface('#0000ff'));

        drag(new RemoveTool(), target);
        await vi.waitFor(() => expect(target.log).toContain('step remove'));

        expect(requests).toHaveLength(1);
        const stroke = requests[0].stroke;
        expect(stroke.slice(WIDTH, WIDTH * 2)).toEqual([0, 255, 255, 255, 255, 255, 0, 0]);
        expect(stroke.filter((value) => value > 0)).toHaveLength(5);
        expect(requests[0].options.selection).toBeUndefined();
        expect(requests[0].options.composite).toBeUndefined();

        expect(target.log).toEqual(['mark 0,0 8×4', 'step remove']);
        expect(row(target.layer, 1)[3]).toEqual([0, 255, 0, 255]);
        expect(row(target.overlay, 1)[3][3]).toBe(0);
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('with samples from all layers it also sends the flattened document', async () => {
        options({ size: 1, sampleAllLayers: true });
        const target = scene(surface('#ff0000'), surface('#0000ff'));

        drag(new RemoveTool(), target);
        await vi.waitFor(() => expect(target.log).toContain('step remove'));

        expect(requests[0].options.composite).toBeDefined();
    });

    it('shows progress on the overlay while the backend is computing', async () => {
        options({ size: 1 });
        const target = scene(surface('#ff0000'), surface('#0000ff'));
        let finish: (bytes: PngBytes) => void = () => {};
        answer = () => new Promise((resolve) => (finish = resolve));

        drag(new RemoveTool(), target);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        const requestId = requests[0].options.requestId;
        progress?.({ payload: { requestId, percent: 40 } });
        progress?.({ payload: { requestId: requestId + 1, percent: 90 } });

        expect(designerStore.state.processingJob).toEqual({ requestId, progress: 0.4 });

        finish(new Uint8Array([1]));
        await vi.waitFor(() => expect(target.log).toContain('step remove'));
        expect(designerStore.state.processingJob).toBeNull();
    });

    it('a cancelled removal leaves the layer alone and records no step', async () => {
        options({ size: 1 });
        const target = scene(surface('#ff0000'), surface('#0000ff'));
        answer = async () => {
            throw { code: 'cancelled', params: {}, detail: 'Removal was cancelled' };
        };

        drag(new RemoveTool(), target);
        await vi.waitFor(() => expect(designerStore.state.isProcessing).toBe(false));

        expect(target.log).toEqual([]);
        expect(row(target.layer, 1)[3]).toEqual([255, 0, 0, 255]);
        expect(row(target.overlay, 1)[3][3]).toBe(0);
    });

    it('a removal cancelled after the reply was sent leaves the layer alone', async () => {
        options({ size: 1 });
        const target = scene(surface('#ff0000'), surface('#0000ff'));
        answer = async () => {
            cancelBatch(requests[0].options.requestId);
            return new Uint8Array([1]);
        };

        drag(new RemoveTool(), target);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        await vi.waitFor(() => expect(designerStore.state.isProcessing).toBe(false));

        expect(target.log).toEqual([]);
        expect(row(target.layer, 1)[3]).toEqual([255, 0, 0, 255]);
    });

    it('does not paint on a locked layer and sends nothing', async () => {
        options({ size: 1 });
        const layer = designerStore.getActiveLayer();
        if (layer) designerStore.setLayerLocked(layer.id, true);
        const target = scene(surface('#ff0000'), surface('#0000ff'));

        drag(new RemoveTool(), target);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(requests).toEqual([]);
        expect(target.log).toEqual([]);
    });
});
