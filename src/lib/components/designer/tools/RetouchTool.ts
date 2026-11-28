import type { BrushPoint, DodgeBurnRange, ToolType } from '#lib/types/designer.js';
import type { ToolContext } from './BaseTool';
import { DabStrokeTool } from './PixelBrushTool';
import { clampChannel, rec601Luma } from '../colorMath';

/** Fully transparent pixels are skipped to avoid a whitish film over empty areas. */
export class RetouchTool extends DabStrokeTool {
    readonly type: ToolType;

    constructor(toolType: 'blur' | 'sharpen' | 'dodge' | 'burn') {
        super();
        this.type = toolType;
    }

    protected historyAction(): string {
        return this.type;
    }

    protected applyDab(point: BrushPoint, ctx: ToolContext): void {
        const radius = Math.max(1, this.brushRadius(point));
        if (this.type === 'blur' || this.type === 'sharpen') {
            this.applyConvolution(point, radius, ctx);
        } else {
            this.applyExposure(point, radius, ctx);
        }
    }

    private applyConvolution(point: BrushPoint, radius: number, ctx: ToolContext): void {
        const window = Math.max(1, Math.round(radius / (this.type === 'blur' ? 5 : 7)));
        const strength = this.dabOpacity(point) * this.dabFlow(point);
        const sharpenAmount = 0.8;

        const blur = this.type === 'blur';

        this.paintDabPixels(
            ctx,
            point,
            radius,
            (region) => {
                const blurred = boxBlur(region, window);
                const data = region.data;
                return (i, falloff) => {
                    const weight = falloff * strength;
                    for (let c = 0; c < 3; c++) {
                        const original = data[i + c];
                        const target = blur
                            ? blurred[i + c]
                            : original + sharpenAmount * (original - blurred[i + c]);
                        data[i + c] = clampChannel(original + (target - original) * weight);
                    }
                };
            },
            window * 2
        );
    }

    private applyExposure(point: BrushPoint, radius: number, ctx: ToolContext): void {
        const exposure = this.options.exposure / 100;
        const strength = exposure * this.dabOpacity(point) * 0.25 * this.dabFlow(point);
        const range = this.options.dodgeBurnRange;
        const lighten = this.type === 'dodge';

        this.paintDabPixels(ctx, point, radius, (region) => {
            const data = region.data;
            return (i, falloff) => {
                const luma = rec601Luma(data[i], data[i + 1], data[i + 2]) / 255;
                const k = falloff * strength * rangeWeight(range, luma);
                if (k <= 0) return;

                for (let c = 0; c < 3; c++) {
                    const value = data[i + c];
                    data[i + c] = clampChannel(
                        lighten ? value + (255 - value) * k : value * (1 - k)
                    );
                }
            };
        });
    }
}

function rangeWeight(range: DodgeBurnRange, luma: number): number {
    if (range === 'shadows') return Math.max(0, 1 - luma * 1.5);
    if (range === 'highlights') return Math.max(0, luma * 1.5 - 0.5);
    return 1 - Math.abs(luma * 2 - 1);
}

/** Alpha-weighted, since transparent pixels hold black that a plain mean pulls in as a halo. */
export function boxBlur(region: ImageData, radius: number): Uint8ClampedArray {
    const { width, height, data } = region;
    const pass = new Float32Array(width * height * 4);
    const output = new Uint8ClampedArray(data);
    const lastX = width - 1;
    const lastY = height - 1;

    for (let y = 0; y < height; y++) {
        const row = y * width;
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let dx = -radius; dx <= radius; dx++) {
            const i = (row + Math.min(lastX, Math.max(0, dx))) * 4;
            const weight = data[i + 3];
            r += data[i] * weight;
            g += data[i + 1] * weight;
            b += data[i + 2] * weight;
            a += weight;
        }
        for (let x = 0; x < width; x++) {
            const o = (row + x) * 4;
            pass[o] = r;
            pass[o + 1] = g;
            pass[o + 2] = b;
            pass[o + 3] = a;
            const entering = (row + Math.min(lastX, x + radius + 1)) * 4;
            const leaving = (row + Math.max(0, x - radius)) * 4;
            const enteringWeight = data[entering + 3];
            const leavingWeight = data[leaving + 3];
            r += data[entering] * enteringWeight - data[leaving] * leavingWeight;
            g += data[entering + 1] * enteringWeight - data[leaving + 1] * leavingWeight;
            b += data[entering + 2] * enteringWeight - data[leaving + 2] * leavingWeight;
            a += enteringWeight - leavingWeight;
        }
    }

    const stride = width * 4;
    const columns = new Float64Array(stride);
    for (let dy = -radius; dy <= radius; dy++) {
        const start = Math.min(lastY, Math.max(0, dy)) * stride;
        for (let k = 0; k < stride; k++) columns[k] += pass[start + k];
    }
    for (let y = 0; y < height; y++) {
        const start = y * stride;
        for (let c = 0; c < stride; c += 4) {
            const a = columns[c + 3];
            if (a === 0) continue;
            output[start + c] = columns[c] / a;
            output[start + c + 1] = columns[c + 1] / a;
            output[start + c + 2] = columns[c + 2] / a;
        }
        const entering = Math.min(lastY, y + radius + 1) * stride;
        const leaving = Math.max(0, y - radius) * stride;
        for (let k = 0; k < stride; k++) columns[k] += pass[entering + k] - pass[leaving + k];
    }

    return output;
}
