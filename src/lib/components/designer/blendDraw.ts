import { blendModeToComposite } from './blendCatalog';
import type { BlendMode, PixelRect } from '#lib/types/designer.js';
import { blendPixels, dissolvePixels, isCustomBlend, type DocumentOrigin } from './customBlend';
import { drawPlaced, type PlacedPixels } from './placedPixels';
import { registerScratch } from './scratchBuffers';

/** Canvas for the source pixels of a per-pixel mode, sized to the compositing area. */
let blendScratch: OffscreenCanvasRenderingContext2D | null = null;
registerScratch(() => (blendScratch = null));

function blendSource(
    content: PlacedPixels,
    area: PixelRect
): OffscreenCanvasRenderingContext2D | null {
    let ctx = blendScratch;
    if (!ctx || ctx.canvas.width !== area.width || ctx.canvas.height !== area.height) {
        ctx = new OffscreenCanvas(area.width, area.height).getContext('2d', {
            willReadFrequently: true
        });
        blendScratch = ctx;
    }
    if (!ctx) return null;
    ctx.clearRect(0, 0, area.width, area.height);
    ctx.drawImage(content.image, content.x - area.x, content.y - area.y);
    return ctx;
}

/**
 * Draws `content` onto the target with `mode` and an opacity in percent. `customBlend.ts` modes
 * are computed over `area` only; `origin` anchors Dissolve noise to the document.
 */
export function drawBlended(
    target: OffscreenCanvasRenderingContext2D,
    content: PlacedPixels,
    opacity: number,
    mode: BlendMode,
    area: PixelRect,
    origin: DocumentOrigin
): void {
    if (isCustomBlend(mode)) {
        const source = blendSource(content, area);
        if (!source) return;
        const below = target.getImageData(area.x, area.y, area.width, area.height);
        const above = source.getImageData(0, 0, area.width, area.height);
        if (mode === 'dissolve') {
            dissolvePixels(below.data, above.data, opacity / 100, area, origin);
        } else {
            blendPixels(below.data, above.data, mode, opacity / 100);
        }
        target.putImageData(below, area.x, area.y);
        return;
    }
    target.save();
    target.globalAlpha = opacity / 100;
    target.globalCompositeOperation = blendModeToComposite(mode);
    drawPlaced(target, content);
    target.restore();
}
