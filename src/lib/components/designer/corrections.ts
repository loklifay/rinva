import type { Layer, PixelRect } from '#lib/types/designer.js';
import { applyAdjustment, defaultAdjustment, isNeutral } from './adjustments';
import { dissolveReplace, type DocumentOrigin } from './customBlend';
import {
    normalizeAdjustment,
    type Adjustment,
    type AdjustmentKind,
    type StoredAdjustment
} from './adjustments/types';
import {
    DOCUMENT_FRAME,
    applyFilter,
    defaultFilter,
    filterReach,
    isFilterKind,
    isNeutralFilter,
    normalizeFilter,
    type Filter,
    type FilterFrame,
    type PixelImage
} from './filters';
import { styleReach } from './layerStyles';
import { maskReach } from './maskProperties';
import type { PatternCheck } from './patterns';
import { smartFilterReach } from './smartObjects';
import {
    applyFill,
    defaultFill,
    isFillKind,
    normalizeFill,
    type DocumentSize,
    type Fill
} from './fills';

/** What a pixel-less layer does to the composite below it; filters and fills are adjustments. */
export type Correction = Adjustment | Filter | Fill;
export type CorrectionKind = Correction['kind'];

/** A correction as stored in `project.json`. */
export type StoredCorrection = StoredAdjustment | Filter | Fill;

export function isFilter(correction: Correction): correction is Filter {
    return isFilterKind(correction.kind);
}

export function isFill(correction: Correction): correction is Fill {
    return isFillKind(correction.kind);
}

export function defaultCorrection(kind: CorrectionKind): Correction {
    if (isFilterKind(kind)) return defaultFilter(kind);
    if (isFillKind(kind)) return defaultFill(kind);
    return defaultAdjustment(kind);
}

export function isNeutralCorrection(correction: Correction): boolean {
    if (isFilter(correction)) return isNeutralFilter(correction);
    if (isFill(correction)) return false;
    return isNeutral(correction);
}

export function correctionLabelKey(kind: CorrectionKind): string {
    if (isFilterKind(kind)) return `designer.filters.kind.${kind}`;
    if (isFillKind(kind)) return `designer.fills.kind.${kind}`;
    return `designer.adjustments.kind.${kind as AdjustmentKind}`;
}

/**
 * Modifies pixels in place. `frame` is for filters and fills on a screen copy; `document` is for
 * gradient fills and vignettes, which align to the document. The buffer is the document by default.
 */
export function applyCorrection(
    image: PixelImage,
    correction: Correction,
    frame: FilterFrame = DOCUMENT_FRAME,
    document: DocumentSize = { width: image.width, height: image.height }
): void {
    if (isFilter(correction)) applyFilter(image, correction, frame, document);
    else if (isFill(correction)) applyFill(image, correction, frame, document);
    else applyAdjustment(image.data, correction);
}

/**
 * Document pixels a correction reads beyond a pixel; color corrections and fills are pointwise.
 * None reads global statistics when applied, so an area padded by this yields the full result.
 */
export function correctionReach(correction: Correction, scale = 1): number {
    return isFilter(correction) ? filterReach(correction, scale) : 0;
}

/**
 * Document pixels the composite reads beyond the area: mask feather, styles and visible filters,
 * smart filters included. The reaches add up because each stage reads the previous one's output.
 */
export function compositeReach(
    layers: Layer[],
    scale = 1,
    extra: Correction | null = null
): number {
    let reach = maskReach(layers) + styleReach(layers);
    for (const layer of layers) {
        if (!layer.visible) continue;
        if (layer.adjustment) reach += correctionReach(layer.adjustment, scale);
        reach += smartFilterReach(layer, scale);
    }
    if (extra) reach += correctionReach(extra, scale);
    return reach;
}

/** `accepts` as in [`normalizeFill`]. */
export function normalizeCorrection(stored: StoredCorrection, accepts?: PatternCheck): Correction {
    if (isFilterKind(stored.kind)) {
        return normalizeFilter(stored as Filter & Record<string, unknown>);
    }
    if (isFillKind(stored.kind)) {
        return normalizeFill(stored as Fill & Record<string, unknown>, accepts);
    }
    return normalizeAdjustment(stored as StoredAdjustment);
}

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Places a pixel-less layer's result onto its input. Normal mode replaces by coverage times
 * opacity (`w·new + (1−w)·old`) via erase then `lighter`; dissolve uses [`DissolvePlacement`].
 */
