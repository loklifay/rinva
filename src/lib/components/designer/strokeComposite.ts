import type { Layer, PixelRect, SelectionData } from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';
import { dissolvePixels, type DocumentOrigin } from './customBlend';
import { QUICK_MASK_ID } from './quickMask';
import { selectionAlphaCanvas } from './selection';
import { registerScratch } from './scratchBuffers';

/** Stroke surfaces are document-sized and start at the document origin. */
const DOCUMENT_ORIGIN: DocumentOrigin = { x: 0, y: 0, scale: 1 };

type AnyContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Both mask kinds store coverage in alpha and are painted the same way. */
export type StrokeSurface = 'image' | 'mask' | 'quickMask';

/** Canvas operation or dissolve, which places a pixel fully or not by document noise. */
export type StrokeComposite = GlobalCompositeOperation | 'dissolve';

export interface StrokeSpec {
    /** `QUICK_MASK_ID` for the quick mask. */
    layerId: string;
    surface: StrokeSurface;
    /** How the stroke lands on layer pixels; unused on masks. */
    composite: StrokeComposite;
    /**
     * Paint brightness on a mask, 0…1; a stroke moves alpha toward it, since black over opaque
     * white would change nothing. `null` if the stroke carries the level in its own alpha.
     */
    maskLevel: number | null;
    /** Opacity ceiling of the whole stroke, 0…1, applied once rather than per dab. */
    opacity: number;
    selection: SelectionData | null;
    /** Adds no pixels where the layer is transparent, as in color replacement. */
    keepAlpha: boolean;
    /** History-brush pixels the layer moves toward by stroke coverage, transparency included. */
    restore?: CanvasImageSource;
    /** Per-pixel opacity ceiling from brush dynamics (brightness scales alpha); else `opacity`. */
    opacityMap?: OffscreenCanvasRenderingContext2D;
}

/** What the stroke paints with, as chosen by the tool or command rather than the surface. */
export type StrokePaint = Omit<StrokeSpec, 'layerId' | 'surface' | 'opacityMap'>;

/**
 * Stroke on `surface` of the active `layer`; `null` for an eraser on a layer with locked
 * transparency. The quick mask is the selection itself, so selection and locks do not clip it.
 */
export function strokeSpecFor(
    layer: Layer | null,
    surface: StrokeSurface,
    paint: StrokePaint
): StrokeSpec | null {
    if (surface === 'quickMask') {
        return {
            layerId: QUICK_MASK_ID,
            surface,
            composite: 'source-over',
            maskLevel: paint.maskLevel,
            opacity: paint.opacity,
            selection: null,
            keepAlpha: false
        };
    }
    const lockedAlpha = surface === 'image' && !!layer?.lockTransparency;
    let composite = paint.composite;
    if (lockedAlpha && composite === 'destination-out') return null;
    if (lockedAlpha && composite === 'source-over') composite = 'source-atop';
    return {
        ...paint,
        layerId: layer?.id ?? '',
        surface,
        composite,
        keepAlpha: paint.keepAlpha || lockedAlpha
    };
}

/** Mask level a color paints, 0…1: its Rec. 601 luma, since masks are grayscale. */
export function maskLevelOf(color: string): number {
    const { r, g, b } = hexToRgb(color);
    return (r * 299 + g * 587 + b * 114) / 1000 / 255;
}

function applyOpacityMap(
    work: OffscreenCanvasRenderingContext2D,
    map: OffscreenCanvasRenderingContext2D,
    area: PixelRect
): void {
    const stroke = work.getImageData(area.x, area.y, area.width, area.height);
    const ceiling = map.getImageData(area.x, area.y, area.width, area.height).data;
    const data = stroke.data;
    for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 0) data[i] = Math.round((data[i] * ceiling[i - 3]) / 255);
    }
    work.putImageData(stroke, area.x, area.y);
}

const scratch: Record<'stroke' | 'backdrop', OffscreenCanvas | null> = {
    stroke: null,
    backdrop: null
};
registerScratch(() => {
    scratch.stroke = null;
    scratch.backdrop = null;
});

function scratchContext(
    name: keyof typeof scratch,
    width: number,
    height: number
): OffscreenCanvasRenderingContext2D | null {
    let canvas = scratch[name];
    if (!canvas || canvas.width !== width || canvas.height !== height) {
        canvas = new OffscreenCanvas(width, height);
        scratch[name] = canvas;
    }
    return canvas.getContext('2d');
}

function clipTo(ctx: AnyContext, rect: PixelRect): void {
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.clip();
}

/** Composites that need no opaque backdrop to keep alpha. All others are blend modes. */
const UNBLENDED: ReadonlySet<StrokeComposite> = new Set([
    'source-over',
    'source-atop',
    'destination-out',
    'dissolve'
]);

/**
 * Blends `source` as if `target` were opaque and puts the color back at the target's own alpha,
 * which a blend mode would raise over translucent pixels.
 */
function blendKeepingAlpha(
    target: AnyContext,
    source: CanvasImageSource,
    composite: GlobalCompositeOperation,
    opacity: number,
    area: PixelRect
): void {
    const { width, height } = target.canvas;
    const backdrop = scratchContext('backdrop', width, height);
    if (!backdrop) return;
    const pixels = target.getImageData(area.x, area.y, area.width, area.height);
    for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255;
    backdrop.putImageData(pixels, area.x, area.y);

    backdrop.save();
    clipTo(backdrop, area);
    backdrop.globalAlpha = opacity;
    backdrop.globalCompositeOperation = composite;
    backdrop.drawImage(source, 0, 0);
    backdrop.restore();

    target.save();
    clipTo(target, area);
    target.globalAlpha = 1;
    target.globalCompositeOperation = 'source-atop';
    target.drawImage(backdrop.canvas, 0, 0);
    target.restore();
}

