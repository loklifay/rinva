import { INSIDE_THRESHOLD, blurMask, cloneMask, createMask } from './mask';
import type { SelectionMask } from '#lib/types/designer.js';

/**
 * Selection modification: expand, contract, border, smooth. Distances come from the exact
 * Felzenszwalb-Huttenlocher transform, which is linear time and yields circular structuring shapes.
 */

/** Squared distance from each pixel to the nearest pixel where `seed` is true. */
export function squaredDistance(
    seed: (index: number) => boolean,
    width: number,
    height: number
): Float64Array {
    const INF = 1e20;
    const grid = new Float64Array(width * height);
    for (let i = 0; i < grid.length; i++) grid[i] = seed(i) ? 0 : INF;

    const longest = Math.max(width, height);
    const line = new Float64Array(longest);
    const out = new Float64Array(longest);
    const hull = new Int32Array(longest);
    const breaks = new Float64Array(longest + 1);

    function transform(count: number): void {
        let k = 0;
        hull[0] = 0;
        breaks[0] = -INF;
        breaks[1] = INF;

        for (let q = 1; q < count; q++) {
            let cross =
                (line[q] + q * q - (line[hull[k]] + hull[k] * hull[k])) / (2 * q - 2 * hull[k]);
            while (k > 0 && cross <= breaks[k]) {
                k--;
                cross =
                    (line[q] + q * q - (line[hull[k]] + hull[k] * hull[k])) / (2 * q - 2 * hull[k]);
            }
            k++;
            hull[k] = q;
            breaks[k] = cross;
            breaks[k + 1] = INF;
        }

        k = 0;
        for (let q = 0; q < count; q++) {
            while (breaks[k + 1] < q) k++;
            const d = q - hull[k];
            out[q] = d * d + line[hull[k]];
        }
    }

    for (let x = 0; x < width; x++) {
        for (let y = 0; y < height; y++) line[y] = grid[y * width + x];
        transform(height);
        for (let y = 0; y < height; y++) grid[y * width + x] = out[y];
    }

    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) line[x] = grid[row + x];
        transform(width);
        for (let x = 0; x < width; x++) grid[row + x] = out[x];
    }

    return grid;
}

function isInside(mask: SelectionMask, index: number): boolean {
    return mask.data[index] >= INSIDE_THRESHOLD;
}

function fromPredicate(mask: SelectionMask, keep: (index: number) => boolean): SelectionMask {
    const out = createMask(mask.width, mask.height);
    for (let i = 0; i < out.data.length; i++) out.data[i] = keep(i) ? 255 : 0;
    return out;
}

export function expandMask(mask: SelectionMask, radius: number): SelectionMask {
    if (radius <= 0) return cloneMask(mask);
    const distance = squaredDistance((i) => isInside(mask, i), mask.width, mask.height);
    const limit = radius * radius;
    return fromPredicate(mask, (i) => distance[i] <= limit);
}

export function contractMask(mask: SelectionMask, radius: number): SelectionMask {
    if (radius <= 0) return cloneMask(mask);
    const distance = squaredDistance((i) => !isInside(mask, i), mask.width, mask.height);
    const limit = radius * radius;
    return fromPredicate(mask, (i) => isInside(mask, i) && distance[i] > limit);
}

/** Band of `width` along the selection edge, half inside and half outside. */
export function borderMask(mask: SelectionMask, width: number): SelectionMask {
    if (width <= 0) return createMask(mask.width, mask.height);
    const half = width / 2;
    const limit = half * half;
    const toInside = squaredDistance((i) => isInside(mask, i), mask.width, mask.height);
    const toOutside = squaredDistance((i) => !isInside(mask, i), mask.width, mask.height);
    return fromPredicate(mask, (i) =>
        isInside(mask, i) ? toOutside[i] <= limit : toInside[i] <= limit
    );
}

/** Blurs then thresholds: bumps and bays narrower than `radius` vanish and the edge stays hard. */
export function smoothMask(mask: SelectionMask, radius: number): SelectionMask {
    if (radius <= 0) return cloneMask(mask);
    const blurred = blurMask(mask, radius);
    return fromPredicate(mask, (i) => blurred.data[i] >= INSIDE_THRESHOLD);
}

export type SelectionModifyKind = 'expand' | 'contract' | 'border' | 'smooth';

export function modifyMask(
    mask: SelectionMask,
    kind: SelectionModifyKind,
    amount: number
): SelectionMask {
    switch (kind) {
        case 'expand':
            return expandMask(mask, amount);
        case 'contract':
            return contractMask(mask, amount);
        case 'border':
            return borderMask(mask, amount);
        case 'smooth':
            return smoothMask(mask, amount);
    }
}
