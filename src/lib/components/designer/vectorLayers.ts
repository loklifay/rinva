import type {
    Affine,
    CloneLayerData,
    Layer,
    PixelRect,
    Point,
    ShapeLayerData,
    SmartObjectData,
    TextLayerData
} from '#lib/types/designer.js';
import { atOrigin, drawPlaced, type PlacedPixels } from './placedPixels';
import { colorizedPixels } from './colorizeMask';

/**
 * Vector layers: text, shapes and smart objects. They own no pixels, only parameters and a matrix
 * into the document. [`layerPixels`] draws the raster over the layer bounds and caches it until
 * the parameters change; rasterizing shifts the same drawing by whole pixels.
 */

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];

/** `outer · inner`: `inner` applies first. */
export function multiplyAffine(outer: Affine, inner: Affine): Affine {
    const [a1, b1, c1, d1, e1, f1] = outer;
    const [a2, b2, c2, d2, e2, f2] = inner;
    return [
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * e2 + c1 * f2 + e1,
        b1 * e2 + d1 * f2 + f1
    ];
}

export function applyAffine(matrix: Affine, point: Point): Point {
    const [a, b, c, d, e, f] = matrix;
    return { x: a * point.x + c * point.y + e, y: b * point.x + d * point.y + f };
}

/** Inverse; `null` for a degenerate matrix that collapses a shape into a line. */
export function invertAffine(matrix: Affine): Affine | null {
    const [a, b, c, d, e, f] = matrix;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-12) return null;
    return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

export function translation(dx: number, dy: number): Affine {
    return [1, 0, 0, 1, dx, dy];
}

export function affineDraw(
    matrix: Affine,
    smooth = true
): (target: OffscreenCanvasRenderingContext2D, source: CanvasImageSource) => void {
    return (target, source) => {
        target.save();
        target.imageSmoothingEnabled = smooth;
        target.imageSmoothingQuality = 'high';
        target.transform(...matrix);
        target.drawImage(source, 0, 0);
        target.restore();
    };
}

/** Layer without its own canvas, drawn from parameters: text, shape, smart object, clone. */
export function isVectorLayer(layer: Layer | null | undefined): boolean {
    return (
        layer?.kind === 'text' ||
        layer?.kind === 'shape' ||
        layer?.kind === 'smart' ||
        layer?.kind === 'clone'
    );
}

export interface CloneSourceContent {
    pixels: PlacedPixels<OffscreenCanvas> | null;
    /** Bounds of the source's opaque content in its document. */
    bounds: PixelRect | null;
    /** What the pixels depend on, compared element-wise by reference. */
    key: readonly unknown[];
}

/** Installed by `cloneLayers.ts`; this module has neither the layer stack nor smart filters. */
let cloneSourceOf: (clone: CloneLayerData) => CloneSourceContent | null = () => null;

export function provideCloneSource(
    resolve: (clone: CloneLayerData) => CloneSourceContent | null
): void {
    cloneSourceOf = resolve;
}

/** In font-size units. */
const LINE_HEIGHT = 1.2;
/** Width of an empty text layer, so its frame exists before the first letter. */
const MIN_TEXT_WIDTH = 20;

export function textFont(data: TextLayerData): string {
    return `${data.italic ? 'italic' : 'normal'} ${data.bold ? 'bold' : 'normal'} ${data.size}px ${data.font}`;
}

let measurer: OffscreenCanvasRenderingContext2D | null = null;

function measureContext(): OffscreenCanvasRenderingContext2D | null {
    measurer ??= new OffscreenCanvas(1, 1).getContext('2d');
    return measurer;
}

function lineWidth(ctx: Context2D, line: string, letterSpacing: number): number {
    if (!line) return 0;
    const width = ctx.measureText(line).width;
    return letterSpacing !== 0 ? width + letterSpacing * ([...line].length - 1) : width;
}

