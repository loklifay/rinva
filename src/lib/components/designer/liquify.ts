import type { LiquifyMode, PixelRect } from '#lib/types/designer.js';
import type { PixelImage } from './filters';

/**
 * Displacement field over the layer's source snapshot: pixel `p` shows the source at `p + D(p)`.
 * Dabs edit the field, not pixels, so strokes do not accumulate resampling loss.
 */
export interface DisplacementField {
    width: number;
    height: number;
    dx: Float32Array;
    dy: Float32Array;
}

export interface LiquifyDab {
    /** Dab center in document coordinates. */
    x: number;
    y: number;
    radius: number;
    /** 0…1. */
    strength: number;
    mode: LiquifyMode;
    /** Brush movement since the previous dab; drives the push mode. */
    dragX: number;
    dragY: number;
}

/** Fraction of scale that bloat and pucker change per dab. */
const SCALE_RATE = 0.1;

export function createField(width: number, height: number): DisplacementField {
    return {
        width,
        height,
        dx: new Float32Array(width * height),
        dy: new Float32Array(width * height)
    };
}

/** Dab rectangle clipped to the frame; `null` if outside it. */
export function dabBounds(field: DisplacementField, dab: LiquifyDab): PixelRect | null {
    const left = Math.max(0, Math.floor(dab.x - dab.radius));
    const top = Math.max(0, Math.floor(dab.y - dab.radius));
    const right = Math.min(field.width, Math.ceil(dab.x + dab.radius));
    const bottom = Math.min(field.height, Math.ceil(dab.y + dab.radius));
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Smooth falloff with zero slope at the brush edge. */
function falloff(distance: number, radius: number): number {
    if (distance >= radius) return 0;
    const t = 1 - (distance / radius) ** 2;
    return t * t;
}

/** Bilinear field value at a fractional point; edges extend outward. */
function sampleField(values: Float32Array, width: number, height: number, x: number, y: number) {
    const cx = Math.min(width - 1, Math.max(0, x));
    const cy = Math.min(height - 1, Math.max(0, y));
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(width - 1, x0 + 1);
    const y1 = Math.min(height - 1, y0 + 1);
    const fx = cx - x0;
    const fy = cy - y0;
    const top = values[y0 * width + x0] * (1 - fx) + values[y0 * width + x1] * fx;
    const bottom = values[y1 * width + x0] * (1 - fx) + values[y1 * width + x1] * fx;
    return top * (1 - fy) + bottom * fy;
}

/**
 * Edits the field with one dab and returns the touched rectangle. Push, bloat and pucker compose
 * a new mapping `p → p'` as `D'(p) = (p' − p) + D(p')`, read from a padded copy of the field.
 */
export function applyDab(field: DisplacementField, dab: LiquifyDab): PixelRect | null {
    const rect = dabBounds(field, dab);
    if (!rect || dab.strength <= 0) return rect;
    const { width, height } = field;
    const pad = Math.ceil(Math.hypot(dab.dragX, dab.dragY)) + 2;
    const left = Math.max(0, rect.x - pad);
    const top = Math.max(0, rect.y - pad);
    const localWidth = Math.min(width, rect.x + rect.width + pad) - left;
    const localHeight = Math.min(height, rect.y + rect.height + pad) - top;
    const oldX = new Float32Array(localWidth * localHeight);
    const oldY = new Float32Array(localWidth * localHeight);
    for (let row = 0; row < localHeight; row++) {
        const from = (top + row) * width + left;
        oldX.set(field.dx.subarray(from, from + localWidth), row * localWidth);
        oldY.set(field.dy.subarray(from, from + localWidth), row * localWidth);
    }

    for (let y = rect.y; y < rect.y + rect.height; y++) {
        for (let x = rect.x; x < rect.x + rect.width; x++) {
            const offsetX = x + 0.5 - dab.x;
            const offsetY = y + 0.5 - dab.y;
            const weight = falloff(Math.hypot(offsetX, offsetY), dab.radius) * dab.strength;
            if (weight <= 0) continue;
            const index = y * width + x;
            const local = (y - top) * localWidth + (x - left);

            if (dab.mode === 'reconstruct') {
                field.dx[index] = oldX[local] * (1 - weight);
                field.dy[index] = oldY[local] * (1 - weight);
                continue;
            }

            let sourceX: number;
            let sourceY: number;
            if (dab.mode === 'push') {
                sourceX = x - weight * dab.dragX;
                sourceY = y - weight * dab.dragY;
            } else {
                const factor =
                    dab.mode === 'bloat' ? 1 - weight * SCALE_RATE : 1 + weight * SCALE_RATE;
                sourceX = x + offsetX * (factor - 1);
                sourceY = y + offsetY * (factor - 1);
            }
            const localX = sourceX - left;
            const localY = sourceY - top;
            field.dx[index] =
                sourceX - x + sampleField(oldX, localWidth, localHeight, localX, localY);
            field.dy[index] =
                sourceY - y + sampleField(oldY, localWidth, localHeight, localX, localY);
        }
    }
    return rect;
}

/** Renders the rectangle through the field, sampling bilinearly in premultiplied alpha. */
export function renderField(
    source: PixelImage,
    field: DisplacementField,
    rect: PixelRect,
    target: Uint8ClampedArray
): void {
    const { width, height, data } = source;
    for (let y = 0; y < rect.height; y++) {
        for (let x = 0; x < rect.width; x++) {
            const docX = rect.x + x;
            const docY = rect.y + y;
            const index = docY * field.width + docX;
            const sx = Math.min(width - 1, Math.max(0, docX + field.dx[index]));
            const sy = Math.min(height - 1, Math.max(0, docY + field.dy[index]));
            const x0 = Math.floor(sx);
            const y0 = Math.floor(sy);
            const x1 = Math.min(width - 1, x0 + 1);
            const y1 = Math.min(height - 1, y0 + 1);
            const fx = sx - x0;
            const fy = sy - y0;
            let red = 0;
            let green = 0;
            let blue = 0;
            let alpha = 0;
            const add = (at: number, weight: number) => {
                const covered = data[at + 3] * weight;
                red += data[at] * covered;
                green += data[at + 1] * covered;
                blue += data[at + 2] * covered;
                alpha += covered;
            };
            add((y0 * width + x0) * 4, (1 - fx) * (1 - fy));
            add((y0 * width + x1) * 4, fx * (1 - fy));
            add((y1 * width + x0) * 4, (1 - fx) * fy);
            add((y1 * width + x1) * 4, fx * fy);
            const out = (y * rect.width + x) * 4;
            target[out] = alpha > 0 ? red / alpha : 0;
            target[out + 1] = alpha > 0 ? green / alpha : 0;
            target[out + 2] = alpha > 0 ? blue / alpha : 0;
            target[out + 3] = alpha;
        }
    }
}
