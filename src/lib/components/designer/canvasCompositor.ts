import { designerStore } from '#lib/stores/designer.svelte.js';
import { blendModeToComposite } from './blendCatalog';
import type {
    BlendMode,
    Layer,
    LayerGroup,
    LayerStyle,
    PixelRect,
    PngBytes
} from '#lib/types/designer.js';
import { drawBlended } from './blendDraw';
import { isCustomBlend } from './customBlend';
import { applyCorrection, compositeReach, placeCorrection } from './corrections';
import {
    drawStyledBody,
    placeStyledLayer,
    styleReadsPixels,
    type StyleFrame,
    type StyleScratch
} from './layerStyles';
import { withLiveStroke } from './strokeComposite';
import { registerScratch } from './scratchBuffers';
import { colorizedPixels } from './colorizeMask';
import { layerPixels, pruneVectorRasters } from './vectorLayers';
import { layerPixelRevision } from './pixelRevisions';
import { contentRevision } from './cloneLayers';
import { atOrigin, drawPlaced, type PlacedPixels } from './placedPixels';
import {
    maskDensity,
    maskFeather,
    refineLayerMask,
    refinesMask,
    type RefinedMask
} from './maskProperties';
import {
    activeSmartFilters,
    applySmartFilters,
    filteredSmartContent,
    pruneSmartContents,
    smartFilterMask
} from './smartObjects';
import {
    compositeUnits,
    compositeWithCheckpoints,
    correctionPlacement,
    idOf,
    isVisibleAdjustment,
    layerStyleFor,
    maskRole,
    renderTree,
    unitRun,
    type Checkpoint,
    type CompositeUnit,
    type RenderItem,
    type UnitRun
} from './compositePlan';

/**
 * Flatten buffers reused per nesting depth. The composite is rebuilt on every paint frame, and
 * without a pool that is two 96 MB allocations per frame.
 */
export interface CompositePool {
    canvases: OffscreenCanvas[];
    styleScratch: OffscreenCanvas[];
    /**
     * `willReadFrequently` is set only for adjustment layers, which use `getImageData`. The flag
     * applies on the first `getContext`, so changing it recreates the buffers.
     */
    readback: boolean;
    /**
     * Checkpoints: the flatten up to and including a root adjustment layer. An edit above an
     * adjustment reuses the checkpoint instead of recomputing it and everything below.
     */
    checkpoints: Checkpoint<OffscreenCanvas>[];
    /** Layer masks with density and feather applied, keyed by layer id. */
    masks: Map<string, RefinedMask>;
}

export function createCompositePool(): CompositePool {
    return { canvases: [], styleScratch: [], readback: true, checkpoints: [], masks: new Map() };
}

/**
 * What changed since the last flatten into the same target. Outside `rect` the target is
 * current. `layerIds` are layers whose pixels or mask changed inside it.
 */
export interface CompositeDamage {
    rect: PixelRect;
    layerIds: readonly string[];
}

/**
 * Rectangle expanded by `margin` and clipped to the canvas, in whole pixels so a partial
 * rebuild matches a full one on translucent edges.
 */