/** Paragraph lines wrapped at word boundaries; a word longer than a line stays whole. */
function wrapLines(ctx: Context2D, data: TextLayerData): string[] {
    const paragraphs = data.text.split('\n');
    const box = data.boxWidth;
    if (box === null) return paragraphs;

    const lines: string[] = [];
    for (const paragraph of paragraphs) {
        let current = '';
        for (const word of paragraph.split(' ')) {
            const candidate = current ? `${current} ${word}` : word;
            if (current && lineWidth(ctx, candidate, data.letterSpacing) > box) {
                lines.push(current);
                current = word;
            } else {
                current = candidate;
            }
        }
        lines.push(current);
    }
    return lines;
}

export interface TextLine {
    text: string;
    x: number;
    y: number;
    width: number;
}

export interface TextLayout {
    lines: TextLine[];
    lineHeight: number;
    /** Text frame in its own coordinates. */
    box: PixelRect;
}

export function textLayout(
    data: TextLayerData,
    ctx: Context2D | null = measureContext()
): TextLayout {
    const lineHeight = data.size * LINE_HEIGHT;
    if (!ctx) {
        return {
            lines: [],
            lineHeight,
            box: { x: data.x, y: data.y, width: MIN_TEXT_WIDTH, height: lineHeight }
        };
    }

    ctx.save();
    ctx.font = textFont(data);
    const texts = wrapLines(ctx, data);
    const widths = texts.map((line) => lineWidth(ctx, line, data.letterSpacing));
    ctx.restore();

    const width = data.boxWidth ?? Math.max(MIN_TEXT_WIDTH, ...widths);
    const lines = texts.map((text, index) => {
        let x = data.x;
        if (data.align === 'center') x += width / 2 - widths[index] / 2;
        else if (data.align === 'right') x += width - widths[index];
        return { text, x, y: data.y + index * lineHeight, width: widths[index] };
    });

    return {
        lines,
        lineHeight,
        box: { x: data.x, y: data.y, width, height: lineHeight * Math.max(1, lines.length) }
    };
}

/**
 * Caret position after `offset` characters, in text coordinates. Each line break consumes exactly
 * one character (a space or a newline), so layout lines and input offsets map with one counter.
 */
export function textCaret(data: TextLayerData, offset: number): Point {
    const layout = textLayout(data);
    const ctx = measureContext();
    let start = 0;
    for (const [index, line] of layout.lines.entries()) {
        const end = start + line.text.length;
        if (offset <= end || index === layout.lines.length - 1) {
            const column = Math.max(0, Math.min(line.text.length, offset - start));
            let prefix = 0;
            if (ctx) {
                ctx.save();
                ctx.font = textFont(data);
                prefix = lineWidth(ctx, line.text.slice(0, column), data.letterSpacing);
                ctx.restore();
            }
            return { x: line.x + prefix, y: line.y };
        }
        start = end + 1;
    }
    return { x: data.x, y: data.y };
}

function drawSpaced(
    ctx: Context2D,
    text: string,
    x: number,
    y: number,
    spacing: number,
    stroke: boolean
): void {
    if (spacing === 0) {
        if (stroke) ctx.strokeText(text, x, y);
        else ctx.fillText(text, x, y);
        return;
    }
    let cx = x;
    for (const ch of text) {
        if (stroke) ctx.strokeText(ch, cx, y);
        else ctx.fillText(ch, cx, y);
        cx += ctx.measureText(ch).width + spacing;
    }
}

/** The shadow is in document pixels because the canvas does not apply the matrix to it. */
export function drawText(ctx: Context2D, data: TextLayerData): void {
    if (!data.text) return;

    ctx.save();
    ctx.transform(...data.transform);
    ctx.font = textFont(data);
    ctx.fillStyle = data.color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    if (data.shadowEnabled) {
        ctx.shadowColor = data.shadowColor;
        ctx.shadowBlur = data.shadowBlur;
        ctx.shadowOffsetX = data.shadowOffsetX;
        ctx.shadowOffsetY = data.shadowOffsetY;
    }

    const layout = textLayout(data, ctx);
    for (const line of layout.lines) {
        if (data.outlineWidth > 0) {
            ctx.strokeStyle = data.outlineColor;
            ctx.lineWidth = data.outlineWidth;
            ctx.lineJoin = 'round';
            drawSpaced(ctx, line.text, line.x, line.y, data.letterSpacing, true);
        }
        drawSpaced(ctx, line.text, line.x, line.y, data.letterSpacing, false);

        if (data.underline || data.strikethrough) {
            ctx.save();
            ctx.shadowColor = 'transparent';
            ctx.strokeStyle = data.color;
            ctx.lineWidth = Math.max(1, data.size / 16);
            if (data.underline) {
                ctx.beginPath();
                ctx.moveTo(line.x, line.y + layout.lineHeight - 2);
                ctx.lineTo(line.x + line.width, line.y + layout.lineHeight - 2);
                ctx.stroke();
            }
            if (data.strikethrough) {
                ctx.beginPath();
                ctx.moveTo(line.x, line.y + layout.lineHeight / 2);
                ctx.lineTo(line.x + line.width, line.y + layout.lineHeight / 2);
                ctx.stroke();
            }
            ctx.restore();
        }
    }

    ctx.restore();
}

