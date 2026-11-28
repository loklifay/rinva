import { designerStore } from '#lib/stores/designer.svelte.js';
import {
    compositeLayers,
    createCompositePool,
    type CompositeDamage
} from '#lib/components/designer/canvasCompositor.js';
import { bumpAllLayerPixels, bumpLayerPixels } from '#lib/components/designer/pixelRevisions.js';
import { GpuDevice } from '#lib/components/designer/gpu/gpuDevice.js';
import { GpuCompositor } from '#lib/components/designer/gpu/gpuCompositor.js';
import { SCENES, type Scene } from './scenes';

/** Compares the GPU frame with the canvas reference and times both paths; jsdom has no WebGL. */

interface Timing {
    full: number[];
    partial: number[];
}

interface Difference {
    /** Largest channel difference in premultiplied bytes. */
    max: number;
    over: number;
    worst: { x: number; y: number; cpu: number[]; gpu: number[] } | null;
    cpuReasons: string[];
}

interface GpuBench {
    scenes(): { name: string; bench: boolean; tolerated: number; onGpu: boolean }[];
    measure(
        name: string,
        executor: 'cpu' | 'gpu',
        width: number,
        height: number,
        runs: number
    ): Promise<Timing>;
    compare(name: string, width: number, height: number, tolerance: number): Promise<Difference[]>;
    renderer(): string;
}

declare global {
    interface Window {
        __gpuBench?: GpuBench;
    }
}

function scene(name: string): Scene {
    const found = SCENES.find((item) => item.name === name);
    if (!found) throw new Error(`no scene ${name}`);
    return found;
}

function damageOf(found: Scene, width: number, height: number): CompositeDamage {
    const layerId = found.damagedLayer?.() ?? designerStore.state.layers[0].id;
    const side = Math.min(200, Math.floor(width / 4), Math.floor(height / 4));
    return {
        rect: {
            x: Math.round(width / 2) - Math.round(side / 2),
            y: Math.round(height / 2) - Math.round(side / 2),
            width: side,
            height: side
        },
        layerIds: [layerId]
    };
}

function onScreen(width: number, height: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.style.position = 'absolute';
    canvas.style.width = '200px';
    document.body.replaceChildren(canvas);
    return canvas;
}

/** Until the style shader compiles, a styled layer is composited on canvas, not the GPU. */
async function compiled(device: GpuDevice): Promise<void> {
    while (!device.ready('style')) await new Promise((resolve) => setTimeout(resolve, 20));
}

function timed(run: () => void): number {
    const begin = performance.now();
    run();
    return performance.now() - begin;
}

interface Executor {
    render(damage?: CompositeDamage): void;
    /** Reading one pixel waits for the GPU to finish. */
    flush(): void;
    ready(): Promise<void>;
}

function gpuContext(canvas: HTMLCanvasElement): WebGL2RenderingContext {
    const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        antialias: false,
        depth: false,
        stencil: false
    });
    if (!gl) throw new Error('WebGL2 is unavailable');
    return gl;
}

function executor(kind: 'cpu' | 'gpu', width: number, height: number): Executor {
    const canvas = onScreen(width, height);
    if (kind === 'cpu') {
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no 2d context');
        return {
            render: (damage) => compositeLayers(ctx, width, height, { damage }),
            flush: () => ctx.getImageData(0, 0, 1, 1),
            ready: async () => {}
        };
    }
    const gl = gpuContext(canvas);
    const compositor = new GpuCompositor(new GpuDevice(gl));
    const pixel = new Uint8Array(4);
    return {
        render: (damage) => compositor.render(width, height, { damage }),
        flush: () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel),
        ready: () => compiled(compositor.device)
    };
}

/** Canvas composite in a fresh pool, in premultiplied bytes. */
function reference(width: number, height: number): Uint8Array {
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no 2d context');
    compositeLayers(ctx, width, height, { pool: createCompositePool() });
    const straight = ctx.getImageData(0, 0, width, height).data;
    const premultiplied = new Uint8Array(straight.length);
    for (let i = 0; i < straight.length; i += 4) {
        const alpha = straight[i + 3];
        for (let channel = 0; channel < 3; channel++) {
            premultiplied[i + channel] = Math.round((straight[i + channel] * alpha) / 255);
        }
        premultiplied[i + 3] = alpha;
    }
    return premultiplied;
}

