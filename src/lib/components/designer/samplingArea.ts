import type { PngBytes } from '#lib/types/designer.js';
import { encodePng } from './png';

/**
 * Sampling area for content-aware fill: a document-sized canvas where white is allowed and
 * transparent is not. It is a marking, not a layer, so history, compositing and saving ignore it.
 */

const TINT = '#3ddc84';
const TINT_ALPHA = 0.35;

/** Redraws the tint inside a rectangle, rendering from the mask so overlapping dabs do not band. */
export function paintSamplingTint(
    ctx: CanvasRenderingContext2D,
    area: OffscreenCanvas | null,
    x: number,
    y: number,
    width: number,
    height: number
): void {
    ctx.clearRect(x, y, width, height);
    if (!area) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    // `source-in` keeps the existing alpha, so `globalAlpha = 1` avoids applying it twice.
    ctx.globalAlpha = TINT_ALPHA;
    ctx.drawImage(area, x, y, width, height, x, y, width, height);
    ctx.globalCompositeOperation = 'source-in';
    ctx.globalAlpha = 1;
    ctx.fillStyle = TINT;
    ctx.fillRect(x, y, width, height);
    ctx.restore();
}

/** Opaque grayscale backend mask, white where sources are allowed; same format as the fill mask. */
export async function samplingAreaMask(area: OffscreenCanvas): Promise<PngBytes> {
    const canvas = new OffscreenCanvas(area.width, area.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to build the sampling mask');

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, area.width, area.height);
    ctx.drawImage(area, 0, 0);
    return encodePng(canvas);
}