/** Regular polygon (`innerRatio = 1`) or star whose vertices alternate with inner-radius points. */
function addStarPath(
    path: Path2D,
    cx: number,
    cy: number,
    radius: number,
    points: number,
    innerRatio: number
): void {
    const total = innerRatio === 1 ? points : points * 2;
    for (let i = 0; i < total; i++) {
        const angle = (i * 2 * Math.PI) / total - Math.PI / 2;
        const r = innerRatio === 1 || i % 2 === 0 ? radius : radius * innerRatio;
        const x = cx + r * Math.cos(angle);
        const y = cy + r * Math.sin(angle);
        if (i === 0) path.moveTo(x, y);
        else path.lineTo(x, y);
    }
    path.closePath();
}

export function shapePath(data: ShapeLayerData): Path2D {
    const { x, y, width: w, height: h } = data;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const sides = Math.max(3, data.sides);
    const path = new Path2D();
    switch (data.shape) {
        case 'rectangle':
            path.rect(x, y, w, h);
            break;
        case 'ellipse':
            path.ellipse(cx, cy, Math.abs(w) / 2, Math.abs(h) / 2, 0, 0, Math.PI * 2);
            break;
        case 'triangle':
            path.moveTo(cx, y);
            path.lineTo(x, y + h);
            path.lineTo(x + w, y + h);
            path.closePath();
            break;
        case 'polygon':
            addStarPath(path, cx, cy, Math.min(w, h) / 2, sides, 1);
            break;
        case 'star':
            addStarPath(path, cx, cy, Math.min(w, h) / 2, sides, 0.4);
            break;
        case 'line':
            path.moveTo(x, y);
            path.lineTo(x + w, y + h);
            break;
    }
    return path;
}

export function drawShape(ctx: Context2D, data: ShapeLayerData): void {
    const path = shapePath(data);
    ctx.save();
    ctx.transform(...data.transform);
    ctx.globalAlpha = data.opacity / 100;
    ctx.lineJoin = 'round';
    if (data.fill && data.shape !== 'line') {
        ctx.fillStyle = data.fill;
        ctx.fill(path);
    }
    if (data.stroke && data.strokeWidth > 0) {
        ctx.strokeStyle = data.stroke;
        ctx.lineWidth = data.strokeWidth;
        ctx.stroke(path);
    }
    ctx.restore();
}

/** Smart object source under its matrix, without smart filters. */
function drawSmartSource(ctx: Context2D, data: SmartObjectData): void {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.transform(...data.transform);
    ctx.drawImage(data.source.canvas, 0, 0);
    ctx.restore();
}

function drawClone(ctx: Context2D, data: CloneLayerData): void {
    const pixels = cloneSourceOf(data)?.pixels;
    if (!pixels) return;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.transform(...data.transform);
    drawPlaced(ctx, pixels);
    ctx.restore();
}

export function drawVector(ctx: Context2D, layer: Layer): void {
    if (layer.kind === 'text' && layer.text) drawText(ctx, layer.text);
    else if (layer.kind === 'shape' && layer.shape) drawShape(ctx, layer.shape);
    else if (layer.kind === 'smart' && layer.smart) drawSmartSource(ctx, layer.smart);
    else if (layer.kind === 'clone' && layer.clone) drawClone(ctx, layer.clone);
}

