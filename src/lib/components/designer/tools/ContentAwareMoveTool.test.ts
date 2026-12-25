import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import {
    getDefaultToolOptions,
    type BrushPoint,
    type CanvasApi,
    type PixelRect,
    type SelectionData,
    type ToolOptions
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { ContentAwareMovePayload } from '#lib/services/tauri/index.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import type { ToolContext } from './BaseTool';
import { ContentAwareMoveTool } from './ContentAwareMoveTool';

// The backend computes pixels; these tests cover what the tool sends and where it puts the reply.

const requests: ContentAwareMovePayload[] = [];
let reply: (bytes: Uint8Array) => void;
let fail: (error: unknown) => void;
let progress: ((share: number) => void) | null = null;
let answer: OffscreenCanvas;
let refuseListener = false;

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    contentAwareMove: (_png: Uint8Array, _mask: Uint8Array, args: ContentAwareMovePayload) => {
        requests.push(args);
        return new Promise((resolve, reject) => {
            reply = resolve;
            fail = reject;
        });
    },
    watchContentFillProgress: async (_requestId: number, onProgress: (share: number) => void) => {
        if (refuseListener) throw new Error('no event channel');
        progress = onProgress;
        return () => {
            progress = null;
        };
    }
}));

vi.mock('../png', async (original) => ({
    ...(await original<typeof import('../png')>()),
    encodePng: async () => new Uint8Array([1]),
    withPngBitmap: async <T>(_bytes: Uint8Array, use: (bitmap: ImageBitmap) => T) =>
        use(answer as unknown as ImageBitmap)
}));

installFakeCanvas();

const WIDTH = 8;
const HEIGHT = 4;

type Surface = OffscreenCanvasRenderingContext2D;

interface Scene {
    ctx: ToolContext;
    layer: Surface;
    log: string[];
}

function surface(fill: string): Surface {
    const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    return ctx;
}