function grownWithin(rect: PixelRect, margin: number, w: number, h: number): PixelRect | null {
    const left = Math.max(0, Math.floor(rect.x - margin));
    const top = Math.max(0, Math.floor(rect.y - margin));
    const right = Math.min(w, Math.ceil(rect.x + rect.width + margin));
    const bottom = Math.min(h, Math.ceil(rect.y + rect.height + margin));
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * What is recomputed (`area`) and written (`out`): the whole canvas, or the damage expanded by
 * style reach (twice that for buffers). `null` when the damage is off-canvas.
 */
export function compositeBounds(
    damage: CompositeDamage | null,
    w: number,
    h: number,
    scale: number
): { area: PixelRect; out: PixelRect } | null {
    const full = { x: 0, y: 0, width: w, height: h };
    if (!damage) return { area: full, out: full };
    const reach = compositeReach(designerStore.state.layers) * scale;
    const out = grownWithin(damage.rect, reach, w, h);
    const area = grownWithin(damage.rect, reach * 2, w, h);
    return area && out ? { area, out } : null;
}

/**
 * Pool for the on-screen composite and export. Flattens of another size keep their own pools.
 */
const documentPool = createCompositePool();
registerScratch(() => Object.assign(documentPool, createCompositePool()));

/**
 * Where the flatten gets layer pixels and at what scale it draws them.
 *
 * The document uses the layer canvases at scale 1; the screen-sized copy substitutes downscaled
 * copies cropped to the visible area. Layer pixels carry their placement in the target; a mask
 * is always target-sized at (0, 0).
 */
export interface CompositeSource {
    /** Target pixels per document pixel; style sizes are specified in document pixels. */
    scale: number;
    /** Target top-left corner in the document; filters anchor their grid and noise to it. */
    x: number;
    y: number;
    /** Layer pixels; `area` is the part flattened this time. */
    canvas(layer: Layer, area: PixelRect): PlacedPixels | null;
    mask(layer: Layer, area: PixelRect): CanvasImageSource | null;
    /** Enabled smart filter mask, target-sized; `null` when filters apply everywhere. */
    filterMask(layer: Layer, area: PixelRect): CanvasImageSource | null;
    /**
     * Smart object after smart filters, if the source keeps it ready; without this method the
     * flatten computes the filters at its own scale.
     */
    smartContent?(layer: Layer): PlacedPixels | null;
}

/**
 * Document source: the layers themselves, plus the stroke on the layer being painted. Strokes
 * go only onto raster layer canvases.
 */
export const documentSource: CompositeSource = {
    scale: 1,
    x: 0,
    y: 0,
    canvas: (layer, area) => {
        const { canvasWidth: width, canvasHeight: height } = designerStore.state;
        if (!layer.canvas) return layerPixels(layer, width, height);
        const pixels = withLiveStroke(layer.id, 'image', layer.canvas, width, height, area);
        return pixels && atOrigin(colorizedPixels(layer, pixels, width, height, area));
    },
    mask: (layer, area) => {
        const { canvasWidth: width, canvasHeight: height } = designerStore.state;
        return withLiveStroke(layer.id, 'mask', layer.mask, width, height, area);
    },
    filterMask: (layer) => smartFilterMask(layer),
    smartContent: (layer) => {
        const { canvasWidth: width, canvasHeight: height } = designerStore.state;
        return filteredSmartContent(layer, width, height);
    }
};

/** Hook at an adjustment layer's entry: what is flattened beneath it, before the adjustment. */
export interface AdjustmentInspector {
    layerId: string;
    /** The adjustment edits the pixels right after the call, so they must be read here. */
    onInput(pixels: ImageData): void;
}

interface Render {
    pool: CompositePool;
    source: CompositeSource;
    inspect: AdjustmentInspector | null;
    w: number;
    h: number;
    /**
     * Where buffers are recomputed: the whole canvas, or the damage expanded by twice the style
     * reach, since a shadow at the damage edge reads pixels one more reach away.
     */
    area: PixelRect;
    partial: boolean;
    /** Layers whose edit the partial rebuild flattens; their pooled masks are stale. */
    damaged: ReadonlySet<string>;
    /** Masks already prepared by this rebuild; a layer reads its mask up to three times. */
    masks: Map<string, CanvasImageSource | null>;
}

/**
 * Slot buffer cleared and, in a partial rebuild, clipped to the rebuild area. `restore` drops
 * a clip left from an earlier rebuild.
 */
function buffer(render: Render, depth: number): OffscreenCanvasRenderingContext2D | null {
    return pooled(render, render.pool.canvases, depth);
}

/**
 * Auxiliary style buffer. One set of four per pool, since a layer's style is finished before
 * the flatten continues.
 */
function styleScratch(render: Render): StyleScratch {
    return (index, rect) => pooled(render, render.pool.styleScratch, index, rect);
}

function pooled(
    render: Render,
    canvases: OffscreenCanvas[],
    index: number,
    rect: PixelRect = render.area
): OffscreenCanvasRenderingContext2D | null {
    const { pool, w, h } = render;
    let canvas = canvases[index];
    if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = new OffscreenCanvas(w, h);
        canvases[index] = canvas;
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: pool.readback });
    if (!ctx) return null;
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    if (render.partial || rect !== render.area) clipTo(ctx, rect);
    ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
    return ctx;
}

/** Where the style target is and how the document is lit. */
function styleFrame(render: Render): StyleFrame {
    const { canvasWidth, canvasHeight, globalLight } = designerStore.state;
    return {
        scale: render.source.scale,
        x: render.source.x,
        y: render.source.y,
        area: render.area,
        documentWidth: canvasWidth,
        documentHeight: canvasHeight,
        light: globalLight
    };
}

function clipTo(ctx: Target2D, rect: PixelRect): void {
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.clip();
}

