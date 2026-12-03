import type { Layer, PixelRect } from '#lib/types/designer.js';
import { registerScratch } from './scratchBuffers';

/** Mask density and feather; they never touch mask pixels and apply to a copy at compositing. */

export const MASK_DENSITY_MAX = 100;
export const MASK_FEATHER_MAX = 1000;

type MaskFields = Pick<Layer, 'maskDensity' | 'maskFeather'>;

/** Mask panel commands that go through the canvas because they read or change pixels. */
export type MaskOp = 'invert' | 'apply' | 'select' | 'colorRange';

export function maskDensity(layer: MaskFields): number {
    return layer.maskDensity ?? MASK_DENSITY_MAX;
}

export function maskFeather(layer: MaskFields): number {
    return layer.maskFeather ?? 0;
}

export function refinesMask(layer: MaskFields): boolean {
    return maskDensity(layer) < MASK_DENSITY_MAX || maskFeather(layer) > 0;
}

/** Clamps density and feather to their ranges; non-numbers become the defaults. */
export function normalizeMaskProperties(
    density: unknown,
    feather: unknown
): { maskDensity: number; maskFeather: number } {
    const clamp = (value: unknown, max: number, fallback: number) =>
        typeof value === 'number' && Number.isFinite(value)
            ? Math.min(max, Math.max(0, value))
            : fallback;
    return {
        maskDensity: Math.round(clamp(density, MASK_DENSITY_MAX, MASK_DENSITY_MAX)),
        maskFeather: Math.round(clamp(feather, MASK_FEATHER_MAX, 0) * 10) / 10
    };
}

function boxRadius(feather: number, scale: number): number {
    return Math.max(0, Math.round(feather * scale));
}

/** Document pixels the feather reads past a region: two box passes reach two radii, plus one. */
export function maskFeatherReach(feather: number): number {
    return feather > 0 ? 2 * Math.ceil(feather) + 1 : 0;
}

/** Largest feather reach among visible layers with an enabled mask. */
export function maskReach(layers: readonly Layer[]): number {
    let reach = 0;
    for (const layer of layers) {
        if (!layer.visible || !layer.mask || !layer.maskEnabled) continue;
        reach = Math.max(reach, maskFeatherReach(maskFeather(layer)));
    }
    return reach;
}

/**
 * Feathered coverage with density `1 − d·(1 − c)` for the `inner` rectangle of the region.
 * Integer box sums are divided once, so a partial rebuild matches a full one bit for bit.
 * Exact only for `inner` pixels two radii from the region edge; beyond it the edge pixel repeats.
 */
export function refineCoverage(
    coverage: Uint8Array,
    width: number,
    height: number,
    inner: PixelRect,
    radius: number,
    density: number
): Uint8Array {
    const out = new Uint8Array(inner.width * inner.height);
    const strength = Math.min(1, Math.max(0, density / MASK_DENSITY_MAX));
    const level = (value: number) => Math.round(255 - strength * (255 - value));

    const r = Math.max(0, Math.round(radius));
    if (r === 0) {
        for (let y = 0; y < inner.height; y++) {
            const from = (inner.y + y) * width + inner.x;
            for (let x = 0; x < inner.width; x++) {
                out[y * inner.width + x] = level(coverage[from + x]);
            }
        }
        return out;
    }

    const span = 2 * r + 1;
    const divisor = span ** 4;
    const clampX = (x: number) => (x < 0 ? 0 : x >= width ? width - 1 : x);
    const clampY = (y: number) => (y < 0 ? 0 : y >= height ? height - 1 : y);

    const horizontal = new Uint32Array(width * height);
    const row = new Float64Array(width);
    for (let y = 0; y < height; y++) {
        const base = y * width;
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += coverage[base + clampX(k)];
        for (let x = 0; x < width; x++) {
            row[x] = sum;
            sum += coverage[base + clampX(x + r + 1)] - coverage[base + clampX(x - r)];
        }
        sum = 0;
        for (let k = -r; k <= r; k++) sum += row[clampX(k)];
        for (let x = 0; x < width; x++) {
            horizontal[base + x] = sum;
            sum += row[clampX(x + r + 1)] - row[clampX(x - r)];
        }
    }

    const column = new Float64Array(height);
    for (let x = 0; x < inner.width; x++) {
        const at = inner.x + x;
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += horizontal[clampY(k) * width + at];
        for (let y = 0; y < height; y++) {
            column[y] = sum;
            sum +=
                horizontal[clampY(y + r + 1) * width + at] - horizontal[clampY(y - r) * width + at];
        }
        sum = 0;
        for (let k = -r; k <= r; k++) sum += column[clampY(inner.y + k)];
        for (let y = 0; y < inner.height; y++) {
            out[y * inner.width + x] = level(sum / divisor);
            const rowAt = inner.y + y;
            sum += column[clampY(rowAt + r + 1)] - column[clampY(rowAt - r)];
        }
    }
    return out;
}

