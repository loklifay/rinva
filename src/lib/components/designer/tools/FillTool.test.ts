import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    getDefaultToolOptions,
    type CanvasApi,
    type PixelRect,
    type ToolOptions
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { FillCoverage, FillRegionPayload } from '#lib/services/tauri/index.js';
import { installFakeCanvas } from '../history/fakeCanvas';
import type { ToolContext } from './BaseTool';
import { FillTool } from './FillTool';

// The backend decides what to fill; these tests cover where the tool samples and where it puts
// the reply.

const requests: { sample: number[]; args: FillRegionPayload }[] = [];
let answer: FillCoverage;

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    fillRegion: async (sample: ImageData, args: FillRegionPayload) => {
        requests.push({ sample: Array.from(sample.data.subarray(0, 4)), args });
        return answer;
    }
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

function scene(layer: Surface, composite: Surface): Scene {
    const log: string[] = [];
    const view = (target: Surface) => target as unknown as CanvasRenderingContext2D;
    const other = view(surface('#000000'));
    return {
        layer,
        log,
        ctx: {
            mainCtx: view(composite),
            overlayCtx: other,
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

/** Clicks and waits for the history step, since the fill awaits the backend reply. */
async function click(target: Scene, x: number, y: number): Promise<void> {
    new FillTool().onMouseDown({ x, y, pressure: 1 }, target.ctx);
    await vi.waitFor(() => expect(target.log).toContain('step fill'));
}

function row(target: Surface, y: number): number[][] {
    const data = target.getImageData(0, y, WIDTH, 1).data;
    return Array.from({ length: WIDTH }, (_, x) => Array.from(data.subarray(x * 4, x * 4 + 4)));
}

beforeEach(() => {
    requests.length = 0;
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
    designerStore.setForegroundColor('#0000ff');
    answer = { x: 2, y: 1, width: 3, height: 1, alpha: new Uint8Array([255, 255, 128]) };
});

describe('fill', () => {
    it('paints the primary color by the coverage from the response, and the dirty mark comes before the step', async () => {
        options({ fillGap: 4, fillExpand: 2, tolerance: 10 });
        const target = scene(surface('#ff0000'), surface('#00ff00'));

        await click(target, 3, 1);

        expect(requests).toEqual([
            {
                sample: [255, 0, 0, 255],
                args: { x: 3, y: 1, tolerance: 10, contiguous: true, gap: 4, expand: 2 }
            }
        ]);
        expect(target.log).toEqual(['mark 2,1 3×1', 'step fill']);
        const [, , full, , partial, after] = row(target.layer, 1);
        expect(full).toEqual([0, 0, 255, 255]);
        expect(partial[2]).toBeGreaterThan(100);
        expect(partial[0]).toBeGreaterThan(100);
        expect(after).toEqual([255, 0, 0, 255]);
        expect(row(target.layer, 0)[3]).toEqual([255, 0, 0, 255]);
    });

    it('with samples from all layers it reads the flattened image and writes into the active layer', async () => {
        options({ sampleAllLayers: true });
        const composite = surface('#00ff00');
        const target = scene(surface('#ff0000'), composite);

        await click(target, 3, 1);

        expect(requests[0].sample).toEqual([0, 255, 0, 255]);
        expect(row(target.layer, 1)[2]).toEqual([0, 0, 255, 255]);
        expect(row(composite, 1)[2]).toEqual([0, 255, 0, 255]);
    });

    it('empty coverage records no history step', async () => {
        options({});
        answer = { x: 0, y: 0, width: 0, height: 0, alpha: new Uint8Array() };
        const target = scene(surface('#ff0000'), surface('#00ff00'));

        new FillTool().onMouseDown({ x: 3, y: 1, pressure: 1 }, target.ctx);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(target.log).toEqual([]);
    });
});
