import type { SelectionData } from '#lib/types/designer.js';
import { clearScreenLayer } from '../screenLayers';
import { selectionPath } from './path';

export interface SelectionRendererSource {
    selection(): SelectionData | null;
    zoom(): number;
    speed(): number;
    docSize(): { width: number; height: number };
}

/** Marching ants: white and black dashed strokes offset by half a dash, dashed in screen pixels. */
export function createSelectionRenderer() {
    let offset = 0;
    let animId: number | null = null;
    let lastFrame = 0;
    let target: { ctx: CanvasRenderingContext2D; source: SelectionRendererSource } | null = null;
    const FRAME_INTERVAL = 50;
    const DASH = 4;

    function start(ctx: CanvasRenderingContext2D, source: SelectionRendererSource) {
        target = { ctx, source };
        if (animId !== null) return;

        function tick(now: number) {
            if (now - lastFrame >= FRAME_INTERVAL) {
                lastFrame = now;
                offset = (offset + (target?.source.speed() ?? 1)) % (DASH * 2);
                redraw();
            }
            animId = requestAnimationFrame(tick);
        }

        animId = requestAnimationFrame(tick);
    }

    function stop() {
        if (animId !== null) {
            cancelAnimationFrame(animId);
            animId = null;
        }
    }

    /** Also called outside animation frames so a zoom change redraws immediately. */
    function redraw() {
        if (!target || animId === null) return;
        const { ctx, source } = target;
        clearScreenLayer(ctx);
        const sel = source.selection();
        if (!sel) return;

        const { width, height } = source.docSize();
        const { path } = selectionPath(sel, width, height);
        const zoom = Math.max(0.01, source.zoom());
        const dash = DASH / zoom;

        ctx.save();
        ctx.lineWidth = 1 / zoom;
        ctx.setLineDash([dash, dash]);

        ctx.lineDashOffset = offset / zoom;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke(path);

        ctx.lineDashOffset = offset / zoom + dash;
        ctx.strokeStyle = '#000000';
        ctx.stroke(path);
        ctx.restore();
    }

    function clear(ctx: CanvasRenderingContext2D) {
        clearScreenLayer(ctx);
    }

    return { start, stop, redraw, clear };
}