function difference(
    cpu: Uint8Array,
    gpu: Uint8Array,
    width: number,
    tolerance: number,
    cpuReasons: string[]
): Difference {
    let max = 0;
    let over = 0;
    let worst: Difference['worst'] = null;
    for (let i = 0; i < cpu.length; i++) {
        const delta = Math.abs(cpu[i] - gpu[i]);
        if (delta > tolerance) over += 1;
        if (delta > max) {
            max = delta;
            const pixel = Math.floor(i / 4);
            const offset = pixel * 4;
            worst = {
                x: pixel % width,
                y: Math.floor(pixel / width),
                cpu: [...cpu.subarray(offset, offset + 4)],
                gpu: [...gpu.subarray(offset, offset + 4)]
            };
        }
    }
    return { max, over, worst, cpuReasons };
}

function paintInto(rect: CompositeDamage['rect']): string | null {
    const layer = [...designerStore.state.layers].reverse().find((item) => item.canvas);
    const ctx = layer?.canvas?.getContext('2d');
    if (!layer || !ctx) return null;
    ctx.fillStyle = 'rgba(40, 200, 120, 0.7)';
    ctx.beginPath();
    ctx.ellipse(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        rect.width / 3,
        rect.height / 4,
        0.4,
        0,
        Math.PI * 2
    );
    ctx.fill();
    bumpLayerPixels(layer.id);
    return layer.id;
}

window.__gpuBench = {
    scenes: () =>
        SCENES.map((item) => ({
            name: item.name,
            bench: item.bench ?? false,
            tolerated: item.tolerated ?? 0,
            onGpu: item.onGpu ?? false
        })),

    renderer() {
        const gl = document.createElement('canvas').getContext('webgl2');
        const info = gl?.getExtension('WEBGL_debug_renderer_info');
        return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'no WebGL2';
    },

    async measure(name, kind, width, height, runs) {
        const found = scene(name);
        found.build(width, height);
        const run = executor(kind, width, height);
        await run.ready();
        const damage = damageOf(found, width, height);
        const timing: Timing = { full: [], partial: [] };
        run.render();
        run.flush();
        for (let index = 0; index < runs; index++) {
            bumpAllLayerPixels();
            timing.full.push(
                timed(() => {
                    run.render();
                    run.flush();
                })
            );
        }
        for (let index = 0; index < runs; index++) {
            for (const id of damage.layerIds) bumpLayerPixels(id);
            timing.partial.push(
                timed(() => {
                    run.render(damage);
                    run.flush();
                })
            );
        }
        return timing;
    },

    async compare(name, width, height, tolerance) {
        const found = scene(name);
        found.build(width, height);
        let limit = Number.POSITIVE_INFINITY;
        if (found.tightMemory) {
            const probe = new GpuCompositor(new GpuDevice(gpuContext(onScreen(width, height))));
            probe.render(width, height);
            limit = probe.device.memory.used - width * height * 6;
            probe.forget();
            probe.device.destroy();
        }
        const canvas = onScreen(width, height);
        const compositor = new GpuCompositor(new GpuDevice(gpuContext(canvas), limit));
        await compiled(compositor.device);
        const whole = { x: 0, y: 0, width, height };
        const results: Difference[] = [];

        compositor.render(width, height);
        const full = compositor.readResult(whole);
        if (!full) throw new Error('GPU produced no frame');
        results.push(
            difference(reference(width, height), full, width, tolerance, [...compositor.cpuReasons])
        );

        const rect = damageOf(found, width, height).rect;
        const painted = paintInto(rect);
        if (painted) {
            compositor.render(width, height, { damage: { rect, layerIds: [painted] } });
            const partial = compositor.readResult(whole);
            if (!partial) throw new Error('GPU produced no frame');
            results.push(
                difference(reference(width, height), partial, width, tolerance, [
                    ...compositor.cpuReasons
                ])
            );
        }
        if (found.tightMemory && compositor.device.memory.evictions === 0) {
            throw new Error(`${name}: the partial frame evicted nothing`);
        }
        return results;
    }
};
