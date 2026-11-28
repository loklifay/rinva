import type { PixelRect } from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';
import type { PixelImage } from './filters';
import { MAX_PATTERN_SIDE, flattenRegion } from './patterns';

/**
 * Image brush tip: a grayscale mask, as with Define Brush in Photoshop. Black applies paint
 * fully, white and transparent apply none, gray applies it partially.
 */
export interface BrushTip {
    width: number;
    height: number;
    /** Row-major coverage per pixel, 0…255. */
    coverage: Uint8ClampedArray;
}

export type BrushTipId = `tip:${string}`;

/** Largest tip side; the same limit as for pattern tiles, for the same reason. */
export const MAX_TIP_SIDE = MAX_PATTERN_SIDE;

const tips = new Map<BrushTipId, BrushTip>();

export function isBrushTipId(value: unknown): value is BrushTipId {
    return typeof value === 'string' && value.startsWith('tip:') && value.length > 'tip:'.length;
}

export function newBrushTipId(): BrushTipId {
    return `tip:${crypto.randomUUID()}`;
}

export function isBrushTip(tip: BrushTip): boolean {
    const side = (value: number) =>
        Number.isSafeInteger(value) && value >= 1 && value <= MAX_TIP_SIDE;
    return side(tip.width) && side(tip.height) && tip.coverage.length === tip.width * tip.height;
}

export function registerBrushTip(id: BrushTipId, tip: BrushTip): boolean {
    if (!isBrushTipId(id) || !isBrushTip(tip)) return false;
    tips.set(id, tip);
    return true;
}

export function brushTip(id: string | null | undefined): BrushTip | undefined {
    return isBrushTipId(id) ? tips.get(id) : undefined;
}

/**
 * Tip from an image rectangle: coverage is the darkness of the pixel composited over white, so
 * half-transparent black gives half paint and transparent gives none.
 */
export function tipFromPixels(image: PixelImage, rect: PixelRect): BrushTip | null {
    const flat = flattenRegion(image, rect, MAX_TIP_SIDE);
    if (!flat) return null;
    const coverage = new Uint8ClampedArray(flat.width * flat.height);
    for (let i = 0; i < coverage.length; i++) {
        const o = i * 4;
        const luminance =
            (flat.data[o] * 299 + flat.data[o + 1] * 587 + flat.data[o + 2] * 114) / 1000;
        coverage[i] = Math.round(255 - luminance);
    }
    return { width: flat.width, height: flat.height, coverage };
}

/** Tip as RGBA: gray coverage becomes alpha, with a single colour throughout. */
export function tipToImage(tip: BrushTip, color: { r: number; g: number; b: number }): PixelImage {
    const data = new Uint8ClampedArray(tip.coverage.length * 4);
    for (let i = 0; i < tip.coverage.length; i++) {
        const o = i * 4;
        data[o] = color.r;
        data[o + 1] = color.g;
        data[o + 2] = color.b;
        data[o + 3] = tip.coverage[i];
    }
    return { data, width: tip.width, height: tip.height };
}

/** Inverse of [`tipToImage`]: coverage from alpha. */
export function tipFromImage(image: PixelImage): BrushTip {
    const coverage = new Uint8ClampedArray(image.width * image.height);
    for (let i = 0; i < coverage.length; i++) coverage[i] = image.data[i * 4 + 3];
    return { width: image.width, height: image.height, coverage };
}

/** Number of coloured tips kept ready; the colour rarely changes. */
const COLORED_CACHE = 16;

const colored = new Map<string, OffscreenCanvas>();

function coloredTip(id: BrushTipId, tip: BrushTip, color: string): OffscreenCanvas | null {
    const key = `${id}|${color}`;
    const cached = colored.get(key);
    if (cached) return cached;
    const canvas = new OffscreenCanvas(tip.width, tip.height);
    const context = canvas.getContext('2d');
    if (!context) return null;
    const image = context.createImageData(tip.width, tip.height);
    image.data.set(tipToImage(tip, hexToRgb(color)).data);
    context.putImageData(image, 0, 0);
    if (colored.size >= COLORED_CACHE) {
        const oldest = colored.keys().next().value;
        if (oldest !== undefined) colored.delete(oldest);
    }
    colored.set(key, canvas);
    return canvas;
}

/**
 * A single image tip: the longer image side is the brush diameter. Rotation and squashing
 * match `stampDab`.
 */
export function stampTip(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    shape: { radius: number; roundness: number; angle: number },
    id: BrushTipId,
    tip: BrushTip,
    color: string
): void {
    if (shape.radius <= 0) return;
    const image = coloredTip(id, tip, color);
    if (!image) return;
    const scale = (shape.radius * 2) / Math.max(tip.width, tip.height);
    const width = tip.width * scale;
    const height = tip.height * scale;
    target.save();
    target.translate(x, y);
    target.rotate((shape.angle * Math.PI) / 180);
    target.scale(1, Math.max(0.01, Math.min(1, shape.roundness / 100)));
    target.drawImage(image, -width / 2, -height / 2, width, height);
    target.restore();
}