type Target2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Mask that clips a layer, with density and feather; raw pixels only in mask edit mode.
 * Pooled masks are reused until their inputs change.
 */
function layerMask(render: Render, layer: Layer): CanvasImageSource | null {
    if (!layer.maskEnabled) return null;
    const memo = render.masks.get(layer.id);
    if (memo !== undefined) return memo;

    const raw = render.source.mask(layer, render.area);
    let mask = raw;
    if (raw && refinesMask(layer)) {
        const settled = render.source !== documentSource || raw === layer.mask;
        const key =
            settled && !render.damaged.has(layer.id)
                ? [
                      idOf(render.source),
                      idOf(raw),
                      render.w,
                      render.h,
                      render.source.scale,
                      maskDensity(layer),
                      maskFeather(layer),
                      layerPixelRevision(layer.id)
                  ].join(':')
                : null;
        const refined = refineLayerMask(
            raw,
            layer,
            render.area,
            render.w,
            render.h,
            render.source.scale,
            render.pool.masks.get(layer.id),
            key
        );
        if (refined) render.pool.masks.set(layer.id, refined);
        mask = refined?.canvas ?? raw;
    }
    render.masks.set(layer.id, mask);
    return mask;
}

/** Keeps only the part of `ctx` that falls on the opaque part of `mask`. */
function keepInside(ctx: OffscreenCanvasRenderingContext2D, mask: CanvasImageSource): void {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask, 0, 0);
    ctx.restore();
}

/**
 * Buffer slots of one nesting level; each role has its own slot because buffers are reused.
 */
const SLOT = {
    /** Layer under its mask. */
    prepared: 0,
    /** Auxiliary: clipping coverage weight. */
    inner: 1,
    /** Layer clipped to the clipping base, or a copy of the target for a layer with a style. */
    clipped: 2,
    /** Clipping base shape: its pixels under the mask, without style. */
    clipShape: 3,
    /** The base together with the layers clipped to it. */
    clipRun: 4,
    /** Group content. */
    group: 5,
    /** Smart object after smart filters. */
    smartResult: 6,
    /** The current smart filter; under a filter mask, the blended result. */
    smartPatch: 7
};

/** Number of slots per nesting level. */
const SLOTS_PER_LEVEL = 8;

/**
 * Layer pixels for the flatten; for a smart object, after its smart filters. The document
 * uses a cache (`filteredSmartContent`); the screen-sized copy filters here, visible part only.
 */
function layerContent(render: Render, layer: Layer, slot: number): PlacedPixels | null {
    const filters = activeSmartFilters(layer);
    if (filters.length > 0 && render.source.smartContent) {
        return render.source.smartContent(layer);
    }
    const pixels = render.source.canvas(layer, render.area);
    if (!pixels || filters.length === 0) return pixels;
    const { canvasWidth, canvasHeight } = designerStore.state;
    const slots = [SLOT.smartResult, SLOT.smartPatch, SLOT.inner];
    return applySmartFilters(pixels, filters, {
        scratch: (index) => buffer(render, slot + slots[index]),
        area: render.area,
        frame: { x: render.source.x, y: render.source.y, scale: render.source.scale },
        document: { width: canvasWidth, height: canvasHeight },
        mask: render.source.filterMask(layer, render.area)
    });
}

/**
 * Layer pixels under their mask plus the style drawn on them. The style follows the visible
 * part, as with "Layer Mask Hides Effects" off. Mask edit mode shows the bare mask.
 */
function maskedLayer(
    render: Render,
    layer: Layer,
    pixels: PlacedPixels,
    slot: number
): { content: PlacedPixels; style: LayerStyle | null } | null {
    const { w, h, source } = render;
    const shown = layer.maskVisible ? source.mask(layer, render.area) : null;
    const mask = shown ? null : layerMask(render, layer);
    const role = maskRole(layer, (shown ?? mask) !== null);
    const style = layerStyleFor(layer, role);

    if (role === 'shown' && shown) {
        const ctx = buffer(render, slot + SLOT.prepared);
        if (!ctx) return null;
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(shown, 0, 0);
        return { content: atOrigin(ctx.canvas), style };
    }

    if (role !== 'clips' || !mask) return { content: pixels, style };
    const ctx = buffer(render, slot + SLOT.prepared);
    if (!ctx) return null;
    drawPlaced(ctx, pixels);
    keepInside(ctx, mask);
    return { content: atOrigin(ctx.canvas), style };
}

