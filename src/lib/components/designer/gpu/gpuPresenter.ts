import { designerStore } from '#lib/stores/designer.svelte.js';
import { CanvasContextError } from '../canvas2d';
import type { CompositeDamage } from '../canvasCompositor';
import { shownLayers } from '../layerMerge';
import { GpuCompositor } from './gpuCompositor';
import { GpuDevice } from './gpuDevice';
import { GpuMemoryError, memoryBudget } from './gpuMemory';
import { gpuStatus, type GpuOffReason } from './gpuStatus.svelte';

/**
 * Screen canvas for GPU compositing. When the GPU is unavailable `render` returns `false` and
 * the view composites with canvas code; a restored context calls `onRestored`.
 */
export interface GpuPresenter {
    /** Composites a frame on the GPU; `false` means the frame must be composited on the CPU. */
    render(
        width: number,
        height: number,
        options: { damage?: CompositeDamage; editing?: string }
    ): boolean;
    /** Whether the last frame was composited on the GPU, in which case the main canvas is stale. */
    active(): boolean;
    thumbnail(width: number, height: number): OffscreenCanvas | null;
    pixel(x: number, y: number): Uint8ClampedArray | null;
    setEnabled(enabled: boolean): void;
    setMemoryLimit(megabytes: number): void;
    destroy(): void;
}

const CONTEXT: WebGLContextAttributes = {
    alpha: true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: true,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance'
};

/**
 * Size, limit and the textures of a document: drawn layers and their active masks. While
 * unchanged, one that did not fit in video memory is not retried on the GPU.
 */
export function memoryKey(width: number, height: number, limit: number): string {
    const { layers, layerGroups } = designerStore.state;
    const textures = shownLayers(layers, layerGroups).map((layer) => {
        const clips = layer.mask && layer.maskEnabled ? '+mask' : '';
        const shown = layer.mask && layer.maskVisible ? '+shown' : '';
        return `${layer.id}${clips}${shown}`;
    });
    return `${width}x${height}|${limit}|${textures.join(',')}`;
}

export function createGpuPresenter(
    canvas: HTMLCanvasElement,
    events: { onRestored(): void; onLost(): void }
): GpuPresenter {
    let enabled = true;
    let lost = false;
    let failed = false;
    let gl: WebGL2RenderingContext | null = null;
    let compositor: GpuCompositor | null = null;
    let tooLarge = false;
    let lastActive = false;
    let limit = Number.POSITIVE_INFINITY;
    /** `memoryKey` of the document that ran out of video memory. */
    let overflow: string | null = null;

    function publish(): void {
        let reason: GpuOffReason | null = null;
        if (!enabled) reason = 'disabled';
        else if (lost) reason = 'lost';
        else if (failed) reason = 'failed';
        else if (!gl) reason = 'unavailable';
        else if (tooLarge) reason = 'tooLarge';
        else if (overflow !== null) reason = 'memory';
        gpuStatus.known = true;
        gpuStatus.active = reason === null && lastActive;
        gpuStatus.reason = reason;
        if (reason) gpuStatus.cpuParts = [];
    }

    function connect(): GpuCompositor | null {
        if (!enabled || lost || failed) return null;
        if (compositor) return compositor;
        gl ??= canvas.getContext('webgl2', CONTEXT);
        if (!gl) return null;
        try {
            compositor = new GpuCompositor(new GpuDevice(gl, limit));
        } catch {
            failed = true;
        }
        return compositor;
    }

    function drop(): void {
        if (compositor && gl && !gl.isContextLost()) {
            compositor.forget();
            compositor.device.destroy();
        }
        compositor = null;
        lastActive = false;
    }

    /** Reads the last frame; when memory is short the CPU reads instead. */
    function read<T>(reader: (current: GpuCompositor) => T | null): T | null {
        if (!lastActive || !compositor) return null;
        try {
            return reader(compositor);
        } catch (error) {
            if (error instanceof GpuMemoryError || error instanceof CanvasContextError) return null;
            throw error;
        }
    }

    function onLost(event: Event): void {
        event.preventDefault();
        lost = true;
        compositor = null;
        lastActive = false;
        publish();
        events.onLost();
    }

    function onRestored(): void {
        lost = false;
        failed = false;
        overflow = null;
        publish();
        events.onRestored();
    }

    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);

    return {
        render(width, height, options) {
            const key = memoryKey(width, height, limit);
            if (overflow !== null && overflow !== key) overflow = null;
            const current = overflow === null ? connect() : null;
            tooLarge =
                current !== null &&
                (Math.max(width, height) > current.device.maxSize ||
                    current.device.gl.drawingBufferWidth !== width ||
                    current.device.gl.drawingBufferHeight !== height);
            if (!current || tooLarge) {
                current?.unload();
                lastActive = false;
                publish();
                return false;
            }
            try {
                current.render(width, height, options);
                lastActive = true;
                gpuStatus.cpuParts = [...current.cpuReasons];
            } catch (error) {
                if (error instanceof GpuMemoryError) {
                    overflow = key;
                } else if (!(error instanceof CanvasContextError)) {
                    console.error('GPU compositing failed, falling back to the CPU', error);
                    failed = true;
                }
                drop();
            }
            publish();
            return lastActive;
        },
        active: () => lastActive,
        thumbnail: (width, height) => read((current) => current.thumbnail(width, height)),
        pixel: (x, y) => read((current) => current.pixel(x, y)),
        setEnabled(value) {
            if (value === enabled) return;
            enabled = value;
            failed = false;
            overflow = null;
            if (!enabled) drop();
            publish();
        },
        setMemoryLimit(megabytes) {
            const next = memoryBudget(megabytes);
            if (next === limit) return;
            limit = next;
            overflow = null;
            drop();
            publish();
        },
        destroy() {
            canvas.removeEventListener('webglcontextlost', onLost);
            canvas.removeEventListener('webglcontextrestored', onRestored);
            drop();
            gpuStatus.active = false;
        }
    };
}
