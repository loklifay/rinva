/** Image patch transfer under the brush, shared by the healing brush and patch tools. */
import type { LazyPixels } from './lazyPixels';
import { clampChannel } from '../colorMath';
import { registerScratch } from '../scratchBuffers';

export interface StrokePixels {
    /** Layer at stroke start; samples come from it and the edge is matched to it. */
    layer: LazyPixels;
    /**
     * Unfeathered content, a disc [`SOURCE_MARGIN`] wider than the dab: the Poisson boundary lies
     * beyond the soft edge. Not wider, as a square corner could touch the covered defect.
     */
    source: LazyPixels;
}

/** The soft edge fades out from the center pixel's corner; the problem ring reaches `r + 1.71`. */
export const SOURCE_MARGIN = 2;

export function meanAround(
    sample: LazyPixels,
    px: number,
    py: number,
    inner: number,
    outer: number
): [number, number, number] | null {
    const side = outer * 2 + 1;
    const data = sample.read(px - outer, py - outer, side, side).data;
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;

    const innerSquared = inner * inner;
    const outerSquared = outer * outer;

    for (let dy = -outer; dy <= outer; dy++) {
        for (let dx = -outer; dx <= outer; dx++) {
            const distanceSquared = dx * dx + dy * dy;
            if (distanceSquared < innerSquared || distanceSquared > outerSquared) continue;
            const i = ((dy + outer) * side + dx + outer) * 4;
            if (data[i + 3] === 0) continue;
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
            count++;
        }
    }

    return count === 0 ? null : [r / count, g / count, b / count];
}

export type ColorShift = [number, number, number];

/** Ring mean around the target minus disc mean under the source; `null` if either is empty. */
export function colorShift(
    layer: LazyPixels,
    source: { x: number; y: number },
    target: { x: number; y: number },
    radius: number
): ColorShift | null {
    const around = meanAround(layer, target.x, target.y, radius, radius + 3);
    const inside = meanAround(layer, source.x, source.y, 0, radius);
    if (!around || !inside) return null;
    return [around[0] - inside[0], around[1] - inside[1], around[2] - inside[2]];
}

export interface PatchTransfer {
    pixels: StrokePixels;
    /** Sample center in document pixels. */
    source: { x: number; y: number };
    target: { x: number; y: number };
    radius: number;
    /** Fraction of the radius within which the patch is opaque; 1 is a hard edge. */
    hardness: number;
    opacity: number;
    /** Preview only; [`healStroke`] matches finally. Differing shifts between dabs leave a step. */
    shift: ColorShift;
}

/** Shared by all stamps (hundreds per mouse move); recreated only when the radius changes. */
let patchCanvas: OffscreenCanvas | null = null;
let patchCanvasCtx: OffscreenCanvasRenderingContext2D | null = null;
registerScratch(() => {
    patchCanvas = null;
    patchCanvasCtx = null;
});

function patchSurface(box: number): OffscreenCanvasRenderingContext2D | null {
    if (!patchCanvas || patchCanvas.width !== box || patchCanvas.height !== box) {
        patchCanvas = new OffscreenCanvas(box, box);
        patchCanvasCtx = patchCanvas.getContext('2d');
    }
    return patchCanvasCtx;
}

/** Returns `false` if there was nothing to sample. */
export function drawPatch(overlay: CanvasRenderingContext2D, params: PatchTransfer): boolean {
    const { pixels, source, target, radius, hardness, opacity, shift: delta } = params;
    if (radius < 1) return false;

    const box = radius * 2 + 1;
    const patchCtx = patchSurface(box);
    if (!patchCtx) return false;
    // No clearing needed: `putImageData` below overwrites the whole canvas.

    const reach = radius + SOURCE_MARGIN;
    const side = reach * 2 + 1;
    const image = pixels.layer.read(source.x - reach, source.y - reach, side, side);
    const out = image.data;
    for (let o = 0; o < out.length; o += 4) {
        if (out[o + 3] === 0) continue;
        out[o] = clampChannel(out[o] + delta[0]);
        out[o + 1] = clampChannel(out[o + 1] + delta[1]);
        out[o + 2] = clampChannel(out[o + 2] + delta[2]);
    }

    const planeX = target.x - reach;
    const planeY = target.y - reach;
    const plane = pixels.source.read(planeX, planeY, side, side);
    const reachSquared = reach * reach;
    for (let dy = -reach; dy <= reach; dy++) {
        for (let dx = -reach; dx <= reach; dx++) {
            if (dx * dx + dy * dy > reachSquared) continue;
            const o = ((dy + reach) * side + dx + reach) * 4;
            plane.data.set(out.subarray(o, o + 4), o);
        }
    }
    pixels.source.write(plane, planeX, planeY);
    patchCtx.putImageData(image, -SOURCE_MARGIN, -SOURCE_MARGIN);

    patchCtx.globalCompositeOperation = 'destination-in';
    const fade = patchCtx.createRadialGradient(
        radius,
        radius,
        radius * Math.min(0.95, Math.max(0, hardness)),
        radius,
        radius,
        radius
    );
    fade.addColorStop(0, 'rgba(0,0,0,1)');
    fade.addColorStop(1, 'rgba(0,0,0,0)');
    patchCtx.fillStyle = fade;
    patchCtx.fillRect(0, 0, box, box);

    overlay.save();
    overlay.globalCompositeOperation = 'source-over';
    overlay.globalAlpha = opacity;
    overlay.drawImage(patchCtx.canvas, target.x - radius, target.y - radius);
    overlay.restore();
    return true;
}