/**
 * Applies an adjustment or filter to what is flattened below the layer, honouring its mask,
 * clipping, opacity and mode. Covers only the rebuild area, since it is the costliest step.
 */
function applyAdjustmentLayer(
    render: Render,
    base: OffscreenCanvasRenderingContext2D,
    layer: Layer,
    clipShape: CanvasImageSource | null,
    slot: number
): void {
    if (!layer.adjustment) return;
    const { area, source } = render;
    const ctx = buffer(render, slot + SLOT.prepared);
    if (!ctx) return;

    const pixels = base.getImageData(area.x, area.y, area.width, area.height);
    if (render.inspect?.layerId === layer.id) render.inspect.onInput(pixels);
    const { canvasWidth, canvasHeight } = designerStore.state;
    applyCorrection(
        pixels,
        layer.adjustment,
        {
            x: source.x + area.x / source.scale,
            y: source.y + area.y / source.scale,
            scale: source.scale
        },
        { width: canvasWidth, height: canvasHeight }
    );
    ctx.putImageData(pixels, area.x, area.y);

    const coverage: CanvasImageSource[] = [];
    const mask = layerMask(render, layer);
    if (mask) coverage.push(mask);
    if (clipShape) coverage.push(clipShape);
    const placement = correctionPlacement(layer.blendMode);
    placeCorrection(
        base,
        ctx,
        coverage,
        layer.opacity / 100,
        placement.kind === 'replace'
            ? 'source-over'
            : placement.kind === 'dissolve'
              ? { area, origin: source }
              : blendModeToComposite(placement.mode),
        () => buffer(render, slot + SLOT.inner)
    );
}

/** Draws layer or group content onto the target. */
function drawWith(
    render: Render,
    target: OffscreenCanvasRenderingContext2D,
    content: PlacedPixels,
    opacity: number,
    mode: BlendMode
): void {
    drawBlended(target, content, opacity, mode, render.area, render.source);
}

/**
 * Clipping base shape: its pixels under the mask, without style. Always target-sized, so
 * coverage beyond a vector raster's bounds is zero under `destination-in`.
 */
function clipShape(
    render: Render,
    layer: Layer,
    pixels: PlacedPixels,
    slot: number
): CanvasImageSource | null {
    const ctx = buffer(render, slot + SLOT.clipShape);
    if (!ctx) return null;
    drawPlaced(ctx, pixels);
    const mask = layerMask(render, layer);
    if (mask) keepInside(ctx, mask);
    return ctx.canvas;
}

/**
 * Draws a layer into `into` with mask, style and opacity, clipped to `shape` if present.
 * A styled layer goes onto a copy of `into` that is blended back by the shape coverage.
 */
function drawLayerInto(
    render: Render,
    into: OffscreenCanvasRenderingContext2D,
    layer: Layer,
    shape: CanvasImageSource | null,
    slot: number
): void {
    const pixels = layerContent(render, layer, slot);
    const prepared = pixels && maskedLayer(render, layer, pixels, slot);
    if (!prepared) return;
    const { content, style } = prepared;
    const blend = { mode: layer.blendMode, opacity: layer.opacity };

    if (!style) {
        if (!shape) {
            drawWith(render, into, content, layer.opacity, layer.blendMode);
            return;
        }
        const ctx = buffer(render, slot + SLOT.clipped);
        if (!ctx) return;
        drawPlaced(ctx, content);
        keepInside(ctx, shape);
        drawWith(render, into, atOrigin(ctx.canvas), layer.opacity, layer.blendMode);
        return;
    }

    if (!shape) {
        placeStyledLayer(into, content, style, styleFrame(render), styleScratch(render), blend);
        return;
    }
    const patch = buffer(render, slot + SLOT.clipped);
    if (!patch) return;
    patch.drawImage(into.canvas, 0, 0);
    placeStyledLayer(patch, content, style, styleFrame(render), styleScratch(render), blend);
    placeCorrection(into, patch, [shape], 1, 'source-over', () =>
        buffer(render, slot + SLOT.inner)
    );
}

/**
 * A clipping base with its clipped layers, flattened together and drawn with the base's
 * opacity and mode. A styled base's outer effects go under the buffer.
 */
