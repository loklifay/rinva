import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import type { ToolContext } from './BaseTool';
import { hslToRgb01, rgbToHsl01 } from '#lib/services/color.js';
import { DabStrokeTool } from './PixelBrushTool';

/** Sponge: saturates or desaturates what a round brush passes over. */
export class SpongeTool extends DabStrokeTool {
    readonly type: ToolType = 'sponge';

    protected historyAction(): string {
        return 'sponge';
    }

    protected applyDab(point: BrushPoint, ctx: ToolContext): void {
        const radius = Math.max(1, this.brushRadius(point));
        const saturate = this.options.spongeMode === 'saturate';
        const power = this.dabAlpha(point) * this.dabOpacity(point) * 0.5;
        if (power <= 0) return;

        this.paintDabPixels(ctx, point, radius, (region) => {
            const data = region.data;
            return (i, falloff) => {
                const [h, s, l] = rgbToHsl01(data[i], data[i + 1], data[i + 2]);
                const shift = s * power * falloff;
                const next = saturate ? Math.min(1, s + shift) : Math.max(0, s - shift);
                const [r, g, b] = hslToRgb01(h, next, l);
                data[i] = Math.round(r * 255);
                data[i + 1] = Math.round(g * 255);
                data[i + 2] = Math.round(b * 255);
            };
        });
    }
}
