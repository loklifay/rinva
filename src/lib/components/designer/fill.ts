import { designerStore } from '#lib/stores/designer.svelte.js';
import { ensureNotCancelled } from '#lib/services/batch-cancel.js';
import { blendModeToComposite } from './blendCatalog';
import {
    contentAwareFill,
    type FillColorAdaptation,
    type FillRotationAdaptation,
    type FillSampling
} from '#lib/services/tauri/index.js';
import type { BlendMode, PixelRect, PngBytes, SelectionData } from '#lib/types/designer.js';
import { dissolvePixels } from './customBlend';
import { grownRect } from './pixelRect';
import { drawThroughSelection, selectionAlphaCanvas, selectionBounds } from './selection';
import { samplingAreaMask } from './samplingArea';
import { encodePng, withPngBitmap } from './png';

export type FillContents =
    'foreground' | 'background' | 'contentAware' | 'color' | 'black' | 'gray' | 'white';

export interface FillOptions {
    contents: FillContents;
    /** Color for the "Custom Color" variant. */
    color: string;
    blendMode: BlendMode;
    /** Fill opacity in percent. */
    opacity: number;
    /** Leaves transparent layer pixels untouched. */
    preserveTransparency: boolean;
    /** Content-aware sampling source; by default the surroundings minus dissimilar parts. */
    sampling: FillSampling;
    /** How strongly the patch color adapts to the hole's surroundings. */
    colorAdaptation: FillColorAdaptation;
    /** Also search rotated samples. */
    rotationAdaptation: FillRotationAdaptation;
    /** Also search samples at other scales, for perspective. */
    scale: boolean;
    /** Also search horizontally mirrored samples. */
    mirror: boolean;
    /** Pixels to grow the selection by, keeping an object's anti-aliased edge out of samples. */
    expand: number;
    /** Samples from the composited document as well as the active layer. */
    sampleAllLayers: boolean;
}

export function defaultFillOptions(): FillOptions {
    return {
        contents: 'foreground',
        color: '#808080',
        blendMode: 'normal',
        opacity: 100,
        preserveTransparency: false,
        sampling: 'auto',
        colorAdaptation: 'default',
        rotationAdaptation: 'none',
        scale: false,
        mirror: false,
        expand: 4,
        sampleAllLayers: false
    };
}

/** Fill color, or `null` for a content-based fill. */
export function fillColor(options: FillOptions): string | null {
    switch (options.contents) {
        case 'foreground':
            return designerStore.state.foregroundColor;
        case 'background':
            return designerStore.state.backgroundColor;
        case 'color':
            return options.color;
        case 'black':
            return '#000000';
        case 'gray':
            return '#808080';
        case 'white':
            return '#ffffff';
        case 'contentAware':
            return null;
    }
}

/** Area the fill may rewrite. A content-aware one also covers the grown edge of the selection. */
export function fillDamage(
    sel: SelectionData | null,
    width: number,
    height: number,
    options: FillOptions
): PixelRect {
    const bounds = selectionBounds(sel, width, height);
    return options.contents === 'contentAware' ? grownRect(bounds, options.expand) : bounds;
}

/**
 * Fills the selection with a color honoring blend mode, opacity and the transparency lock. Works
 * on a layer copy, since blend mode plus lock is not expressible as one `globalCompositeOperation`.
 */
export function fillLayerWithColor(
    layer: OffscreenCanvas,
    sel: SelectionData | null,
    style: string,
    options: FillOptions
): boolean {
    const layerCtx = layer.getContext('2d');
    if (!layerCtx) return false;

    const width = layer.width;
    const height = layer.height;
    const scratch = new OffscreenCanvas(width, height);
    const ctx = scratch.getContext('2d');
    if (!ctx) return false;

    ctx.drawImage(layer, 0, 0);
    const opacity = Math.min(100, Math.max(0, options.opacity)) / 100;
    if (options.blendMode === 'dissolve') {
        if (!dissolveFill(ctx, sel, style, opacity)) return false;
    } else {
        ctx.globalAlpha = opacity;
        ctx.globalCompositeOperation = blendModeToComposite(options.blendMode);
        drawThroughSelection(ctx, sel, width, height, (target) => {
            target.fillStyle = style;
            target.fillRect(0, 0, width, height);
        });
    }

    ctx.globalAlpha = 1;
    if (options.preserveTransparency) {
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(layer, 0, 0);
    }

    layerCtx.save();
    layerCtx.globalAlpha = 1;
    layerCtx.globalCompositeOperation = 'source-over';
    layerCtx.clearRect(0, 0, width, height);
    layerCtx.drawImage(scratch, 0, 0);
    layerCtx.restore();
    return true;
}

/** Dissolve fill: the color lands by document noise under the selection coverage. */
function dissolveFill(
    target: OffscreenCanvasRenderingContext2D,
    sel: SelectionData | null,
    style: string,
    opacity: number
): boolean {
    const { width, height } = target.canvas;
    const paint = new OffscreenCanvas(width, height).getContext('2d');
    if (!paint) return false;
    paint.fillStyle = style;
    paint.fillRect(0, 0, width, height);
    if (sel) {
        paint.globalCompositeOperation = 'destination-in';
        paint.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
    }
    const area = { x: 0, y: 0, width, height };
    const below = target.getImageData(0, 0, width, height);
    const above = paint.getImageData(0, 0, width, height);
    dissolvePixels(below.data, above.data, opacity, area, { x: 0, y: 0, scale: 1 });
    target.putImageData(below, 0, 0);
    return true;
}

/**
 * Fill mask for the backend: opaque grayscale, white is filled. Alpha is unusable because the
 * backend decodes the PNG to gray by color.
 */
export async function selectionFillMask(
    sel: SelectionData,
    width: number,
    height: number
): Promise<PngBytes> {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to build the fill mask');

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
    return encodePng(canvas);
}

/**
 * Content-aware fill from the active layer, plus the composite with `sampleAllLayers`; only the
 * active layer is written. The backend result replaces the layer whole, since it is already
 * blended by coverage and applying the selection again would square the feather.
 */
export async function fillLayerWithContent(
    layer: OffscreenCanvas,
    sel: SelectionData,
    width: number,
    height: number,
    options: FillOptions,
    requestId: number,
    composite: OffscreenCanvas | null
): Promise<boolean> {
    const layerCtx = layer.getContext('2d');
    if (!layerCtx) return false;

    const area = options.sampling === 'region' ? designerStore.getSamplingArea() : null;
    // A crop or rotation after picking the region invalidates it.
    const scope: FillSampling = options.sampling === 'region' && !area ? 'auto' : options.sampling;

    const source = await encodePng(layer);
    const mask = await selectionFillMask(sel, width, height);
    const region = area ? await samplingAreaMask(area) : undefined;
    const flattened = options.sampleAllLayers && composite ? await encodePng(composite) : undefined;
    const result = await contentAwareFill(source, mask, {
        requestId,
        sampling: scope,
        colorAdaptation: options.colorAdaptation,
        rotationAdaptation: options.rotationAdaptation,
        scale: options.scale,
        mirror: options.mirror,
        expand: options.expand,
        region,
        composite: flattened
    });

    await withPngBitmap(result, (bitmap) => {
        ensureNotCancelled(requestId);
        layerCtx.clearRect(0, 0, width, height);
        layerCtx.drawImage(bitmap, 0, 0);
    });
    return true;
}