function compositeClipRun(
    render: Render,
    target: OffscreenCanvasRenderingContext2D,
    base: Layer,
    clipped: Layer[],
    slot: number
): void {
    if (clipped.length === 0) {
        drawLayerInto(render, target, base, null, slot);
        return;
    }
    const pixels = layerContent(render, base, slot);
    const prepared = pixels && maskedLayer(render, base, pixels, slot);
    if (!pixels || !prepared) return;
    const { content, style } = prepared;

    const run = buffer(render, slot + SLOT.clipRun);
    if (!run) return;
    if (style) drawStyledBody(run, content, style, styleFrame(render), styleScratch(render));
    else drawPlaced(run, content);
    const shape = clipShape(render, base, pixels, slot);
    if (!shape) return;
    for (const layer of clipped) {
        if (layer.kind === 'adjustment') applyAdjustmentLayer(render, run, layer, shape, slot);
        else drawLayerInto(render, run, layer, shape, slot);
    }
    if (style) {
        placeStyledLayer(
            target,
            atOrigin(shape),
            style,
            styleFrame(render),
            styleScratch(render),
            { mode: base.blendMode, opacity: base.opacity },
            atOrigin(run.canvas)
        );
    } else {
        drawWith(render, target, atOrigin(run.canvas), base.opacity, base.blendMode);
    }
}

/**
 * An adjustment layer as a clipping base. It has no pixels, so only its mask clips the layers,
 * and they are drawn onto the target one by one; there is nothing to flatten them with.
 */
function compositeAdjustmentRun(
    render: Render,
    target: OffscreenCanvasRenderingContext2D,
    base: Layer,
    clipped: Layer[],
    slot: number
): void {
    applyAdjustmentLayer(render, target, base, null, slot);
    const shape = layerMask(render, base);
    for (const layer of clipped) {
        if (layer.kind === 'adjustment') applyAdjustmentLayer(render, target, layer, shape, slot);
        else drawLayerInto(render, target, layer, shape, slot);
    }
}

function compositeItems(
    render: Render,
    target: OffscreenCanvasRenderingContext2D,
    items: RenderItem[],
    slot: number
): void {
    compositeUnitList(render, target, compositeUnits(items), slot);
}

/**
 * A group. Normal groups use their own buffer; pass-through groups draw directly onto the
 * target, and their opacity mixes the state before and after.
 */
function compositeGroup(
    render: Render,
    target: OffscreenCanvasRenderingContext2D,
    run: Extract<UnitRun, { kind: 'group' }>,
    slot: number
): void {
    const { group, units, placement } = run;
    const inner = slot + SLOTS_PER_LEVEL;
    if (placement === 'isolated' && group.blendMode !== 'pass-through') {
        const groupCtx = buffer(render, slot + SLOT.group);
        if (!groupCtx) return;
        compositeUnitList(render, groupCtx, units, inner);
        drawWith(render, target, atOrigin(groupCtx.canvas), group.opacity, group.blendMode);
        return;
    }
    if (placement === 'pass-through') {
        compositeUnitList(render, target, units, inner);
        return;
    }

    const before = buffer(render, slot + SLOT.group);
    const after = buffer(render, slot + SLOT.clipRun);
    if (!before || !after) return;
    before.drawImage(target.canvas, 0, 0);
    compositeUnitList(render, target, units, inner);
    after.drawImage(target.canvas, 0, 0);

    const { area } = render;
    target.clearRect(area.x, area.y, area.width, area.height);
    target.drawImage(before.canvas, 0, 0);
    placeCorrection(target, after, [], group.opacity / 100, 'source-over', () => null);
}

function compositeUnitList(
    render: Render,
    target: OffscreenCanvasRenderingContext2D,
    units: CompositeUnit[],
    slot: number
): void {
    for (const unit of units) {
        const run = unitRun(unit);
        if (!run) continue;
        if (run.kind === 'group') compositeGroup(render, target, run, slot);
        else if (run.kind === 'adjustment') {
            compositeAdjustmentRun(render, target, run.base, run.clipped, slot);
        } else compositeClipRun(render, target, run.base, run.clipped, slot);
    }
}

/**
 * Flattens the document layers into the given context; the on-screen composite and export both
 * use it. It works in buffers because adjustment layers must read the accumulated result.
 *
 * With `damage` only the damaged area plus style reach is rebuilt. Anything but a pixel change
 * in one layer (visibility, modes, styles, order) needs a full rebuild.
 */