/** Layer frame in its own coordinates, without stroke and shadow. */
export function vectorLocalBox(layer: Layer): PixelRect | null {
    if (layer.kind === 'text' && layer.text) return textLayout(layer.text).box;
    if (layer.kind === 'smart' && layer.smart) {
        const { width, height } = layer.smart.source.canvas;
        return { x: 0, y: 0, width, height };
    }
    if (layer.kind === 'clone' && layer.clone) return cloneSourceOf(layer.clone)?.bounds ?? null;
    if (layer.kind === 'shape' && layer.shape) {
        const { x, y, width, height } = layer.shape;
        return {
            x: Math.min(x, x + width),
            y: Math.min(y, y + height),
            width: Math.abs(width),
            height: Math.abs(height)
        };
    }
    return null;
}

export function vectorTransform(layer: Layer): Affine {
    return (
        layer.text?.transform ??
        layer.shape?.transform ??
        layer.smart?.transform ??
        layer.clone?.transform ??
        IDENTITY
    );
}

/** Frame corners in the document, clockwise from top left. */
export function vectorQuad(layer: Layer): Point[] | null {
    const box = vectorLocalBox(layer);
    if (!box) return null;
    const matrix = vectorTransform(layer);
    return [
        { x: box.x, y: box.y },
        { x: box.x + box.width, y: box.y },
        { x: box.x + box.width, y: box.y + box.height },
        { x: box.x, y: box.y + box.height }
    ].map((corner) => applyAffine(matrix, corner));
}

