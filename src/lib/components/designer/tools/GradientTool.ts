import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { selectionBounds } from '../selection';
import { renderGradient, type GradientColor, type GradientSpec } from '../gradientFill';
import { snapToAngle } from '../pointerInput';

/**
 * Gradient fill into the active layer or its mask. The preview uses the canvas gradient; the
 * result is computed per pixel with dithering (`renderGradient`) to avoid banding.
 */
export class GradientTool extends BaseTool {
    readonly type: ToolType = 'gradient';

    /** A drag shorter than this is a stray click, not a gradient. */
    private static readonly MIN_DRAG = 2;

    private gradientStart: Point | null = null;
    private gradientEnd: Point | null = null;

    protected get paintsOnMask(): boolean {
        return true;
    }

    protected strokeMaskLevel(): null {
        return null;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (!this.beginStroke(point, ctx)) return;
        this.gradientStart = point;
        this.gradientEnd = point;
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        const start = this.gradientStart;
        if (!start) return;
        this.gradientEnd = event.shiftKey ? snapToAngle(start, point) : point;
        this.paintPreview(ctx);
        ctx.repaintChrome();
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        this.apply(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.gradientStart) this.cancel(ctx);
        super.onDeactivate(ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (event.key !== 'Escape' || !this.gradientStart) return false;
        this.cancel(ctx);
        return true;
    }

    private cancel(ctx: ToolContext): void {
        this.gradientStart = null;
        this.gradientEnd = null;
        this.abandonStroke(ctx);
        this.store.endDrawing();
        this.clearOverlay(ctx);
        ctx.repaintChrome();
    }

    private spec(): GradientSpec | null {
        const start = this.gradientStart;
        const end = this.gradientEnd;
        if (!start || !end) return null;
        const onMask = this.strokeSurface !== 'image';
        const color = (hex: string): GradientColor => {
            const { r, g, b } = hexToRgb(hex);
            if (!onMask) return { r, g, b, a: 1 };
            return { r: 255, g: 255, b: 255, a: (r * 299 + g * 587 + b * 114) / 1000 / 255 };
        };
        const { foregroundColor, backgroundColor } = this.store.state;
        let from = color(foregroundColor);
        let to = this.options.gradientTransparent ? { ...from, a: 0 } : color(backgroundColor);
        if (this.options.gradientReverse) [from, to] = [to, from];
        return { kind: this.options.gradientType, start, end, from, to };
    }

    /**
     * Area the gradient may touch: the selection or the whole document. A quick mask is filled
     * entirely since it is the selection.
     */
    private area(ctx: ToolContext) {
        const selection = this.strokeSurface === 'quickMask' ? null : this.store.state.selection;
        return selectionBounds(selection, ctx.canvasWidth, ctx.canvasHeight);
    }

    private paintPreview(ctx: ToolContext): void {
        const spec = this.spec();
        if (!spec) return;
        const overlay = ctx.overlayCtx;
        const area = this.area(ctx);
        overlay.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        overlay.fillStyle = canvasGradient(overlay, spec);
        overlay.fillRect(area.x, area.y, area.width, area.height);
        this.damage(area.x, area.y, area.width, area.height);
    }

    drawChrome(ctx: ToolContext): void {
        const start = this.gradientStart;
        const end = this.gradientEnd;
        if (!start || !end) return;

        const { chromeCtx } = ctx;
        const zoom = Math.max(0.01, this.store.state.zoom);
        chromeCtx.save();
        chromeCtx.beginPath();
        chromeCtx.moveTo(start.x, start.y);
        chromeCtx.lineTo(end.x, end.y);
        chromeCtx.lineWidth = 3 / zoom;
        chromeCtx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
        chromeCtx.stroke();
        chromeCtx.lineWidth = 1 / zoom;
        chromeCtx.strokeStyle = '#ffffff';
        chromeCtx.stroke();
        for (const at of [start, end]) {
            chromeCtx.beginPath();
            chromeCtx.arc(at.x, at.y, 3.5 / zoom, 0, Math.PI * 2);
            chromeCtx.fillStyle = '#ffffff';
            chromeCtx.fill();
            chromeCtx.lineWidth = 1 / zoom;
            chromeCtx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
            chromeCtx.stroke();
        }
        chromeCtx.restore();
    }

    private apply(ctx: ToolContext): void {
        const spec = this.spec();
        if (!spec) return;
        const { start, end } = spec;
        if (Math.hypot(end.x - start.x, end.y - start.y) < GradientTool.MIN_DRAG) {
            this.cancel(ctx);
            return;
        }

        const area = this.area(ctx);
        const overlay = ctx.overlayCtx;
        if (area.width > 0 && area.height > 0) {
            const image = overlay.createImageData(area.width, area.height);
            renderGradient(image, area, spec);
            overlay.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
            overlay.putImageData(image, area.x, area.y);
            this.damage(area.x, area.y, area.width, area.height);
        }
        this.gradientStart = null;
        this.gradientEnd = null;
        ctx.repaintChrome();
        this.commitStroke(ctx, 'gradient');
    }
}

function rgba(color: GradientColor): string {
    return `rgba(${color.r},${color.g},${color.b},${color.a})`;
}

/** The same gradient via canvas, for the preview while dragging. */
function canvasGradient(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    spec: GradientSpec
): CanvasGradient {
    const { start, end, from, to } = spec;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    let gradient: CanvasGradient;
    switch (spec.kind) {
        case 'radial':
            gradient = target.createRadialGradient(
                start.x,
                start.y,
                0,
                start.x,
                start.y,
                Math.hypot(dx, dy)
            );
            break;
        case 'angle':
            gradient = target.createConicGradient(Math.atan2(dy, dx), start.x, start.y);
            break;
        case 'reflected':
            gradient = target.createLinearGradient(start.x - dx, start.y - dy, end.x, end.y);
            gradient.addColorStop(0, rgba(to));
            gradient.addColorStop(0.5, rgba(from));
            gradient.addColorStop(1, rgba(to));
            return gradient;
        default:
            gradient = target.createLinearGradient(start.x, start.y, end.x, end.y);
    }
    gradient.addColorStop(0, rgba(from));
    gradient.addColorStop(1, rgba(to));
    return gradient;
}