export function compositeLayers(
    ctx: Target2D,
    w: number,
    h: number,
    options: {
        source?: CompositeSource;
        pool?: CompositePool;
        inspect?: AdjustmentInspector;
        damage?: CompositeDamage;
        /**
         * Layer being edited in an open dialog. Everything below it is flattened once and reused.
         * Its pixels change without revision bumps, so it and layers above keep no checkpoints.
         */
        editing?: string;
    } = {}
): void {
    if (w === 0 || h === 0) {
        ctx.clearRect(0, 0, w, h);
        return;
    }

    const state = designerStore.state;
    const pool = options.pool ?? documentPool;
    pruneVectorRasters(state.layers);
    pruneSmartContents(state.layers);

    const needsReadback =
        state.layers.some(
            (layer) =>
                layer.kind === 'adjustment' ||
                isCustomBlend(layer.blendMode) ||
                styleReadsPixels(layer) ||
                activeSmartFilters(layer).length > 0
        ) || state.layerGroups.some((group) => isCustomBlend(group.blendMode));
    if (needsReadback !== pool.readback) {
        pool.readback = needsReadback;
        pool.canvases.length = 0;
        pool.styleScratch.length = 0;
        pool.checkpoints = [];
    }

    const source = options.source ?? documentSource;
    const damage = options.damage ?? null;
    const bounds = compositeBounds(damage, w, h, source.scale);
    if (!bounds) return;
    const { area, out } = bounds;

    const render: Render = {
        pool,
        source,
        inspect: options.inspect ?? null,
        w,
        h,
        area,
        partial: damage !== null,
        damaged: new Set(damage?.layerIds ?? []),
        masks: new Map()
    };
    for (const id of pool.masks.keys()) {
        if (!state.layers.some((layer) => layer.id === id && refinesMask(layer))) {
            pool.masks.delete(id);
        }
    }
    const root = buffer(render, 0);
    if (!root) return;

    compositeRoot(render, root, compositeUnits(renderTree(state.layers, state.layerGroups)), {
        damage,
        out,
        editing: options.editing ?? null
    });

    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    if (damage) clipTo(ctx, out);
    ctx.clearRect(out.x, out.y, out.width, out.height);
    ctx.drawImage(root.canvas, 0, 0);
    ctx.restore();
}

/**
 * Flattens plan units onto `target` with canvas for the GPU flatten, which delegates what it
 * cannot do. The target already holds what lies beneath them within `area`.
 */
export function compositeUnitsOnto(
    target: OffscreenCanvasRenderingContext2D,
    units: CompositeUnit[],
    frame: ForeignFrame
): void {
    compositeUnitList(foreignRender(frame), target, units, 1);
}

/**
 * Mask the flatten clips a layer with, with density and feather, using the same code and pool
 * as the canvas flatten.
 */
export function layerMaskFor(frame: ForeignFrame, layer: Layer): CanvasImageSource | null {
    return layerMask(foreignRender(frame), layer);
}

/**
 * Layer pixels for the flatten; for a smart object, after smart filters computed by canvas and
 * taken from its cache.
 */
export function layerContentFor(frame: ForeignFrame, layer: Layer): PlacedPixels | null {
    return layerContent(foreignRender(frame), layer, 1);
}

/**
 * Layer pixels under the mask and the style drawn on them, via the same code as the canvas
 * flatten; another executor prepares the style from them.
 */
export function styledLayerFor(
    frame: ForeignFrame,
    layer: Layer
): { content: PlacedPixels; style: LayerStyle | null } | null {
    const render = foreignRender(frame);
    const pixels = layerContent(render, layer, 1);
    return pixels && maskedLayer(render, layer, pixels, 1);
}

/** Clipping base shape on canvas; its style is built from it. */
export function clipShapeFor(frame: ForeignFrame, layer: Layer): CanvasImageSource | null {
    const render = foreignRender(frame);
    const pixels = layerContent(render, layer, 1);
    return pixels && clipShape(render, layer, pixels, 1);
}

/** Where the style target and auxiliary buffers from the rebuild pool are. */
export function styleContextFor(frame: ForeignFrame): {
    frame: StyleFrame;
    scratch: StyleScratch;
} {
    const render = foreignRender(frame);
    return { frame: styleFrame(render), scratch: styleScratch(render) };
}

/** A rebuild driven by another plan executor, with canvas only finishing it. */
export interface ForeignFrame {
    pool: CompositePool;
    source: CompositeSource;
    w: number;
    h: number;
    area: PixelRect;
    damaged: ReadonlySet<string>;
}

function foreignRender(frame: ForeignFrame): Render {
    const { area, w, h } = frame;
    const partial = area.x > 0 || area.y > 0 || area.width < w || area.height < h;
    return { ...frame, inspect: null, partial, masks: new Map() };
}

