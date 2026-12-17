import type { BrushPoint, Point, SymmetryMode, ToolType } from '#lib/types/designer.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { hexToRgb } from '#lib/utils.js';
import { paintModeToComposite } from '../blendModes';
import type { StrokeComposite } from '../strokeComposite';
import { brushTip, isBrushTipId, stampTip } from '../brushTips';
import { registerScratch } from '../scratchBuffers';
import { BaseTool, stampDab, type DabShape, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import {
    adjustShape,
    constrainShape,
    recognizeShape,
    shapeOutline,
    type QuickShape
} from './quickShape';
import { drawSymmetryAxes, reflectAngle, reflectPoint, reflectRect, reflections } from './symmetry';

type BrushKind = 'brush' | 'pencil' | 'eraser' | 'stamp';

/** Hold time before the stroke becomes a shape, as in Procreate. */
const QUICK_SHAPE_HOLD_MS = 500;

/** Hand jitter in screen pixels that does not reset the hold timer. */
const QUICK_SHAPE_SLOP = 4;

/**
 * Brush, pencil, eraser and stamp. Dabs accumulate on the overlay at flow opacity and move into
 * the layer on release; the tool opacity is the ceiling of the whole stroke.
 */
export class BrushTool extends BaseTool {
    readonly type: ToolType;
    private readonly kind: BrushKind;

    private stampOffset: Point | null = null;
    private stampBuffer: OffscreenCanvasRenderingContext2D | null = null;
    /** End of the previous stroke; Shift+click draws a straight line from it. */
    private lastStrokeEnd: BrushPoint | null = null;

    private strokePoints: BrushPoint[] = [];
    private holdTimer: ReturnType<typeof setTimeout> | null = null;
    /** Where the pointer came to rest; jitter around it does not reset the hold timer. */
    private holdOrigin: Point | null = null;
    private constrainHeld = false;
    /**
     * Recognized shape; dragging from `anchor`, where the pointer rested, adjusts size and
     * rotation.
     */
    private quick: { shape: QuickShape; anchor: Point; pressure: number } | null = null;

    constructor(toolType: BrushKind = 'brush') {
        super();
        this.type = toolType;
        this.kind = toolType;
    }

    protected get paintsOnMask(): boolean {
        return this.kind !== 'stamp';
    }

    protected strokeComposite(): StrokeComposite {
        if (this.kind === 'eraser') return 'destination-out';
        return this.exposes('paintMode')
            ? paintModeToComposite(this.options.paintMode)
            : 'source-over';
    }

    /** Erasing on a mask hides the layer, i.e. erases visibility rather than paint. */
    protected strokeMaskLevel(): number {
        return this.kind === 'eraser' ? 0 : this.maskLevel();
    }

    getCursor(): string {
        return 'none';
    }

    cursorSource(point: Point): Point | null {
        if (this.kind !== 'stamp') return null;
        if (this.stampOffset) {
            return { x: point.x + this.stampOffset.x, y: point.y + this.stampOffset.y };
        }
        return this.options.stampSource;
    }

    cursorSample(ctx: ToolContext): CanvasImageSource | null {
        return this.kind === 'stamp' ? this.sourceContext(ctx).canvas : null;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.kind === 'stamp' && event.altKey) {
            this.store.setStampSource(point);
            this.stampOffset = null;
            return;
        }

        if (this.kind === 'stamp') {
            const src = this.options.stampSource;
            if (!src) return;
            if (!this.stampOffset) {
                this.stampOffset = { x: src.x - point.x, y: src.y - point.y };
            }
        }

        if (!this.beginStroke(point, ctx)) return;

        const from = event.shiftKey ? this.lastStrokeEnd : null;
        this.paintTo(from ?? point, ctx, true);
        if (from) this.paintTo(point, ctx, false);
        this.strokePoints = from ? [from, point] : [point];
        this.armQuickShape(point, ctx, event);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (!this.store.state.isDrawing) return;
        if (this.quick) {
            this.replayShape(
                adjustShape(this.quick.shape, this.quick.anchor, point, event.shiftKey),
                ctx
            );
            return;
        }
        this.paintTo(point, ctx, false);
        this.strokePoints.push(point);
        this.armQuickShape(point, ctx, event);
    }

    private get quickShapeEnabled(): boolean {
        return this.kind !== 'stamp' && settingsStore.state.designer.quickShape;
    }

    private armQuickShape(point: Point, ctx: ToolContext, event: MouseEvent): void {
        if (!this.quickShapeEnabled) return;
        this.constrainHeld = event.shiftKey;
        const slop = QUICK_SHAPE_SLOP / Math.max(1e-6, this.store.state.zoom);
        const origin = this.holdOrigin;
        if (origin && Math.hypot(point.x - origin.x, point.y - origin.y) <= slop) return;
        this.cancelQuickShapeHold();
        this.holdOrigin = { x: point.x, y: point.y };
        this.holdTimer = setTimeout(() => this.snapToShape(ctx), QUICK_SHAPE_HOLD_MS);
    }

    private cancelQuickShapeHold(): void {
        if (this.holdTimer !== null) clearTimeout(this.holdTimer);
        this.holdTimer = null;
        this.holdOrigin = null;
    }

    private snapToShape(ctx: ToolContext): void {
        const anchor = this.holdOrigin;
        this.holdTimer = null;
        if (!this.store.state.isDrawing || this.quick || !anchor) return;
        const recognized = recognizeShape(this.strokePoints);
        if (!recognized) return;
        const shape = this.constrainHeld ? constrainShape(recognized) : recognized;
        const pressure =
            this.strokePoints.reduce((sum, point) => sum + point.pressure, 0) /
            this.strokePoints.length;
        this.quick = { shape, anchor, pressure };
        this.replayShape(shape, ctx);
    }

    /** Replays the stroke along the shape outline within the same session at constant pressure. */
    private replayShape(shape: QuickShape, ctx: ToolContext): void {
        const pressure = this.quick?.pressure ?? 1;
        this.restartStroke(ctx);
        for (const [index, point] of shapeOutline(shape).entries()) {
            this.paintTo({ x: point.x, y: point.y, pressure }, ctx, index === 0);
        }
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.finish(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.finish(ctx);
        this.stampOffset = null;
        this.stampBuffer = null;
        this.lastStrokeEnd = null;
        super.onDeactivate(ctx);
    }

    private finish(ctx: ToolContext): void {
        this.cancelQuickShapeHold();
        this.quick = null;
        this.strokePoints = [];
        const onMask = this.strokeSurface !== 'image';
        this.lastStrokeEnd = this.walker.position;
        this.commitStroke(ctx, this.historyAction(onMask));
        if (this.kind !== 'eraser' && !onMask) {
            this.store.addRecentColor(this.store.state.foregroundColor);
        }
        this.walker.reset();
        this.stampBuffer = null;
        if (!this.options.stampAligned) this.stampOffset = null;
    }

    private historyAction(onMask: boolean): string {
        if (onMask) return 'maskPaint';
        switch (this.kind) {
            case 'stamp':
                return 'cloneStamp';
            case 'pencil':
                return 'pencil';
            case 'eraser':
                return 'erase';
            default:
                return 'brush';
        }
    }

    /** Only brush, pencil and eraser mirror; a mirrored stamp source is meaningless. */
    private get symmetry(): SymmetryMode {
        return this.kind === 'stamp' ? 'off' : this.options.symmetry;
    }

    /**
     * Continues the stroke to `point`. The touched area is marked as one rectangle per segment and
     * mirror before the first dab; pressure is interpolated, so the largest dab is at an endpoint.
     */
    private paintTo(point: BrushPoint, ctx: ToolContext, start: boolean): void {
        const from = start ? point : this.walker.position;
        if (!from) return;
        const radius = this.brushRadiusBound(from, point) * this.tipReachFactor();
        const scatter = this.brushScatterBound(from, point);
        const reach = this.kind === 'stamp' ? radius + 2 : radius + scatter + 1;
        const segment = {
            x: Math.min(from.x, point.x) - reach,
            y: Math.min(from.y, point.y) - reach,
            width: Math.abs(point.x - from.x) + reach * 2,
            height: Math.abs(point.y - from.y) + reach * 2
        };
        for (const copy of reflections(this.symmetry)) {
            const rect = reflectRect(segment, copy, ctx.canvasWidth, ctx.canvasHeight);
            for (const shift of this.wrapShifts(rect, ctx)) {
                this.damage(rect.x + shift.x, rect.y + shift.y, rect.width, rect.height);
            }
        }

        const emit =
            this.kind === 'stamp'
                ? (dab: Dab) => this.stampClone(dab, ctx)
                : (dab: Dab) => this.stampPaint(dab, ctx);
        const spacing = (dab: Dab) => this.spacingAt(dab);
        if (start) this.walker.begin(point, spacing, emit);
        else this.walker.walk(point, spacing, emit);
    }

    /**
     * Factor by which an image tip exceeds the brush radius: the radius is half the longer side,
     * and a rotated image reaches half its diagonal.
     */
    private tipReachFactor(): number {
        if (this.kind === 'pencil' || this.kind === 'stamp') return 1;
        const tip = brushTip(this.options.brushTip);
        return tip ? Math.hypot(tip.width, tip.height) / Math.max(tip.width, tip.height) : 1;
    }

    /**
     * Spacing as a fraction of the current diameter; finer for the stamp to avoid circles in cloned
     * texture.
     */
    private spacingAt(dab: Dab): number {
        const diameter = this.brushRadius(dab) * 2;
        if (this.kind === 'stamp') return Math.max(1, diameter * 0.125);
        if (this.kind === 'pencil')
            return Math.max(1, (diameter * this.options.brushSpacing) / 100);
        return Math.max(0.5, (diameter * this.options.brushSpacing) / 100);
    }

    private stampPaint(dab: Dab, ctx: ToolContext): void {
        const overlay = ctx.overlayCtx;
        const color =
            this.kind === 'eraser' || this.strokeSurface !== 'image'
                ? '#000000'
                : this.store.state.foregroundColor;
        const shape = this.brushShape(dab, this.kind === 'pencil' ? 100 : this.options.hardness);

        const { x, y } = this.scatteredPoint(dab);

        const tipId = this.kind === 'pencil' ? null : this.options.brushTip;
        const tip = brushTip(tipId);

        const reach = shape.radius * this.tipReachFactor() + 1;
        const stamp = (
            target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
            tint: string
        ) => {
            for (const copy of reflections(this.symmetry)) {
                const center = reflectPoint({ x, y }, copy, ctx.canvasWidth, ctx.canvasHeight);
                const angled = { ...shape, angle: reflectAngle(shape.angle, copy) };
                const box = {
                    x: center.x - reach,
                    y: center.y - reach,
                    width: reach * 2,
                    height: reach * 2
                };
                for (const shift of this.wrapShifts(box, ctx)) {
                    const at = { x: center.x + shift.x, y: center.y + shift.y };
                    if (this.kind === 'pencil') pencilDab(target, at.x, at.y, angled, tint);
                    else if (tip && isBrushTipId(tipId))
                        stampTip(target, at.x, at.y, angled, tipId, tip, tint);
                    else stampDab(target, at.x, at.y, angled, tint);
                }
            }
        };

        overlay.save();
        overlay.globalCompositeOperation = 'source-over';
        overlay.globalAlpha = this.dabAlpha(dab);
        stamp(overlay, color);
        overlay.restore();
        this.stampCeiling(ctx, dab, stamp);
    }

    drawChrome(ctx: ToolContext): void {
        drawSymmetryAxes(
            ctx.chromeCtx,
            this.symmetry,
            ctx.canvasWidth,
            ctx.canvasHeight,
            this.store.state.zoom
        );
    }

    /**
     * Stamp dab: the layer area offset to the source, under the brush shape. Dab and offset sit on
     * whole pixels, since double antialiasing would soften the copy.
     */
    private stampClone(dab: Dab, ctx: ToolContext): void {
        const offset = this.stampOffset;
        if (!offset) return;
        const shape = this.brushShape(dab);
        const radius = shape.radius;
        if (radius <= 0) return;

        const half = Math.ceil(radius) + 1;
        const box = half * 2;
        const stampCtx = this.stampSurface(box);
        if (!stampCtx) return;

        const x = Math.round(dab.x);
        const y = Math.round(dab.y);
        const sourceX = x + Math.round(offset.x);
        const sourceY = y + Math.round(offset.y);
        const sourceBox = { x: sourceX - half, y: sourceY - half, width: box, height: box };
        const source = this.sourceContext(ctx).canvas;
        for (const shift of this.wrapShifts(sourceBox, ctx)) {
            stampCtx.drawImage(source, half - sourceX - shift.x, half - sourceY - shift.y);
        }

        stampCtx.globalCompositeOperation = 'destination-in';
        stampDab(stampCtx, half, half, shape, '#000000');

        const overlay = ctx.overlayCtx;
        overlay.save();
        overlay.globalAlpha = this.dabAlpha(dab);
        const target = { x: x - half, y: y - half, width: box, height: box };
        const shifts = this.wrapShifts(target, ctx);
        for (const shift of shifts) {
            const left = target.x + shift.x;
            const top = target.y + shift.y;
            overlay.drawImage(stampCtx.canvas, 0, 0, box, box, left, top, box, box);
        }
        overlay.restore();
        this.stampCeiling(ctx, dab, (map, tint) => {
            for (const shift of shifts) stampDab(map, x + shift.x, y + shift.y, shape, tint);
        });
    }

    /**
     * Stamp dab canvas shared across the stroke; it only grows, and the dab occupies its top-left
     * corner.
     */
    private stampSurface(box: number): OffscreenCanvasRenderingContext2D | null {
        let stampCtx = this.stampBuffer;
        if (!stampCtx || stampCtx.canvas.width < box) {
            stampCtx = new OffscreenCanvas(box, box).getContext('2d');
            this.stampBuffer = stampCtx;
        }
        if (!stampCtx) return null;
        stampCtx.globalCompositeOperation = 'source-over';
        stampCtx.clearRect(0, 0, box, box);
        return stampCtx;
    }
}

const pencilTips = new Map<string, OffscreenCanvas>();
registerScratch(() => pencilTips.clear());

/** Number of pencil dabs kept ready; pen pressure yields a new one per size. */
const PENCIL_TIP_CACHE = 64;

/**
 * Pencil dab: pixels whose centers fall inside the brush ellipse, unantialiased on whole pixels.
 */
function pencilDab(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    shape: DabShape,
    color: string
): void {
    const diameter = Math.max(1, Math.round(shape.radius * 2));
    const tip = pencilTip(diameter, shape.roundness, shape.angle, color);
    if (!tip) return;
    const left = Math.floor(x - tip.width / 2 + 0.5);
    const top = Math.floor(y - tip.height / 2 + 0.5);
    target.drawImage(tip, left, top);
}

function pencilTip(
    diameter: number,
    roundness: number,
    angle: number,
    color: string
): OffscreenCanvas | null {
    const key = `${diameter}|${roundness}|${angle}|${color}`;
    const cached = pencilTips.get(key);
    if (cached) return cached;

    const canvas = new OffscreenCanvas(diameter, diameter);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const image = ctx.createImageData(diameter, diameter);
    const radius = diameter / 2;
    const minor = Math.max(0.5, radius * Math.min(1, Math.max(0.01, roundness / 100)));
    const cos = Math.cos((angle * Math.PI) / 180);
    const sin = Math.sin((angle * Math.PI) / 180);
    const { r, g, b } = hexToRgb(color);
    for (let row = 0; row < diameter; row++) {
        for (let column = 0; column < diameter; column++) {
            const dx = column + 0.5 - radius;
            const dy = row + 0.5 - radius;
            const along = dx * cos + dy * sin;
            const across = -dx * sin + dy * cos;
            const inside =
                diameter <= 2 || (along / radius) ** 2 + (across / minor) ** 2 <= 1 + 1e-9;
            if (!inside) continue;
            const i = (row * diameter + column) * 4;
            image.data[i] = r;
            image.data[i + 1] = g;
            image.data[i + 2] = b;
            image.data[i + 3] = 255;
        }
    }
    ctx.putImageData(image, 0, 0);

    if (pencilTips.size >= PENCIL_TIP_CACHE) {
        const oldest = pencilTips.keys().next().value;
        if (oldest !== undefined) pencilTips.delete(oldest);
    }
    pencilTips.set(key, canvas);
    return canvas;
}
