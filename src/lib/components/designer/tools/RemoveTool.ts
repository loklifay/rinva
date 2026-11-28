import { get } from 'svelte/store';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { t } from '#lib/i18n/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { errorText, isCancelled } from '#lib/errors.js';
import { logError } from '#lib/services/diagnostics.js';
import { nextBatchId } from '#lib/services/batch-cancel.js';
import { removeObject, watchContentFillProgress } from '#lib/services/tauri/index.js';
import type { BrushPoint, PixelRect, Point, ToolType } from '#lib/types/designer.js';
import { BaseTool, strokeSteps, type ToolContext } from './BaseTool';
import { selectionFillMask } from '../fill';
import { encodePng, withPngBitmap } from '../png';

/** Stroke highlight, pink and translucent like Photoshop's Remove Tool. */
const HIGHLIGHT = [255, 64, 128, 128] as const;

const DIRTY_PAD = 4;

/**
 * The stroke accumulates in a document-sized byte mask so the translucent highlight does not stack
 * dabs. The backend closes and grows the hole.
 */
export class RemoveTool extends BaseTool {
    readonly type: ToolType = 'remove';

    private coverage: Uint8Array | null = null;
    /** Left and top inclusive, right and bottom exclusive. */
    private touched: { left: number; top: number; right: number; bottom: number } | null = null;
    private lastPoint: Point | null = null;

    getCursor(): string {
        return 'none';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (this.isLayerLocked || this.store.state.isProcessing) return;
        this.coverage = new Uint8Array(ctx.canvasWidth * ctx.canvasHeight);
        this.touched = null;
        this.lastPoint = point;
        this.store.startDrawing();
        this.stamp(point, ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.coverage) return;

        const from = this.lastPoint ?? point;
        const dx = point.x - from.x;
        const dy = point.y - from.y;
        const spacing = Math.max(1, this.options.size / 8);
        const steps = strokeSteps(Math.hypot(dx, dy), spacing);
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            this.stamp({ x: from.x + dx * t, y: from.y + dy * t }, ctx);
        }
        this.lastPoint = point;
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.store.endDrawing();
        const coverage = this.coverage;
        const touched = this.touched;
        this.coverage = null;
        this.touched = null;
        this.lastPoint = null;
        if (!coverage || !touched) {
            this.clearHighlight(ctx);
            return;
        }
        void this.remove(coverage, touched, ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.store.endDrawing();
        this.coverage = null;
        this.touched = null;
        this.lastPoint = null;
        this.clearHighlight(ctx);
        super.onDeactivate(ctx);
    }

    /** The pixel under the point is always included, so a one-pixel brush leaves a mark. */
    private stamp(point: Point, ctx: ToolContext): void {
        const coverage = this.coverage;
        if (!coverage) return;
        const { canvasWidth: width, canvasHeight: height } = ctx;
        const radius = Math.max(0.5, this.options.size / 2);
        const left = Math.max(0, Math.floor(point.x - radius));
        const top = Math.max(0, Math.floor(point.y - radius));
        const right = Math.min(width, Math.ceil(point.x + radius) + 1);
        const bottom = Math.min(height, Math.ceil(point.y + radius) + 1);
        if (left >= right || top >= bottom) return;

        const centreX = Math.floor(point.x);
        const centreY = Math.floor(point.y);
        for (let y = top; y < bottom; y++) {
            for (let x = left; x < right; x++) {
                const inside =
                    Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y) <= radius ||
                    (x === centreX && y === centreY);
                if (inside) coverage[y * width + x] = 255;
            }
        }

