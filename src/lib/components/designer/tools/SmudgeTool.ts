import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import type { SensorSample } from '../brushDynamics';
import type { ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { PixelBrushTool } from './PixelBrushTool';

/** Smudge: drags the color picked up at stroke start and blends it into what it passes over. */
export class SmudgeTool extends PixelBrushTool {
    readonly type: ToolType = 'smudge';

    /** Paint on the finger: RGBA of every pixel in the brush circle. */
    private carried: Float32Array | null = null;
    private carriedSize = 0;
    /** Radius of the picked-up paint; pen pressure changes the brush radius but not this grid. */
    private carriedRadius = 0;

    protected historyAction(): string {
        return 'smudge';
    }

    protected dabSpacing(sample: SensorSample): number {
        return Math.max(1, this.brushRadius(sample) * 0.2);
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (!this.beginPixelStroke(point, ctx)) return;
        this.pickUp(point, ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.forEachBrushStep(point, (at) => {
            this.smear(at, Math.max(1, this.brushRadius(at)), ctx);
            this.pickUp(at, ctx);
        });
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.commitPixelStroke(ctx, 'smudge');
        this.carried = null;
    }

    onDeactivate(ctx: ToolContext): void {
        this.carried = null;
        super.onDeactivate(ctx);
    }

    private pickUp(point: BrushPoint, ctx: ToolContext): void {
        const radius = Math.max(1, this.brushRadius(point));
        const size = Math.ceil(radius * 2) + 1;
        this.carriedRadius = radius;
        if (!this.carried || this.carriedSize !== size) {
            this.carried = new Float32Array(size * size * 4);
            this.carriedSize = size;
        }
        const carried = this.carried;
        carried.fill(0);

        this.paintRegion(ctx, point, radius, (region, originX, originY) => {
            const data = region.data;
            const cx = point.x - originX;
            const cy = point.y - originY;
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    const sx = Math.round(cx - radius + x);
                    const sy = Math.round(cy - radius + y);
                    if (sx < 0 || sx >= region.width || sy < 0 || sy >= region.height) continue;
                    const src = (sy * region.width + sx) * 4;
                    const dst = (y * size + x) * 4;
                    carried[dst] = data[src];
                    carried[dst + 1] = data[src + 1];
                    carried[dst + 2] = data[src + 2];
                    carried[dst + 3] = data[src + 3];
                }
            }
        });
    }

    private smear(center: Dab, radius: number, ctx: ToolContext): void {
        const carried = this.carried;
        if (!carried) return;
        const size = this.carriedSize;
        const strength = Math.min(0.95, this.dabOpacity(center)) * this.dabFlow(center);

        this.paintRegion(ctx, center, radius, (region, originX, originY) => {
            const data = region.data;
            const cx = center.x - originX;
            const cy = center.y - originY;

            for (let y = 0; y < region.height; y++) {
                for (let x = 0; x < region.width; x++) {
                    const dx = x - cx;
                    const dy = y - cy;
                    const weight = this.falloff(dx, dy, radius) * strength;
                    if (weight <= 0) continue;

                    const px = Math.round(dx + this.carriedRadius);
                    const py = Math.round(dy + this.carriedRadius);
                    if (px < 0 || px >= size || py < 0 || py >= size) continue;

                    const src = (py * size + px) * 4;
                    const dst = (y * region.width + x) * 4;
                    const alphaBefore = data[dst + 3];
                    const alphaCarried = carried[src + 3];
                    const alpha = alphaBefore + (alphaCarried - alphaBefore) * weight;
                    if (alpha <= 0) {
                        data[dst + 3] = 0;
                        continue;
                    }
                    for (let c = 0; c < 3; c++) {
                        const before = data[dst + c] * alphaBefore;
                        const mixed = before + (carried[src + c] * alphaCarried - before) * weight;
                        data[dst + c] = Math.round(mixed / alpha);
                    }
                    data[dst + 3] = Math.round(alpha);
                }
            }
        });
    }
}