export function vectorBounds(layer: Layer): PixelRect | null {
    const quad = vectorQuad(layer);
    if (!quad) return null;
    const xs = quad.map((point) => point.x);
    const ys = quad.map((point) => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export function hitsVector(layer: Layer, point: Point, slack = 0): boolean {
    const box = vectorLocalBox(layer);
    const inverse = invertAffine(vectorTransform(layer));
    if (!box || !inverse) return false;
    const local = applyAffine(inverse, point);
    return (
        local.x >= box.x - slack &&
        local.x <= box.x + box.width + slack &&
        local.y >= box.y - slack &&
        local.y <= box.y + box.height + slack
    );
}

export type VectorParams = Pick<Layer, 'text' | 'shape' | 'smart' | 'clone'>;

export function transformedVector(layer: Layer, matrix: Affine): VectorParams {
    return {
        text: layer.text
            ? { ...layer.text, transform: multiplyAffine(matrix, layer.text.transform) }
            : null,
        shape: layer.shape
            ? { ...layer.shape, transform: multiplyAffine(matrix, layer.shape.transform) }
            : null,
        smart: layer.smart
            ? { ...layer.smart, transform: multiplyAffine(matrix, layer.smart.transform) }
            : null,
        clone: layer.clone
            ? { ...layer.clone, transform: multiplyAffine(matrix, layer.clone.transform) }
            : null
    };
}

/**
 * Parameters when `matrix` moves the whole document. A clone's matrix is conjugated,
 * `M · T · M⁻¹`, because its source moves too.
 */
export function documentTransformedVector(layer: Layer, matrix: Affine): VectorParams {
    const moved = transformedVector(layer, matrix);
    const inverse = invertAffine(matrix);
    if (!moved.clone || !inverse) return moved;
    return {
        ...moved,
        clone: { ...moved.clone, transform: multiplyAffine(moved.clone.transform, inverse) }
    };
}

/** A smart object rasterizes without smart filters; `smartFilters.ts` rasterizes with them. */
export function rasterizeVector(layer: Layer, width: number, height: number): OffscreenCanvas {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) drawVector(ctx, layer);
    return canvas;
}

interface Extent {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

function extentOf(rect: PixelRect): Extent {
    return { left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height };
}

function unionExtent(into: Extent, extent: Extent): Extent {
    return {
        left: Math.min(into.left, extent.left),
        top: Math.min(into.top, extent.top),
        right: Math.max(into.right, extent.right),
        bottom: Math.max(into.bottom, extent.bottom)
    };
}

function grownExtent(extent: Extent, margin: number): Extent {
    return {
        left: extent.left - margin,
        top: extent.top - margin,
        right: extent.right + margin,
        bottom: extent.bottom + margin
    };
}

/**
 * Line ink from glyph metrics, not the layout box, since italics and script fonts overflow the
 * font size. Letter-spaced lines are measured per glyph, as `drawSpaced` draws them.
 */
function lineInk(ctx: Context2D, line: TextLine, spacing: number): Extent {
    let ink: Extent = { left: line.x, top: line.y, right: line.x, bottom: line.y };
    let x = line.x;
    for (const part of spacing === 0 ? [line.text] : [...line.text]) {
        const metrics = ctx.measureText(part);
        ink = unionExtent(ink, {
            left: x - metrics.actualBoundingBoxLeft,
            top: line.y - metrics.actualBoundingBoxAscent,
            right: x + metrics.actualBoundingBoxRight,
            bottom: line.y + metrics.actualBoundingBoxDescent
        });
        x += metrics.width + spacing;
    }
    return ink;
}

/** Text ink in its own coordinates: glyphs, stroke, underline. */
function textInk(data: TextLayerData): Extent | null {
    const ctx = measureContext();
    if (!ctx) return null;
    ctx.save();
    ctx.font = textFont(data);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const layout = textLayout(data, ctx);
    let ink = extentOf(layout.box);
    for (const line of layout.lines) ink = unionExtent(ink, lineInk(ctx, line, data.letterSpacing));
    ctx.restore();
    const decoration = data.underline || data.strikethrough ? Math.max(1, data.size / 16) : 0;
    return grownExtent(ink, Math.max(data.outlineWidth, decoration) / 2);
}

/**
 * Shape ink in its own coordinates: the frame plus half the stroke outward. Polygons and stars use
 * a radius signed by the shorter side, so a flipped frame's circle extends past it.
 */
function shapeInk(layer: Layer, data: ShapeLayerData): Extent | null {
    const box = vectorLocalBox(layer);
    if (!box) return null;
    let ink = extentOf(box);
    if (data.shape === 'polygon' || data.shape === 'star') {
        const radius = Math.abs(Math.min(data.width, data.height)) / 2;
        const cx = data.x + data.width / 2;
        const cy = data.y + data.height / 2;
        ink = unionExtent(ink, {
            left: cx - radius,
            top: cy - radius,
            right: cx + radius,
            bottom: cy + radius
        });
    }
    const stroke = data.stroke && data.strokeWidth > 0 ? data.strokeWidth / 2 : 0;
    return grownExtent(ink, stroke);
}

/** Antialiasing margin; the translucent edge extends past the geometric boundary. */
const RASTER_PADDING = 2;

function localInk(layer: Layer): Extent | null {
    if (layer.kind === 'text' && layer.text) return textInk(layer.text);
    if (layer.kind === 'shape' && layer.shape) return shapeInk(layer, layer.shape);
    if (layer.kind === 'clone' && layer.clone) {
        const pixels = cloneSourceOf(layer.clone)?.pixels;
        return pixels
            ? extentOf({ ...pixels, width: pixels.image.width, height: pixels.image.height })
            : null;
    }
    const box = layer.kind === 'smart' ? vectorLocalBox(layer) : null;
    return box && extentOf(box);
}

/**
 * Whole-pixel document rectangle holding all layer pixels, clipped to the document. The shadow
 * is added in document space. Layer `style` is excluded; compositing builds it from raster alpha.
 */
function vectorRasterRect(layer: Layer, width: number, height: number): PixelRect | null {
    const local = localInk(layer);
    if (!local) return null;

    const matrix = vectorTransform(layer);
    const corners = [
        { x: local.left, y: local.top },
        { x: local.right, y: local.top },
        { x: local.right, y: local.bottom },
        { x: local.left, y: local.bottom }
    ].map((corner) => applyAffine(matrix, corner));
    let ink: Extent = {
        left: Math.min(...corners.map((point) => point.x)),
        top: Math.min(...corners.map((point) => point.y)),
        right: Math.max(...corners.map((point) => point.x)),
        bottom: Math.max(...corners.map((point) => point.y))
    };

    const text = layer.kind === 'text' ? layer.text : null;
    if (text?.shadowEnabled) {
        const shadow = grownExtent(
            {
                left: ink.left + text.shadowOffsetX,
                top: ink.top + text.shadowOffsetY,
                right: ink.right + text.shadowOffsetX,
                bottom: ink.bottom + text.shadowOffsetY
            },
            text.shadowBlur * 2
        );
        ink = unionExtent(ink, shadow);
    }

    ink = grownExtent(ink, RASTER_PADDING);
    const left = Math.max(0, Math.floor(ink.left));
    const top = Math.max(0, Math.floor(ink.top));
    const right = Math.min(width, Math.ceil(ink.right));
    const bottom = Math.min(height, Math.ceil(ink.bottom));
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
}

interface CachedRaster {
    key: readonly unknown[];
    documentWidth: number;
    documentHeight: number;
    placed: PlacedPixels<OffscreenCanvas>;
}

/** Growth factor of a raster canvas that the bounds outgrew. */
const RASTER_GROWTH = 1.25;
/** Canvas area may exceed the bounds by this factor before a smaller canvas replaces it. */
const RASTER_SLACK = 4;

function rasterCanvas(cached: CachedRaster | undefined, rect: PixelRect): OffscreenCanvas {
    const previous = cached?.placed.image;
    if (!previous) return new OffscreenCanvas(rect.width, rect.height);
    const fits = previous.width >= rect.width && previous.height >= rect.height;
    const area = previous.width * previous.height;
    if (fits && area <= rect.width * rect.height * RASTER_SLACK) return previous;
    return new OffscreenCanvas(
        Math.ceil(rect.width * RASTER_GROWTH),
        Math.ceil(rect.height * RASTER_GROWTH)
    );
}

/** Rasters keyed by layer id, not parameters, which change on every mouse move of a drag. */
const rasters = new Map<string, CachedRaster>();

/** Bounds of a layer outside the document; an empty raster lets compositing show its mask. */
const EMPTY_RECT: PixelRect = { x: 0, y: 0, width: 1, height: 1 };

/** A smart object is keyed by source and matrix; a filter edit does not change the raster. */
function rasterKey(layer: Layer): readonly unknown[] | null {
    if (layer.text) return [layer.text];
    if (layer.shape) return [layer.shape];
    if (layer.smart) return [layer.smart.source, layer.smart.transform];
    if (layer.clone) return [layer.clone, ...(cloneSourceOf(layer.clone)?.key ?? [])];
    return null;
}

function vectorRaster(
    layer: Layer,
    width: number,
    height: number
): PlacedPixels<OffscreenCanvas> | null {
    const key = rasterKey(layer);
    if (!key || width <= 0 || height <= 0) return null;

    const cached = rasters.get(layer.id);
    if (
        cached &&
        cached.key.length === key.length &&
        cached.key.every((part, index) => part === key[index]) &&
        cached.documentWidth === width &&
        cached.documentHeight === height
    ) {
        return cached.placed;
    }

    const visible = vectorRasterRect(layer, width, height);
    const rect = visible ?? EMPTY_RECT;
    const canvas = rasterCanvas(cached, rect);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (visible) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, rect.width, rect.height);
        ctx.clip();
        ctx.translate(-rect.x, -rect.y);
        drawVector(ctx, layer);
        ctx.restore();
    }
    const placed = { image: canvas, x: rect.x, y: rect.y };
    rasters.set(layer.id, { key, documentWidth: width, documentHeight: height, placed });
    return placed;
}

export function pruneVectorRasters(layers: readonly Layer[]): void {
    if (rasters.size === 0) return;
    const alive = new Set(layers.map((layer) => layer.id));
    for (const id of rasters.keys()) if (!alive.has(id)) rasters.delete(id);
}

/** A raster layer's canvas at (0, 0) or a vector raster over its bounds; `null` for adjustments. */
export function layerPixels(
    layer: Layer,
    width: number,
    height: number
): PlacedPixels<OffscreenCanvas> | null {
    if (layer.canvas) return atOrigin(colorizedPixels(layer, layer.canvas, width, height, null));
    return isVectorLayer(layer) ? vectorRaster(layer, width, height) : null;
}

/** Same condition as [`layerPixels`], without rasterizing. */
export function hasLayerPixels(layer: Layer | null | undefined): boolean {
    return !!layer && (layer.canvas !== null || isVectorLayer(layer));
}