export function placeCorrection(
    base: Context2D,
    patch: OffscreenCanvasRenderingContext2D,
    coverage: CanvasImageSource[],
    opacity: number,
    composite: GlobalCompositeOperation | DissolvePlacement,
    scratch: () => OffscreenCanvasRenderingContext2D | null
): void {
    if (typeof composite === 'object') {
        dissolveCorrection(base, patch, coverage, opacity, composite, scratch);
        return;
    }
    const { width, height } = patch.canvas;
    patch.save();
    patch.globalCompositeOperation = 'destination-in';
    for (const mask of coverage) patch.drawImage(mask, 0, 0);
    patch.restore();

    if (composite !== 'source-over') {
        base.save();
        base.globalAlpha = opacity;
        base.globalCompositeOperation = composite;
        base.drawImage(patch.canvas, 0, 0);
        base.restore();
        return;
    }

    base.save();
    base.globalAlpha = opacity;
    base.globalCompositeOperation = 'destination-out';
    if (coverage.length === 0) {
        base.fillStyle = '#ffffff';
        base.fillRect(0, 0, width, height);
    } else {
        const weight = scratch();
        if (!weight) {
            base.restore();
            return;
        }
        weight.fillStyle = '#ffffff';
        weight.fillRect(0, 0, width, height);
        weight.globalCompositeOperation = 'destination-in';
        for (const mask of coverage) weight.drawImage(mask, 0, 0);
        weight.globalCompositeOperation = 'source-over';
        base.drawImage(weight.canvas, 0, 0);
    }
    base.globalCompositeOperation = 'lighter';
    base.drawImage(patch.canvas, 0, 0);
    base.restore();
}

/**
 * The recomputed `area` and the target's `origin` in the document. The noise is anchored to the
 * document, so partial and screen builds match a full one.
 */
export interface DissolvePlacement {
    area: PixelRect;
    origin: DocumentOrigin;
}

function dissolveCorrection(
    base: Context2D,
    patch: OffscreenCanvasRenderingContext2D,
    coverage: CanvasImageSource[],
    opacity: number,
    { area, origin }: DissolvePlacement,
    scratch: () => OffscreenCanvasRenderingContext2D | null
): void {
    if (area.width <= 0 || area.height <= 0) return;
    let weight: Uint8ClampedArray | null = null;
    if (coverage.length > 0) {
        const ctx = scratch();
        if (!ctx) return;
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(area.x, area.y, area.width, area.height);
        ctx.globalCompositeOperation = 'destination-in';
        for (const mask of coverage) ctx.drawImage(mask, 0, 0);
        ctx.restore();
        weight = ctx.getImageData(area.x, area.y, area.width, area.height).data;
    }
    const below = base.getImageData(area.x, area.y, area.width, area.height);
    const result = patch.getImageData(area.x, area.y, area.width, area.height);
    dissolveReplace(below.data, result.data, weight, opacity, area, origin);
    base.putImageData(below, area.x, area.y);
}

/**
 * Blends corrected pixels into the source by selection coverage in premultiplied alpha, matching
 * `replaceThroughSelection` on "Apply". The color of a fully transparent result is blended as is.
 */
export function blendByCoverage(
    source: Uint8ClampedArray,
    next: Uint8ClampedArray,
    coverage: Uint8Array
): void {
    for (let i = 0, p = 0; i < next.length; i += 4, p++) {
        const weight = coverage[p] / 255;
        const sourceAlpha = source[i + 3];
        const nextAlpha = next[i + 3];
        const alpha = sourceAlpha + (nextAlpha - sourceAlpha) * weight;
        for (let channel = 0; channel < 3; channel++) {
            const from = source[i + channel];
            const to = next[i + channel];
            next[i + channel] =
                alpha > 0
                    ? (from * sourceAlpha * (1 - weight) + to * nextAlpha * weight) / alpha
                    : from + (to - from) * weight;
        }
        next[i + 3] = alpha;
    }
}