        const touched = this.touched;
        this.touched = touched
            ? {
                  left: Math.min(touched.left, left),
                  top: Math.min(touched.top, top),
                  right: Math.max(touched.right, right),
                  bottom: Math.max(touched.bottom, bottom)
              }
            : { left, top, right, bottom };
        this.paintHighlight(ctx, { x: left, y: top, width: right - left, height: bottom - top });
    }

    private paintHighlight(ctx: ToolContext, rect: PixelRect): void {
        const coverage = this.coverage;
        if (!coverage) return;
        const overlay = ctx.overlayCtx;
        const image = overlay.createImageData(rect.width, rect.height);
        for (let y = 0; y < rect.height; y++) {
            const row = (rect.y + y) * ctx.canvasWidth + rect.x;
            for (let x = 0; x < rect.width; x++) {
                if (coverage[row + x] === 0) continue;
                image.data.set(HIGHLIGHT, (y * rect.width + x) * 4);
            }
        }
        overlay.putImageData(image, rect.x, rect.y);
    }

    private clearHighlight(ctx: ToolContext): void {
        ctx.overlayCtx.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
    }

    /** The layer is replaced, not composited, so transparent reply pixels overwrite old ones. */
    private async remove(
        coverage: Uint8Array,
        touched: { left: number; top: number; right: number; bottom: number },
        ctx: ToolContext
    ): Promise<void> {
        const layer = ctx.activeLayerCtx;
        const release = this.store.beginProcessing();
        if (!layer || !release) {
            release?.();
            this.clearHighlight(ctx);
            return;
        }

        const { canvasWidth: width, canvasHeight: height } = ctx;
        const requestId = nextBatchId();
        this.store.setProcessingJob({ requestId, progress: 0 });
        let unlisten: UnlistenFn | null = null;
        try {
            unlisten = await watchContentFillProgress(requestId, (share) =>
                this.store.setProcessingJob({ requestId, progress: share })
            );
            const selection = this.store.state.selection;
            const source = await encodePng(offscreen(layer.canvas, width, height));
            const stroke = await encodePng(strokeMask(coverage, width, height));
            const limit = selection ? await selectionFillMask(selection, width, height) : undefined;
            const composite = this.options.sampleAllLayers
                ? await encodePng(offscreen(ctx.sampleCtx().canvas, width, height))
                : undefined;
            const result = await removeObject(source, stroke, {
                requestId,
                selection: limit,
                composite
            });

            const left = Math.max(0, touched.left - DIRTY_PAD);
            const top = Math.max(0, touched.top - DIRTY_PAD);
            ctx.markDirty({
                x: left,
                y: top,
                width: Math.min(width, touched.right + DIRTY_PAD) - left,
                height: Math.min(height, touched.bottom + DIRTY_PAD) - top
            });
            await withPngBitmap(result, (bitmap) => {
                layer.clearRect(0, 0, width, height);
                layer.drawImage(bitmap, 0, 0);
            });
            ctx.compositeToMain?.();
            ctx.canvasApi?.saveHistoryState('remove');
        } catch (error) {
            if (!isCancelled(error)) {
                logError('Remove failed', error);
                toast.error(`${get(t)('designer.remove.failed')}: ${errorText(error)}`);
            }
        } finally {
            unlisten?.();
            this.clearHighlight(ctx);
            release();
        }
    }
}

/** Opaque grayscale; white means remove. */
function strokeMask(coverage: Uint8Array, width: number, height: number): OffscreenCanvas {
    const canvas = new OffscreenCanvas(width, height);
    const target = canvas.getContext('2d');
    if (!target) throw new Error('Failed to build the stroke mask');
    const image = target.createImageData(width, height);
    for (let i = 0; i < coverage.length; i++) {
        const value = coverage[i];
        image.data[i * 4] = value;
        image.data[i * 4 + 1] = value;
        image.data[i * 4 + 2] = value;
        image.data[i * 4 + 3] = 255;
    }
    target.putImageData(image, 0, 0);
    return canvas;
}

/** The flattened document is an on-screen canvas; `encodePng` accepts only `OffscreenCanvas`. */
function offscreen(
    source: HTMLCanvasElement | OffscreenCanvas,
    width: number,
    height: number
): OffscreenCanvas {
    if (source instanceof OffscreenCanvas) return source;
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')?.drawImage(source, 0, 0);
    return canvas;
}
