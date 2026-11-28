import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { replaceThroughSelection, selectionBounds } from '../selection';

/** Samples follow Sample All Layers; only the active layer is erased, to avoid baking in others. */
export class MagicEraserTool extends BaseTool {
    readonly type: ToolType = 'magic-eraser';

    getCursor(): string {
        return 'crosshair';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (this.isLayerLocked) return;

        const target = ctx.activeLayerCtx;
        if (!target) return;

        const width = ctx.canvasWidth;
        const height = ctx.canvasHeight;
        const px = Math.floor(point.x);
        const py = Math.floor(point.y);
        if (px < 0 || px >= width || py < 0 || py >= height) return;

        const sampled = ctx.sampleCtx().getImageData(0, 0, width, height).data;
        const image = target.getImageData(0, 0, width, height);
        const data = sampled;
        const { tolerance, contiguous } = this.options;

        const seed = (py * width + px) * 4;
        const sample = [data[seed], data[seed + 1], data[seed + 2], data[seed + 3]];
        const matches = (i: number): boolean => {
            const o = i * 4;
            if (data[o + 3] === 0 && sample[3] === 0) return true;
            return (
                Math.abs(data[o] - sample[0]) <= tolerance &&
                Math.abs(data[o + 1] - sample[1]) <= tolerance &&
                Math.abs(data[o + 2] - sample[2]) <= tolerance &&
                Math.abs(data[o + 3] - sample[3]) <= tolerance
            );
        };

        let erased = 0;
        let left = width;
        let top = height;
        let right = 0;
        let bottom = 0;
        const erase = (pos: number) => {
            if (image.data[pos * 4 + 3] === 0) return;
            image.data[pos * 4 + 3] = 0;
            erased++;
            const x = pos % width;
            const y = (pos - x) / width;
            left = Math.min(left, x);
            top = Math.min(top, y);
            right = Math.max(right, x + 1);
            bottom = Math.max(bottom, y + 1);
        };

        if (contiguous) {
            const visited = new Uint8Array(width * height);
            const stack = [px + py * width];
            visited[px + py * width] = 1;

            for (let pos = stack.pop(); pos !== undefined; pos = stack.pop()) {
                erase(pos);

                const x = pos % width;
                const y = (pos - x) / width;
                const neighbours = [
                    x > 0 ? pos - 1 : -1,
                    x < width - 1 ? pos + 1 : -1,
                    y > 0 ? pos - width : -1,
                    y < height - 1 ? pos + width : -1
                ];
                for (const next of neighbours) {
                    if (next < 0 || visited[next] || !matches(next)) continue;
                    visited[next] = 1;
                    stack.push(next);
                }
            }
        } else {
            for (let i = 0; i < width * height; i++) {
                if (matches(i)) erase(i);
            }
        }

        if (erased === 0) return;

        const patch = new OffscreenCanvas(width, height);
        const patchCtx = patch.getContext('2d');
        if (!patchCtx) return;
        patchCtx.putImageData(image, 0, 0);

        // Replacing through a feathered selection also rewrites untouched pixels at its edge.
        const selection = this.store.state.selection;
        ctx.markDirty(
            selection
                ? selectionBounds(selection, width, height)
                : { x: left, y: top, width: right - left, height: bottom - top }
        );
        replaceThroughSelection(target, patch, this.store.state.selection, width, height);
        ctx.compositeToMain?.();
        ctx.canvasApi?.saveHistoryState('magicEraser');
    }
}
