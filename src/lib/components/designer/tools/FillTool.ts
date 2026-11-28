import { fillRegion, type FillCoverage } from '#lib/services/tauri/index.js';
import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { canvasToMask, drawThroughSelection, selectionBounds } from '../selection';
import { fillCoverage } from '../quickMask';
import { hexToRgb } from '#lib/utils.js';
import { intersectRect } from '../pixelRect';

/** Ceiling for Close Gaps and Overlap, matching the backend. */
export const FILL_LINEART_MAX = 32;

/**
 * Fill: the backend decides what to fill from a sample (a layer or the flattened document) while
 * the tool paints the active layer, so line art on one layer can bound a fill on the layer below.
 */
export class FillTool extends BaseTool {
    readonly type: ToolType = 'fill';

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (this.quickMaskActive) {
            this.fillQuickMask(point, ctx);
            return;
        }
        if (this.isLayerLocked) return;
        void this.applyFill(point, ctx);
    }

    /** Quick mask fills without the backend since coverage is a single channel. */
    private fillQuickMask(point: BrushPoint, ctx: ToolContext): void {
        const target = ctx.quickMaskCtx;
        const coverage = target && canvasToMask(target.canvas);
        if (!target || !coverage) return;
        const filled = fillCoverage(
            coverage.data,
            coverage.width,
            coverage.height,
            point.x,
            point.y,
            this.maskLevel(),
            this.options.tolerance ?? 0,
            this.options.contiguous ?? true
        );
        const image = target.createImageData(coverage.width, coverage.height);
        for (let i = 0; i < filled.length; i++) {
            image.data.fill(255, i * 4, i * 4 + 3);
            image.data[i * 4 + 3] = filled[i];
        }
        target.putImageData(image, 0, 0);
        ctx.commitQuickMask('fill');
    }

    private async applyFill(point: BrushPoint, ctx: ToolContext): Promise<void> {
        const target = ctx.activeLayerCtx;
        const { canvasWidth: width, canvasHeight: height } = ctx;
        const x = Math.floor(point.x);
        const y = Math.floor(point.y);
        if (!target || x < 0 || y < 0 || x >= width || y >= height) return;
        const release = this.store.beginProcessing();
        if (!release) return;

        try {
            const { tolerance, contiguous, fillGap, fillExpand } = this.options;
            const sample = ctx.sampleCtx().getImageData(0, 0, width, height);
            const coverage = await fillRegion(sample, {
                x,
                y,
                tolerance,
                contiguous,
                gap: fillGap,
                expand: fillExpand
            });
            const paint = coveragePaint(coverage, this.store.state.foregroundColor);
            if (!paint) return;

            const selection = this.store.state.selection;
            const rect = {
                x: coverage.x,
                y: coverage.y,
                width: coverage.width,
                height: coverage.height
            };
            const damage = selection
                ? intersectRect(rect, selectionBounds(selection, width, height))
                : rect;
            if (!damage) return;
            ctx.markDirty(damage);
            drawThroughSelection(target, selection, width, height, (layer) =>
                layer.drawImage(paint, coverage.x, coverage.y)
            );
            ctx.compositeToMain?.();
            ctx.canvasApi?.saveHistoryState('fill');
        } catch (error) {
            console.error('Fill failed:', error);
        } finally {
            release();
        }
    }
}

/** Foreground color with coverage alpha; `null` when there is nothing to fill. */
function coveragePaint(coverage: FillCoverage, color: string): OffscreenCanvas | null {
    if (coverage.width === 0 || coverage.height === 0) return null;
    const canvas = new OffscreenCanvas(coverage.width, coverage.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const { r, g, b } = hexToRgb(color);
    const image = ctx.createImageData(coverage.width, coverage.height);
    for (let i = 0; i < coverage.alpha.length; i++) {
        image.data[i * 4] = r;
        image.data[i * 4 + 1] = g;
        image.data[i * 4 + 2] = b;
        image.data[i * 4 + 3] = coverage.alpha[i];
    }
    ctx.putImageData(image, 0, 0);
    return canvas;
}