/** Active layer filled red; the backend reply is a blue layer. */
function scene(): Scene {
    const log: string[] = [];
    const layer = designerStore.getActiveLayer()?.canvas?.getContext('2d');
    if (!layer) throw new Error('fake canvas');
    layer.fillStyle = '#ff0000';
    layer.fillRect(0, 0, WIDTH, HEIGHT);
    const view = (target: Surface) => target as unknown as CanvasRenderingContext2D;
    const other = () => view(surface('#000000'));
    return {
        layer,
        log,
        ctx: {
            mainCtx: other(),
            overlayCtx: other(),
            chromeCtx: other(),
            repaintChrome: () => {},
            refreshCursor: () => {},
            selectionCtx: other(),
            samplingCtx: other(),
            screenCtx: null,
            canvasWidth: WIDTH,
            canvasHeight: HEIGHT,
            canvasApi: {
                saveHistoryState: (action: string) => log.push(`step ${action}`),
                commitSelection: (next: SelectionData | null, action: string) => {
                    designerStore.setSelection(next);
                    log.push(`select ${action}`);
                }
            } as unknown as CanvasApi,
            activeLayerCtx: layer,
            sampleCtx: () => layer,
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

function rectangle(x: number, y: number, width: number, height: number): SelectionData {
    return { type: 'rectangle', bounds: { x, y, width, height }, feather: 0, antiAlias: false };
}

function point(x: number, y: number): BrushPoint {
    return { x, y, pressure: 1 };
}

function mouse(): MouseEvent {
    return { shiftKey: false, altKey: false, ctrlKey: false, button: 0 } as MouseEvent;
}

function key(name: string): KeyboardEvent {
    return { key: name, preventDefault: () => {} } as KeyboardEvent;
}

function drag(tool: ContentAwareMoveTool, target: Scene, from: BrushPoint, ...via: BrushPoint[]) {
    tool.onMouseDown(from, target.ctx, mouse());
    for (const at of via) tool.onMouseMove(at, target.ctx, mouse());
    tool.onMouseUp(via.at(-1) ?? from, target.ctx);
}

function pixel(target: Surface, x: number, y: number): number[] {
    return Array.from(target.getImageData(x, y, 1, 1).data);
}

beforeAll(() => {
    addMessages('en', en);
    init({ fallbackLocale: 'en', initialLocale: 'en' });
});

beforeEach(() => {
    requests.length = 0;
    progress = null;
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setZoom(1);
    answer = surface('#0000ff').canvas;
});

describe('content-aware move', () => {
    it('sends the offset and settings, puts the response into the touched area and records one step', async () => {
        options({ contentMoveMode: 'extend', contentMoveStructure: 5, contentMoveColor: 7 });
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();

        drag(new ContentAwareMoveTool(), target, point(1.5, 1.5), point(4.5, 1.5));
        await vi.waitFor(() => expect(requests).toHaveLength(1));

        expect(requests[0]).toMatchObject({
            matrix: [1, 0, 0, 1, 3, 0],
            mode: 'extend',
            structure: 5,
            color: 7
        });
        expect(designerStore.state.processingJob?.requestId).toBe(requests[0].requestId);
        progress?.(0.4);
        expect(designerStore.state.processingJob?.progress).toBe(0.4);

        reply(new Uint8Array([2]));
        await vi.waitFor(() => expect(target.log).toContain('step contentAwareMove'));

        expect(target.log).toEqual(['mark 1,1 5×2', 'step contentAwareMove']);
        expect(pixel(target.layer, 1, 1)).toEqual([0, 0, 255, 255]);
        expect(pixel(target.layer, 5, 2)).toEqual([0, 0, 255, 255]);
        expect(pixel(target.layer, 6, 1)).toEqual([255, 0, 0, 255]);
        expect(pixel(target.layer, 1, 0)).toEqual([255, 0, 0, 255]);
        expect(designerStore.state.selection?.bounds).toEqual({ x: 4, y: 1, width: 2, height: 2 });
        expect(designerStore.state.isProcessing).toBe(false);
        expect(designerStore.state.processingJob).toBeNull();
        expect(progress).toBeNull();
    });

    it('a cancelled move leaves the layer alone and records no step', async () => {
        options({});
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();

        drag(new ContentAwareMoveTool(), target, point(1.5, 1.5), point(4.5, 2.5));
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        fail({ code: 'cancelled', params: {}, detail: 'Content-aware move was cancelled' });
        await vi.waitFor(() => expect(designerStore.state.isProcessing).toBe(false));

        expect(target.log).toEqual([]);
        expect(pixel(target.layer, 1, 1)).toEqual([255, 0, 0, 255]);
        expect(designerStore.state.selection?.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    });

    it('a refused progress listener frees the document', async () => {
        options({});
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();
        refuseListener = true;

        drag(new ContentAwareMoveTool(), target, point(1.5, 1.5), point(4.5, 2.5));
        await vi.waitFor(() => expect(designerStore.state.isProcessing).toBe(false));
        refuseListener = false;

        expect(requests).toEqual([]);
        expect(target.log).toEqual([]);
    });

    it('a click in place sends nothing', () => {
        options({});
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();

        drag(new ContentAwareMoveTool(), target, point(1.5, 1.5), point(1.6, 1.4));

        expect(requests).toEqual([]);
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('with a frame, the stretched content is sent as a matrix on Enter after release', async () => {
        options({ contentMoveTransform: true });
        designerStore.setZoom(40);
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();
        const tool = new ContentAwareMoveTool();

        drag(tool, target, point(1.5, 1.5), point(3.5, 1.5));
        expect(requests).toEqual([]);

        drag(tool, target, point(5, 2), point(7, 2));
        expect(requests).toEqual([]);
        tool.onKeyDown(key('Enter'), target.ctx);
        await vi.waitFor(() => expect(requests).toHaveLength(1));

        expect(requests[0].matrix.map((value) => Math.round(value * 1e6) / 1e6 + 0)).toEqual([
            2, 0, 0, 1, 1, 0
        ]);
        reply(new Uint8Array([2]));
        await vi.waitFor(() => expect(target.log).toContain('step contentAwareMove'));
        expect(target.log).toEqual(['mark 1,1 6×2', 'step contentAwareMove']);
    });

    it('Escape clears the frame without a request, and Enter without edits sends the whole offset', async () => {
        options({ contentMoveTransform: true });
        designerStore.setZoom(40);
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();
        const tool = new ContentAwareMoveTool();

        drag(tool, target, point(1.5, 1.5), point(3.5, 2.5));
        tool.onKeyDown(key('Escape'), target.ctx);
        expect(requests).toEqual([]);
        expect(target.log).toEqual([]);

        drag(tool, target, point(1.5, 1.5), point(3.5, 2.5));
        tool.onKeyDown(key('Enter'), target.ctx);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        expect(requests[0].matrix).toEqual([1, 0, 0, 1, 2, 1]);
        reply(new Uint8Array([2]));
        await vi.waitFor(() => expect(target.log).toContain('step contentAwareMove'));
        expect(designerStore.state.selection?.bounds).toEqual({ x: 3, y: 2, width: 2, height: 2 });
    });

    it('a drag outside the selection outlines a new lasso instead of moving', () => {
        options({});
        designerStore.setSelection(rectangle(1, 1, 2, 2));
        const target = scene();
        drag(
            new ContentAwareMoveTool(),
            target,
            point(4, 0),
            point(7, 0),
            point(7, 3),
            point(4, 3)
        );

        expect(requests).toEqual([]);
        expect(target.log).toEqual(['select selectLasso']);
        expect(designerStore.state.selection?.type).toBe('lasso');
    });
});
