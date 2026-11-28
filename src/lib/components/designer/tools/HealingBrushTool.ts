import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import type { SensorSample } from '../brushDynamics';
import type { ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { drawPatch, meanAround, SOURCE_MARGIN, type StrokePixels } from './patchTransfer';
import { SampledStrokeTool } from './SampledStrokeTool';

/**
 * Patch distance from the brush in brush radii, plus [`SOURCE_MARGIN`], so a small brush does not
 * sample the area it covers.
 */
const SOURCE_DISTANCE = 2.2;

/** Candidate sample directions; the one closest in color to the surroundings wins. */
const DIRECTIONS: Point[] = [
    { x: 1, y: 0 },
    { x: -1, y: 0 },
    { x: 0, y: 1 },
    { x: 0, y: -1 },
    { x: 0.7, y: 0.7 },
    { x: -0.7, y: 0.7 },
    { x: 0.7, y: -0.7 },
    { x: -0.7, y: -0.7 }
];

/**
 * Spot healing brush: replaces the stroke with a nearby image patch color-matched to the
 * surroundings, keeping texture that a ring average would lose.
 */
export class HealingBrushTool extends SampledStrokeTool {
    readonly type: ToolType = 'healing-brush';
    protected readonly historyAction = 'healingBrush';

    getCursor(): string {
        return 'none';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        this.startSampledStroke(point, ctx);
    }

    protected dabSpacing(sample: SensorSample): number {
        return Math.max(1, this.brushRadius(sample) * 0.5);
    }

    protected stampAt(point: Dab, pixels: StrokePixels, ctx: ToolContext): void {
        const sample = pixels.layer;
        const radius = Math.floor(this.brushRadius(point));
        if (radius < 1) return;

        const px = Math.round(point.x);
        const py = Math.round(point.y);
        const around = meanAround(sample, px, py, radius, radius + 3);
        if (!around) return;

        let best: Point | null = null;
        let bestMean: [number, number, number] | null = null;
        let bestDistance = Infinity;
        const away = radius * SOURCE_DISTANCE + SOURCE_MARGIN;
        for (const dir of DIRECTIONS) {
            const sx = Math.round(px + dir.x * away);
            const sy = Math.round(py + dir.y * away);
            const mean = meanAround(sample, sx, sy, 0, radius);
            if (!mean) continue;

            const distance =
                Math.abs(mean[0] - around[0]) +
                Math.abs(mean[1] - around[1]) +
                Math.abs(mean[2] - around[2]);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = { x: sx, y: sy };
                bestMean = mean;
            }
        }
        if (!best || !bestMean) return;

        this.damage(px - radius, py - radius, radius * 2 + 1, radius * 2 + 1);
        drawPatch(ctx.overlayCtx, {
            pixels,
            source: best,
            target: { x: px, y: py },
            radius,
            hardness: 0.55,
            opacity: this.dabAlpha(point),
            shift: [around[0] - bestMean[0], around[1] - bestMean[1], around[2] - bestMean[2]]
        });
    }
}