/**
 * Root of the flatten tree with checkpoints up to adjustment layers; the checkpoint rules are
 * shared with the GPU executor (`compositeWithCheckpoints`).
 */
function compositeRoot(
    render: Render,
    root: OffscreenCanvasRenderingContext2D,
    units: CompositeUnit[],
    frame: { damage: CompositeDamage | null; out: PixelRect; editing: string | null }
): void {
    const { pool, w, h } = render;
    const { damage, out } = frame;
    pool.checkpoints = compositeWithCheckpoints(
        {
            units,
            context: `${idOf(render.source)}|${w}x${h}|${idOf(designerStore.state.globalLight)}`,
            damage,
            out,
            editing: frame.editing,
            inspected: render.inspect?.layerId ?? null,
            costly: isVisibleAdjustment,
            revisionOf: contentRevision
        },
        pool.checkpoints,
        {
            restore: (canvas) => root.drawImage(canvas, 0, 0),
            run: (slice) => compositeUnitList(render, root, slice, 1),
            store: (previous, rect) => storeCheckpoint(render, root, previous, rect)
        }
    );
}

/** Copies the flatten into a checkpoint; `out` limits it to that rectangle. */
function storeCheckpoint(
    render: Render,
    root: OffscreenCanvasRenderingContext2D,
    previous: OffscreenCanvas | undefined,
    out: PixelRect | null
): OffscreenCanvas | null {
    const { w, h, pool } = render;
    const reuse = previous && previous.width === w && previous.height === h;
    const canvas = reuse ? previous : new OffscreenCanvas(w, h);
    const store = canvas.getContext('2d', { willReadFrequently: pool.readback });
    if (!store) return null;
    store.save();
    store.globalAlpha = 1;
    store.globalCompositeOperation = 'source-over';
    const rect = out ?? { x: 0, y: 0, width: w, height: h };
    if (out) clipTo(store, out);
    store.clearRect(rect.x, rect.y, rect.width, rect.height);
    store.drawImage(root.canvas, 0, 0);
    store.restore();
    return canvas;
}

/**
 * Pixels of the lower layer after Merge Down. Both layers go through the document flatten path;
 * the lower layer is drawn without its own opacity and mode, which stay on the merged layer.
 */
export function mergeDownPixels(
    lower: Layer,
    upper: Layer,
    w: number,
    h: number
): OffscreenCanvas | null {
    const base: Layer = {
        ...lower,
        visible: true,
        opacity: 100,
        blendMode: 'normal',
        clipped: false,
        maskVisible: false
    };
    return mergedItems(
        [
            { kind: 'layer', layer: base },
            { kind: 'layer', layer: { ...upper, visible: true, maskVisible: false } }
        ],
        w,
        h
    );
}

/**
 * Pixels of `layers` flattened into one, for Merge Selected, Merge Visible and Stamp. Same path
 * as [`mergeDownPixels`]; hidden layers and groups are excluded. Mask-only display is ignored.
 */
export function mergedLayersPixels(
    layers: Layer[],
    groups: LayerGroup[],
    w: number,
    h: number
): OffscreenCanvas | null {
    const shown = layers.map((layer) =>
        layer.maskVisible ? { ...layer, maskVisible: false } : layer
    );
    return mergedItems(renderTree(shown, groups), w, h);
}

function mergedItems(items: RenderItem[], w: number, h: number): OffscreenCanvas | null {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const render: Render = {
        pool: createCompositePool(),
        source: documentSource,
        inspect: null,
        w,
        h,
        area: { x: 0, y: 0, width: w, height: h },
        partial: false,
        damaged: new Set(),
        masks: new Map()
    };
    compositeItems(render, ctx, items, 0);
    return canvas;
}

/**
 * Layers flattened without the rest of the document, as the content of the smart object they
 * are converted into. Each keeps its own properties; enclosing groups stay outside.
 */
export function compositeLayerSubset(
    layers: readonly Layer[],
    w: number,
    h: number
): OffscreenCanvas | null {
    const items: RenderItem[] = layers.map((layer) => ({
        kind: 'layer',
        layer: { ...layer, groupId: null, maskVisible: false }
    }));
    return mergedItems(items, w, h);
}

export function compositeLayersToMain(
    mainCtx: CanvasRenderingContext2D,
    mainCanvas: HTMLCanvasElement,
    damage?: CompositeDamage
): void {
    compositeLayers(mainCtx, mainCanvas.width, mainCanvas.height, { damage });
}

