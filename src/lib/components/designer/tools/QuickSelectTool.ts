import type {
    BrushPoint,
    Point,
    SelectionMask,
    SelectionMode,
    ToolType
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { clearScreenLayer } from '../screenLayers';
import { createMask, selectionFromMask, traceMaskOutline } from '../selection';
import type { ObjectPrompt } from '../objectSelection';

/** Threshold in screen pixels below which a drag is a click, not a box. */
const BOX_SLOP = 4;

/**
 * Quick select: each stroke point runs its own similarity fill and adds to the shared mask. In
 * object mode a box or click is sent as a prompt to the local model (`CanvasApi.selectObject`).
 */
export class QuickSelectTool extends BaseTool {
    readonly type: ToolType = 'quick-select';

    private mask: SelectionMask | null = null;
    private pixels: Uint8ClampedArray | null = null;
    private mode: SelectionMode = 'new';
    private previewPending = false;
    /** Object-mode box while it is being dragged. */
    private box: { from: Point; to: Point } | null = null;

    private get byObject(): boolean {
        return this.options.quickSelectMode === 'object';
    }

    getCursor(): string {
        return this.byObject ? 'crosshair' : 'none';
    }

    hidesBrushCursor(): boolean {
        return this.byObject;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        this.mode = this.resolveSelectionMode(event);
        if (this.byObject) {
            if (event.button !== 0) return;
            this.box = { from: { x: point.x, y: point.y }, to: { x: point.x, y: point.y } };
            ctx.repaintChrome();
            return;
        }
        this.mask = createMask(ctx.canvasWidth, ctx.canvasHeight);
        // One snapshot per stroke; reading the canvas on every move costs tens of MB/s.
        this.pixels = ctx.sampleCtx().getImageData(0, 0, ctx.canvasWidth, ctx.canvasHeight).data;
        this.store.startDrawing();
        this.store.setSelecting(true);
        this.walker.begin(
            point,
            () => this.growSpacing,
            (dab) => this.grow(dab, ctx)
        );
    }

    /** Fills run along the whole stroke so a fast flick does not skip areas. */
    private get growSpacing(): number {
        return Math.max(1, this.options.size / 4);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (this.box) {
            this.box = { ...this.box, to: { x: point.x, y: point.y } };
            ctx.repaintChrome();
            return;
        }
        if (!this.store.state.isDrawing) return;
        this.walker.walk(
            point,
            () => this.growSpacing,
            (dab) => this.grow(dab, ctx)
        );
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (this.box) {
            const prompt = this.boxPrompt(this.box);
            this.box = null;
            ctx.repaintChrome();
            void ctx.canvasApi?.selectObject(prompt, this.mode);
            return;
        }
        if (!this.store.state.isDrawing) return;
        this.store.endDrawing();
        this.walker.reset();
        ctx.overlayCtx.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        clearScreenLayer(ctx.selectionCtx);

        const mask = this.mask;
        this.mask = null;
        this.pixels = null;
        this.applySelection(
            mask ? selectionFromMask(mask, this.options.antiAlias) : null,
            this.mode,
            ctx,
            'selectQuick'
        );
    }

    /** A drag of a few screen pixels or less counts as a click. */
    private boxPrompt(box: { from: Point; to: Point }): ObjectPrompt {
        const reach = BOX_SLOP / Math.max(0.01, this.store.state.zoom);
        const width = Math.abs(box.to.x - box.from.x);
        const height = Math.abs(box.to.y - box.from.y);
        if (width < reach || height < reach) return { kind: 'point', point: box.from };
        return {
            kind: 'box',
            rect: {
                x: Math.min(box.from.x, box.to.x),
                y: Math.min(box.from.y, box.to.y),
                width,
                height
            }
        };
    }

    drawChrome(ctx: ToolContext): void {
        const box = this.box;
        if (!box) return;
        const ov = ctx.chromeCtx;
        const zoom = Math.max(0.01, this.store.state.zoom);
        ov.save();
        ov.strokeStyle = '#ffffff';
        ov.lineWidth = 1 / zoom;
        ov.setLineDash([4 / zoom, 4 / zoom]);
        ov.strokeRect(
            Math.min(box.from.x, box.to.x),
            Math.min(box.from.y, box.to.y),
            Math.abs(box.to.x - box.from.x),
            Math.abs(box.to.y - box.from.y)
        );
        ov.restore();
    }

    onDeactivate(ctx: ToolContext): void {
        this.box = null;
        if (this.store.state.isDrawing) this.store.endDrawing();
        this.mask = null;
        this.pixels = null;
        this.store.setSelecting(false);
        clearScreenLayer(ctx.selectionCtx);
        super.onDeactivate(ctx);
    }

    /** Similarity fill from all pixels under the brush, merged into the mask. */
    private grow(point: Point, ctx: ToolContext): void {
        const mask = this.mask;
        const data = this.pixels;
        if (!mask || !data) return;

        const w = ctx.canvasWidth;
        const h = ctx.canvasHeight;
        const radius = Math.max(1, this.options.size / 2);
        const tolerance = this.options.tolerance;
        const inside = mask.data;

        const cx = Math.floor(point.x);
        const cy = Math.floor(point.y);
        if (cx < -radius || cy < -radius || cx > w + radius || cy > h + radius) return;

        const seeds: number[] = [];
        const r = Math.ceil(radius);
        for (let y = Math.max(0, cy - r); y <= Math.min(h - 1, cy + r); y++) {
            for (let x = Math.max(0, cx - r); x <= Math.min(w - 1, cx + r); x++) {
                const dx = x - point.x;
                const dy = y - point.y;
                if (dx * dx + dy * dy > radius * radius) continue;
                const i = y * w + x;
                if (inside[i] === 255) continue;
                inside[i] = 255;
                seeds.push(i);
            }
        }
        if (seeds.length === 0) return;

        // Mean color as reference: one boundary pixel would lead the fill into the background.
        let sr = 0;
        let sg = 0;
        let sb = 0;
        for (const i of seeds) {
            sr += data[i * 4];
            sg += data[i * 4 + 1];
            sb += data[i * 4 + 2];
        }
        const tr = sr / seeds.length;
        const tg = sg / seeds.length;
        const tb = sb / seeds.length;

        const matches = (i: number): boolean => {
            const o = i * 4;
            return (
                Math.abs(data[o] - tr) <= tolerance &&
                Math.abs(data[o + 1] - tg) <= tolerance &&
                Math.abs(data[o + 2] - tb) <= tolerance
            );
        };

        const stack = seeds.slice();
        while (stack.length > 0) {
            const pos = stack.pop()!;
            const x = pos % w;
            const y = (pos - x) / w;
            if (x > 0) this.spread(pos - 1, inside, stack, matches);
            if (x < w - 1) this.spread(pos + 1, inside, stack, matches);
            if (y > 0) this.spread(pos - w, inside, stack, matches);
            if (y < h - 1) this.spread(pos + w, inside, stack, matches);
        }

        this.schedulePreview(ctx);
    }

    private spread(
        index: number,
        inside: Uint8Array,
        stack: number[],
        matches: (i: number) => boolean
    ): void {
        if (inside[index] !== 0) return;
        if (!matches(index)) return;
        inside[index] = 255;
        stack.push(index);
    }

    /** Outlining the mask is costly, so the outline is redrawn once per frame. */
    private schedulePreview(ctx: ToolContext): void {
        if (this.previewPending) return;
        this.previewPending = true;
        requestAnimationFrame(() => {
            this.previewPending = false;
            const mask = this.mask;
            if (!mask) return;

            const zoom = Math.max(0.01, this.store.state.zoom);
            const sCtx = ctx.selectionCtx;
            clearScreenLayer(sCtx);
            sCtx.save();
            sCtx.strokeStyle = '#ffffff';
            sCtx.lineWidth = 1 / zoom;
            sCtx.setLineDash([4 / zoom, 4 / zoom]);
            for (const loop of traceMaskOutline(mask)) {
                sCtx.beginPath();
                sCtx.moveTo(loop[0].x, loop[0].y);
                for (let i = 1; i < loop.length; i++) sCtx.lineTo(loop[i].x, loop[i].y);
                sCtx.closePath();
                sCtx.stroke();
            }
            sCtx.restore();
        });
    }
}