/**
 * Paints `stroke` onto `target` within `area`; preview and result share this code. The selection
 * clips by alpha mask because a clip path antialiases differently.
 */
export function paintStroke(
    target: AnyContext,
    stroke: CanvasImageSource,
    spec: StrokeSpec,
    width: number,
    height: number,
    area: PixelRect
): void {
    if (area.width <= 0 || area.height <= 0) return;
    const onMask = spec.surface !== 'image';
    const restore = onMask ? undefined : spec.restore;
    const dissolve = !onMask && !restore && spec.composite === 'dissolve';
    /** The final composite applies the target's alpha itself, so the stroke is not cut by it. */
    const atop = !onMask && spec.keepAlpha && (!!restore || !UNBLENDED.has(spec.composite));
    let source: CanvasImageSource = stroke;
    let work: OffscreenCanvasRenderingContext2D | null = null;

    if (spec.selection || spec.keepAlpha || onMask || restore || dissolve || spec.opacityMap) {
        work = scratchContext('stroke', width, height);
        if (!work) return;
        work.save();
        clipTo(work, area);
        work.globalAlpha = 1;
        work.globalCompositeOperation = 'source-over';
        work.clearRect(area.x, area.y, area.width, area.height);
        work.drawImage(stroke, 0, 0);
        work.globalCompositeOperation = 'destination-in';
        if (spec.selection) {
            work.drawImage(selectionAlphaCanvas(spec.selection, width, height), 0, 0);
        }
        if (spec.keepAlpha && !onMask && !atop) work.drawImage(target.canvas, 0, 0);
        work.restore();
        if (spec.opacityMap) applyOpacityMap(work, spec.opacityMap, area);
        source = work.canvas;
    }

    if (dissolve && work) {
        const below = target.getImageData(area.x, area.y, area.width, area.height);
        const above = work.getImageData(area.x, area.y, area.width, area.height);
        dissolvePixels(below.data, above.data, spec.opacity, area, DOCUMENT_ORIGIN, spec.keepAlpha);
        target.putImageData(below, area.x, area.y);
        return;
    }

    if (atop && !restore && spec.composite !== 'dissolve') {
        blendKeepingAlpha(target, source, spec.composite, spec.opacity, area);
        return;
    }

    target.save();
    clipTo(target, area);
    target.globalAlpha = spec.opacity;
    if (restore && work) {
        if (!atop) {
            target.globalCompositeOperation = 'destination-out';
            target.drawImage(work.canvas, 0, 0);
        }
        work.save();
        clipTo(work, area);
        work.globalCompositeOperation = 'source-in';
        work.drawImage(restore, 0, 0);
        work.restore();
        target.globalCompositeOperation = atop ? 'source-atop' : 'lighter';
        target.drawImage(work.canvas, 0, 0);
        target.restore();
        return;
    }
    if (!onMask || !work) {
        target.globalCompositeOperation =
            spec.composite === 'dissolve' ? 'source-over' : spec.composite;
        target.drawImage(source, 0, 0);
        target.restore();
        return;
    }

    target.globalCompositeOperation = 'destination-out';
    if (spec.maskLevel !== null) {
        target.drawImage(source, 0, 0);
    } else if (spec.selection) {
        target.drawImage(selectionAlphaCanvas(spec.selection, width, height), 0, 0);
    } else {
        target.fillRect(area.x, area.y, area.width, area.height);
    }
    const level = spec.maskLevel === null ? 1 : Math.min(1, Math.max(0, spec.maskLevel));
    if (level > 0) {
        work.save();
        clipTo(work, area);
        work.globalCompositeOperation = 'source-in';
        work.fillStyle = '#ffffff';
        work.fillRect(area.x, area.y, area.width, area.height);
        work.restore();
        target.globalAlpha = spec.opacity * level;
        target.globalCompositeOperation = 'lighter';
        target.drawImage(work.canvas, 0, 0);
    }
    target.restore();
}

/**
 * The stroke in progress and its dab canvas. Compositing substitutes layer pixels plus the stroke,
 * so the preview passes through the mask, blend mode, opacity, clipping and layers above.
 */
interface LiveStroke {
    spec: StrokeSpec;
    stroke: CanvasImageSource;
    buffer: OffscreenCanvas | null;
}

let live: LiveStroke | null = null;

export function setLiveStroke(spec: StrokeSpec | null, stroke: CanvasImageSource | null): void {
    live = spec && stroke ? { spec, stroke, buffer: live?.buffer ?? null } : null;
}

export function liveStrokeActive(): boolean {
    return live !== null;
}

/**
 * Layer surface with the in-progress stroke applied; `base` if the stroke is elsewhere. Only
 * `area` is recomputed; the buffer outside it is stale but compositing never reads it.
 */
export function withLiveStroke(
    layerId: string,
    surface: StrokeSurface,
    base: CanvasImageSource | null,
    width: number,
    height: number,
    area: PixelRect
): CanvasImageSource | null {
    if (!live || !base || live.spec.layerId !== layerId || live.spec.surface !== surface) {
        return base;
    }
    if (!live.buffer || live.buffer.width !== width || live.buffer.height !== height) {
        live.buffer = new OffscreenCanvas(width, height);
    }
    const ctx = live.buffer.getContext('2d');
    if (!ctx) return base;
    ctx.save();
    clipTo(ctx, area);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(area.x, area.y, area.width, area.height);
    ctx.drawImage(base, 0, 0);
    ctx.restore();
    paintStroke(ctx, live.stroke, live.spec, width, height, area);
    return live.buffer;
}