/**
 * The flattened document as a separate canvas, used by content-aware fill in "sample all
 * layers" mode.
 */
export function snapshotComposite(
    mainCtx: CanvasRenderingContext2D | null,
    width: number,
    height: number
): OffscreenCanvas | null {
    if (!mainCtx || width === 0 || height === 0) return null;
    const snapshot = new OffscreenCanvas(width, height);
    const snapshotCtx = snapshot.getContext('2d');
    if (!snapshotCtx) return null;
    snapshotCtx.drawImage(mainCtx.canvas, 0, 0);
    return snapshot;
}

/**
 * Flat snapshot of the document, shared by both exports. Layers only; `commitStroke` moves an
 * unfinished stroke into its layer first. An uninitialised document yields `null`.
 */
function buildComposite(
    mainCanvas: HTMLCanvasElement | undefined,
    canvasWidth: number,
    canvasHeight: number
): HTMLCanvasElement | null {
    if (!mainCanvas || canvasWidth === 0 || canvasHeight === 0) return null;

    const fromLayers = designerStore.state.layers.length > 0;
    if (!fromLayers && (mainCanvas.width === 0 || mainCanvas.height === 0)) return null;

    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = canvasWidth;
    tempCanvas.height = canvasHeight;
    const tempCtx = tempCanvas.getContext('2d');
    if (!tempCtx) return null;

    if (fromLayers) {
        compositeLayers(tempCtx, canvasWidth, canvasHeight);
    } else {
        tempCtx.drawImage(mainCanvas, 0, 0);
    }

    return tempCanvas;
}

function resampled(source: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
    if (source.width === width && source.height === height) return source;
    const target = document.createElement('canvas');
    target.width = width;
    target.height = height;
    const ctx = target.getContext('2d');
    if (!ctx) return source;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);
    return target;
}

/** Data URL for display in the UI (compare mode). For IPC use `getCompositePng`. */
export function getCompositeDataUrl(
    mainCanvas: HTMLCanvasElement | undefined,
    canvasWidth: number,
    canvasHeight: number
): string {
    const composite = buildComposite(mainCanvas, canvasWidth, canvasHeight);
    return composite ? composite.toDataURL() : '';
}

/**
 * PNG bytes for designer commands, without base64. `size` is the result size for a scaled
 * export; downscaling here keeps the transferred PNG small.
 */
export async function getCompositePng(
    mainCanvas: HTMLCanvasElement | undefined,
    canvasWidth: number,
    canvasHeight: number,
    size?: { width: number; height: number }
): Promise<PngBytes> {
    const full = buildComposite(mainCanvas, canvasWidth, canvasHeight);
    if (!full) throw new Error('Designer canvas is not ready');
    const composite = size ? resampled(full, size.width, size.height) : full;
    return new Uint8Array(await (await pngBlob(composite)).arrayBuffer());
}

/** Blob URL of the flattened document for display. The caller frees it with `releaseImageUrl`. */
export async function getCompositeBlobUrl(
    mainCanvas: HTMLCanvasElement | undefined,
    canvasWidth: number,
    canvasHeight: number
): Promise<string> {
    const composite = buildComposite(mainCanvas, canvasWidth, canvasHeight);
    if (!composite) throw new Error('Designer canvas is not ready');
    return URL.createObjectURL(await pngBlob(composite));
}

/** `toBlob` copies the pixels when called, so later drawing does not reach the PNG. */
async function pngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Failed to encode the designer canvas as PNG');
    return blob;
}

/**
 * The flattened document fitted into `target` with its aspect ratio kept: a timelapse frame.
 * `composite` is the up-to-date document composite, which is downscaled without a second flatten.
 */
export function drawFitted(
    target: OffscreenCanvasRenderingContext2D,
    composite: HTMLCanvasElement | OffscreenCanvas
): void {
    const { width, height } = composite;
    const { width: frameWidth, height: frameHeight } = target.canvas;
    target.clearRect(0, 0, frameWidth, frameHeight);
    if (width === 0 || height === 0) return;

    const scale = Math.min(frameWidth / width, frameHeight / height);
    const drawWidth = width * scale;
    const drawHeight = height * scale;
    target.save();
    target.imageSmoothingEnabled = true;
    target.imageSmoothingQuality = 'high';
    target.drawImage(
        composite,
        (frameWidth - drawWidth) / 2,
        (frameHeight - drawHeight) / 2,
        drawWidth,
        drawHeight
    );
    target.restore();
}
