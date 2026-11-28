import type { BrushPoint, Point, SelectionMode, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { createMask, selectionFromMask } from '../selection';

/**
 * Magic wand: selects pixels similar in color to the clicked one. The result is a raster mask
 * because an outline cannot represent holes and disconnected pieces.
 */
export class MagicWandTool extends BaseTool {
    readonly type: ToolType = 'magic-wand';

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        this.selectByColor(point, ctx, this.resolveSelectionMode(event));
    }

    private selectByColor(point: Point, ctx: ToolContext, mode: SelectionMode): void {
        const { canvasWidth: w, canvasHeight: h } = ctx;
        const source = ctx.sampleCtx();
        const px = Math.floor(point.x);
        const py = Math.floor(point.y);
        if (px < 0 || px >= w || py < 0 || py >= h) return;

        const data = source.getImageData(0, 0, w, h).data;
        const { tolerance, contiguous, antiAlias } = this.options;

        const seed = (py * w + px) * 4;
        const target = [data[seed], data[seed + 1], data[seed + 2], data[seed + 3]];

        // Alpha counts so a transparent pixel does not match black.
        const distance = (i: number): number => {
            const o = i * 4;
            if (data[o + 3] === 0 && target[3] === 0) return 0;
            return Math.max(
                Math.abs(data[o] - target[0]),
                Math.abs(data[o + 1] - target[1]),
                Math.abs(data[o + 2] - target[2]),
                Math.abs(data[o + 3] - target[3])
            );
        };

        const mask = createMask(w, h);
        const inside = mask.data;

        if (contiguous) {
            const stack = [px + py * w];
            inside[px + py * w] = 255;
            while (stack.length > 0) {
                const pos = stack.pop()!;
                const cx = pos % w;
                const cy = (pos - cx) / w;
                if (cx > 0) this.visit(pos - 1, inside, stack, distance, tolerance);
                if (cx < w - 1) this.visit(pos + 1, inside, stack, distance, tolerance);
                if (cy > 0) this.visit(pos - w, inside, stack, distance, tolerance);
                if (cy < h - 1) this.visit(pos + w, inside, stack, distance, tolerance);
            }
        } else {
            for (let i = 0; i < w * h; i++) {
                if (distance(i) <= tolerance) inside[i] = 255;
            }
        }

        if (antiAlias) this.softenEdges(mask.data, w, h, distance, tolerance);

        this.applySelection(selectionFromMask(mask, antiAlias), mode, ctx, 'selectMagicWand');
    }

    private visit(
        index: number,
        inside: Uint8Array,
        stack: number[],
        distance: (i: number) => number,
        tolerance: number
    ): void {
        if (inside[index] !== 0) return;
        if (distance(index) > tolerance) return;
        inside[index] = 255;
        stack.push(index);
    }

    /** Pixels just beyond tolerance next to the selection get partial coverage. */
    private softenEdges(
        inside: Uint8Array,
        w: number,
        h: number,
        distance: (i: number) => number,
        tolerance: number
    ): void {
        const range = Math.max(4, tolerance * 0.5);
        const edge: number[] = [];

        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                if (inside[i] !== 0) continue;
                const near =
                    (x > 0 && inside[i - 1] === 255) ||
                    (x < w - 1 && inside[i + 1] === 255) ||
                    (y > 0 && inside[i - w] === 255) ||
                    (y < h - 1 && inside[i + w] === 255);
                if (!near) continue;

                const over = distance(i) - tolerance;
                if (over >= range) continue;
                edge.push(i, Math.round(255 * (1 - over / range)));
            }
        }

        for (let k = 0; k < edge.length; k += 2) inside[edge[k]] = edge[k + 1];
    }
}