/** Mask ready for compositing; `key` signs its inputs, `null` means valid for the last area. */
export interface RefinedMask {
    canvas: OffscreenCanvas;
    key: string | null;
}

let readBuffer: OffscreenCanvas | null = null;
registerScratch(() => (readBuffer = null));

function readCoverage(raw: CanvasImageSource, region: PixelRect): Uint8Array | null {
    if (!readBuffer || readBuffer.width < region.width || readBuffer.height < region.height) {
        readBuffer = new OffscreenCanvas(
            Math.max(region.width, readBuffer?.width ?? 0),
            Math.max(region.height, readBuffer?.height ?? 0)
        );
    }
    const ctx = readBuffer.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, region.width, region.height);
    ctx.drawImage(raw, -region.x, -region.y);
    const pixels = ctx.getImageData(0, 0, region.width, region.height).data;
    const coverage = new Uint8Array(region.width * region.height);
    for (let i = 0; i < coverage.length; i++) coverage[i] = pixels[i * 4 + 3];
    return coverage;
}

/**
 * Mask of `layer` with density and feather for `area` of a `width × height` target; `scale` is
 * target pixels per document pixel. Without a key only `area` is computed.
 */
export function refineLayerMask(
    raw: CanvasImageSource,
    layer: MaskFields,
    area: PixelRect,
    width: number,
    height: number,
    scale: number,
    entry: RefinedMask | undefined,
    key: string | null
): RefinedMask | null {
    let target = entry;
    if (!target || target.canvas.width !== width || target.canvas.height !== height) {
        target = { canvas: new OffscreenCanvas(width, height), key: null };
    }
    if (key !== null && target.key === key) return target;

    const rect = key !== null ? { x: 0, y: 0, width, height } : area;
    const radius = boxRadius(maskFeather(layer), scale);
    const left = Math.max(0, rect.x - 2 * radius);
    const top = Math.max(0, rect.y - 2 * radius);
    const right = Math.min(width, rect.x + rect.width + 2 * radius);
    const bottom = Math.min(height, rect.y + rect.height + 2 * radius);
    const region = { x: left, y: top, width: right - left, height: bottom - top };
    if (region.width <= 0 || region.height <= 0 || rect.width <= 0 || rect.height <= 0) {
        return target;
    }

    const coverage = readCoverage(raw, region);
    const ctx = target.canvas.getContext('2d');
    if (!coverage || !ctx) return null;
    const refined = refineCoverage(
        coverage,
        region.width,
        region.height,
        { x: rect.x - left, y: rect.y - top, width: rect.width, height: rect.height },
        radius,
        maskDensity(layer)
    );
    const image = ctx.createImageData(rect.width, rect.height);
    for (let i = 0; i < refined.length; i++) {
        image.data[i * 4] = 255;
        image.data[i * 4 + 1] = 255;
        image.data[i * 4 + 2] = 255;
        image.data[i * 4 + 3] = refined[i];
    }
    ctx.putImageData(image, rect.x, rect.y);
    target.key = key;
    return target;
}

/** Whole mask as compositing sees it; used where the mask is baked (apply, select). */
export function effectiveLayerMask(
    layer: Layer,
    width: number,
    height: number
): OffscreenCanvas | null {
    if (!layer.mask) return null;
    if (!refinesMask(layer)) return layer.mask;
    const full = { x: 0, y: 0, width, height };
    return (
        refineLayerMask(layer.mask, layer, full, width, height, 1, undefined, '')?.canvas ?? null
    );
}
