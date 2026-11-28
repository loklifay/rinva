import type {
    BevelStyle,
    BlendIf,
    BlendIfRange,
    BlendMode,
    ContourShape,
    GlobalLight,
    Layer,
    LayerStyle,
    PixelRect,
    StrokeStyle,
    StyleChannels,
    StyleGradient
} from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';
import { drawBlended } from './blendDraw';
import { contourTable, isLinearContour } from './contours';
import {
    dissolves,
    isCustomBlend,
    isSeparable,
    mixChannel,
    mixColor,
    noiseAt
} from './customBlend';
import { anchoredGradient, gradientT, gradientTable } from './gradientGeometry';
import { alphaBounds } from './layerBounds';
import {
    BLEND_IF_CHANNELS,
    isNeutralBlendIfRange,
    isStyleActive,
    lightOf,
    restrictsBlendIf,
    restrictsChannels
} from './layerStyleFormat';
import { patternSampler } from './patterns';
import { grownRect, intersectRect } from './pixelRect';
import { atOrigin, drawPlaced, type PlacedPixels } from './placedPixels';

/**
 * Layer styles (Photoshop effects), built from the layer alpha and never baked into its pixels.
 * Outer effects blend with the backdrop in their own modes, knocked out under the layer shape.
 * The layer and inner effects are computed at unit coverage and blended by the layer alpha, so a
 * soft edge is not counted twice. Layer opacity mixes the backdrop before and after.
 */

/** Whether the layer has a style that needs a buffer. */
export function hasStyle(layer: Layer): boolean {
    return isStyleActive(layer.style);
}

/** Effects that modify pixels inside the layer shape. */
function interiorEffects(style: LayerStyle): boolean {
    return (
        style.innerShadow.enabled ||
        style.innerGlow.enabled ||
        style.satin.enabled ||
        style.colorOverlay.enabled ||
        style.gradientOverlay.enabled ||
        style.patternOverlay.enabled ||
        (style.stroke.enabled && style.stroke.position !== 'outside') ||
        style.bevel.enabled
    );
}

/**
 * Whether canvas operations suffice: outer effects without contour, noise or range, a solid
 * stroke, full fill, all channels and normal mode. No pixel reads are needed then.
 */
function canvasOnly(style: LayerStyle, mode: BlendMode): boolean {
    const { dropShadow, outerGlow, stroke } = style;
    return (
        mode === 'normal' &&
        style.fillOpacity >= 100 &&
        !restrictsChannels(style) &&
        !restrictsBlendIf(style) &&
        !interiorEffects(style) &&
        (!dropShadow.enabled || (isLinearContour(dropShadow) && dropShadow.noise === 0)) &&
        (!outerGlow.enabled ||
            (isLinearContour(outerGlow) && outerGlow.noise === 0 && outerGlow.range === 50)) &&
        (!stroke.enabled || stroke.fill === 'color')
    );
}

/** Whether a styled layer is placed by per-pixel compositing instead of canvas operations. */
export function styleNeedsPass(style: LayerStyle, mode: BlendMode): boolean {
    return !canvasOnly(style, mode);
}

/** Whether a clip base's body equals its pixels: full fill and no inner effects. */
export function bodyIsPlain(style: LayerStyle): boolean {
    return style.fillOpacity >= 100 && !interiorEffects(style);
}

/** Whether the style reads buffer pixels, so the pool needs `willReadFrequently` buffers. */
export function styleReadsPixels(layer: Layer): boolean {
    const style = layer.style;
    if (!style || !isStyleActive(style)) return false;
    if (!canvasOnly(style, layer.blendMode)) return true;
    return (
        (style.dropShadow.enabled && isCustomBlend(style.dropShadow.blendMode)) ||
        (style.outerGlow.enabled && isCustomBlend(style.outerGlow.blendMode)) ||
        (style.stroke.enabled && isCustomBlend(style.stroke.blendMode))
    );
}

/** How far one style extends past the layer, in document pixels. */
function reachOf(style: LayerStyle): number {
    const { dropShadow, outerGlow, innerShadow, innerGlow, satin, stroke, bevel } = style;
    let reach = 0;
    if (stroke.enabled) reach = Math.max(reach, stroke.width);
    if (dropShadow.enabled) {
        reach = Math.max(reach, dropShadow.distance + dropShadow.size * 2);
    }
    if (outerGlow.enabled) reach = Math.max(reach, outerGlow.size * 2);
    if (innerShadow.enabled) {
        reach = Math.max(reach, innerShadow.distance + innerShadow.size * 2);
    }
    if (innerGlow.enabled) reach = Math.max(reach, innerGlow.size * 2);
    if (satin.enabled) reach = Math.max(reach, satin.distance / 2 + satin.size * 2);
    if (bevel.enabled) reach = Math.max(reach, (bevel.size + bevel.soften) * 2 + 1);
    return Math.ceil(reach);
}

/**
 * Document pixels by which visible styles extend past or read beyond layer pixels. A blur counts
 * as twice its radius.
 */
export function styleReach(layers: Layer[]): number {
    let reach = 0;
    for (const layer of layers) {
        const style = layer.visible ? layer.style : null;
        if (style && isStyleActive(style)) reach = Math.max(reach, reachOf(style));
    }
    return reach;
}

/**
 * Where the style target lies: `x`/`y` is the document point at its top-left corner, `scale` is
 * target pixels per document pixel, `area` is what is recomputed, `light` is the global lighting.
 */
export interface StyleFrame {
    scale: number;
    x: number;
    y: number;
    area: PixelRect;
    documentWidth: number;
    documentHeight: number;
    light: GlobalLight;
}

/** Four target-sized scratch buffers from the pool; a call clears `rect` and clips to it. */
export type StyleScratch = (
    index: 0 | 1 | 2 | 3,
    rect: PixelRect
) => OffscreenCanvasRenderingContext2D | null;

/** Layer blend mode and opacity in percent. */
export interface LayerBlend {
    mode: BlendMode;
    opacity: number;
}

type ScratchIndex = 0 | 1 | 2;
type Context = OffscreenCanvasRenderingContext2D;
/**
 * Scratch buffers and the work rectangle. A clipped canvas still blurs the whole image, so blur
 * and dilation take `rect`.
 */
interface Work {
    take: (index: ScratchIndex) => Context | null;
    rect: PixelRect;
}

function rgba(color: string, alpha: number): string {
    const { r, g, b } = hexToRgb(color);
    return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

/** Draws the layer pixels into a buffer. */
type ShapeDraw = (ctx: Context) => void;

/** Silhouette: the source alpha filled with one color. */
function silhouette(ctx: Context, draw: ShapeDraw, color: string, rect: PixelRect): Context {
    ctx.save();
    draw(ctx);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = color;
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.restore();
    return ctx;
}

/** Copies `rect` from `from` into `into`, shifted by (`dx`, `dy`). */
function copyRect(into: Context, from: OffscreenCanvas, rect: PixelRect, dx: number, dy: number) {
    const { x, y, width, height } = rect;
    into.drawImage(from, x, y, width, height, x + dx, y + dy, width, height);
}

/** Color of canvas planes; only a plane's alpha is read. */
const PLANE_COLOR = '#ffffff';

/**
 * Inverse silhouette: everything outside the layer within `rect` is opaque. Beyond `rect` it is
 * empty, so the area edge casts no inner shadow and partial builds match full ones.
 */
function inverse(ctx: Context, draw: ShapeDraw, color: string, rect: PixelRect): Context {
    ctx.save();
    ctx.fillStyle = color;
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.globalCompositeOperation = 'destination-out';
    draw(ctx);
    ctx.restore();
    return ctx;
}

/** Dilation step: a 3×3 square or a cross, which alternate to give an octagon. */
const SQUARE_STEP: [number, number][] = [
    [-1, -1],
    [0, -1],
    [1, -1],
    [-1, 0],
    [1, 0],
    [-1, 1],
    [0, 1],
    [1, 1]
];
const CROSS_STEP: [number, number][] = [
    [0, -1],
    [-1, 0],
    [1, 0],
    [0, 1]
];

/** Copy shifts of dilation step `step`, in drawing order. */
export function dilationStep(step: number): readonly [number, number][] {
    return step % 2 === 0 ? SQUARE_STEP : CROSS_STEP;
}

/**
 * Grows the shape in `from` by `steps` pixels, alternating square and cross steps for an octagonal
 * edge. Returns the result buffer and its index.
 */
function dilate(
    work: Work,
    from: Context,
    index: ScratchIndex,
    steps: number
): { ctx: Context; index: ScratchIndex } | null {
    let grown = { ctx: from, index };
    for (let step = 0; step < steps; step++) {
        const nextIndex = ((grown.index + 1) % 3) as ScratchIndex;
        const next = work.take(nextIndex);
        if (!next) return null;
        copyRect(next, grown.ctx.canvas, work.rect, 0, 0);
        for (const [dx, dy] of dilationStep(step)) {
            copyRect(next, grown.ctx.canvas, work.rect, dx, dy);
        }
        grown = { ctx: next, index: nextIndex };
    }
    return grown;
}

/**
 * Shadow of `mark` into `into`. The source is drawn left of the canvas and the shadow offset
 * brings the shadow back, since `globalAlpha` would dim it too. The source sits on a whole pixel.
 */
function castShadow(
    into: Context,
    mark: OffscreenCanvas,
    rect: PixelRect,
    offset: { x: number; y: number },
    blur: number,
    color: string
): void {
    const shift = Math.ceil(into.canvas.width + Math.abs(offset.x) + blur * 2 + 10);
    into.save();
    into.shadowColor = color;
    into.shadowBlur = blur;
    into.shadowOffsetX = offset.x + shift;
    into.shadowOffsetY = offset.y;
    copyRect(into, mark, rect, -shift, 0);
    into.restore();
}

/** Offset away from the light: angle as in Photoshop, counterclockwise from "right". */
function awayFromLight(angle: number, distance: number): { x: number; y: number } {
    const radians = (angle * Math.PI) / 180;
    return { x: -Math.cos(radians) * distance, y: Math.sin(radians) * distance };
}

/**
 * Recipe for an effect plane: the layer silhouette or its inverse, grown by `grow` [`dilate`]
 * steps, plus a canvas shadow (`shadowBlur` with an offset in target pixels) if `shadow` is set.
 */
export interface PlaneRecipe {
    shape: 'solid' | 'outside';
    grow: number;
    shadow: { blur: number; offset: { x: number; y: number } } | null;
}

/** A blurred shape shadow: grown by a fraction of the size, then blurred by the remainder. */
function blurRecipe(
    shape: PlaneRecipe['shape'],
    size: number,
    grow: number,
    offset = { x: 0, y: 0 }
): PlaneRecipe {
    const steps = Math.round((size * grow) / 100);
    return { shape, grow: steps, shadow: { blur: size - steps, offset } };
}

function grownRecipe(shape: PlaneRecipe['shape'], steps: number): PlaneRecipe | null {
    return steps > 0 ? { shape, grow: steps, shadow: null } : null;
}

/** Builds a recipe plane with canvas operations, filled with `color`; returns its buffer. */
function canvasPlane(
    work: Work,
    recipe: PlaneRecipe,
    draw: ShapeDraw,
    color: string
): Context | null {
    const start = work.take(0);
    if (!start) return null;
    const shaped =
        recipe.shape === 'solid'
            ? silhouette(start, draw, color, work.rect)
            : inverse(start, draw, color, work.rect);
    const grown = dilate(work, shaped, 0, recipe.grow);
    if (!grown || !recipe.shadow) return grown?.ctx ?? null;
    const into = work.take(((grown.index + 1) % 3) as ScratchIndex);
    if (!into) return null;
    const { blur, offset } = recipe.shadow;
    castShadow(into, grown.ctx.canvas, work.rect, offset, blur, color);
    return into;
}

/** Stroke pixels outside. Opacity applies once to the solid shape, so overlaps do not darken. */
function outerStrokeSteps(width: number, center: boolean): number {
    const total = Math.max(1, Math.round(width));
    return center ? Math.round(total / 2) : total;
}

function shadowOffset(style: LayerStyle, frame: StyleFrame): { x: number; y: number } {
    const { dropShadow } = style;
    const light = lightOf(dropShadow, frame.light.altitude, frame.light);
    return awayFromLight(light.angle, dropShadow.distance * frame.scale);
}

/** Outer effects via canvas operations, for a layer that satisfies [`canvasOnly`]. */
function drawOuterEffects(
    target: Context,
    source: PlacedPixels,
    style: LayerStyle,
    frame: StyleFrame,
    work: Work
): void {
    const { scale } = frame;
    const area = work.rect;
    const draw = (ctx: Context) => drawPlaced(ctx, source);
    const { dropShadow, outerGlow, stroke } = style;
    const effects: {
        effect: { color: string; opacity: number; blendMode: BlendMode };
        recipe: PlaneRecipe | null;
    }[] = [
        {
            effect: dropShadow,
            recipe: dropShadow.enabled
                ? blurRecipe(
                      'solid',
                      dropShadow.size * scale,
                      dropShadow.spread,
                      shadowOffset(style, frame)
                  )
                : null
        },
        {
            effect: outerGlow,
            recipe: outerGlow.enabled
                ? blurRecipe('solid', outerGlow.size * scale, outerGlow.spread)
                : null
        },
        {
            effect: stroke,
            recipe:
                stroke.enabled && stroke.position !== 'inside'
                    ? grownRecipe(
                          'solid',
                          outerStrokeSteps(stroke.width * scale, stroke.position === 'center')
                      )
                    : null
        }
    ];

    for (const { effect, recipe } of effects) {
        const drawn = recipe && canvasPlane(work, recipe, draw, rgba(effect.color, 1));
        if (drawn) {
            drawBlended(
                target,
                atOrigin(drawn.canvas),
                effect.opacity,
                effect.blendMode,
                area,
                frame
            );
        }
    }
}

/**
 * Premultiplied mix of the state before the layer with the state in `target`:
 * `before·(1 − t) + after·t`.
 */
function mixWithBefore(target: Context, before: Context, t: number, rect: PixelRect): void {
    target.save();
    target.globalAlpha = 1 - t;
    target.globalCompositeOperation = 'destination-out';
    target.fillStyle = '#ffffff';
    target.fillRect(rect.x, rect.y, rect.width, rect.height);
    target.globalCompositeOperation = 'lighter';
    copyRect(target, before.canvas, rect, 0, 0);
    target.restore();
}

/** Buffer alpha within a rectangle, one byte per pixel. */
function alphaPlane(ctx: Context, rect: PixelRect): Uint8Array {
    const data = ctx.getImageData(rect.x, rect.y, rect.width, rect.height).data;
    const plane = new Uint8Array(rect.width * rect.height);
    for (let i = 0; i < plane.length; i++) plane[i] = data[i * 4 + 3];
    return plane;
}

function imageSize(image: CanvasImageSource): { width: number; height: number } {
    const sized = image as { width?: unknown; height?: unknown };
    return {
        width: typeof sized.width === 'number' ? sized.width : 0,
        height: typeof sized.height === 'number' ? sized.height : 0
    };
}

/** The pixels of `inner` taken from the already-read pixels of `outer`, which contains it. */
function cropPixels(
    data: Uint8ClampedArray,
    outer: PixelRect,
    inner: PixelRect
): Uint8ClampedArray {
    const out = new Uint8ClampedArray(inner.width * inner.height * 4);
    for (let row = 0; row < inner.height; row++) {
        const from = ((inner.y - outer.y + row) * outer.width + (inner.x - outer.x)) * 4;
        out.set(data.subarray(from, from + inner.width * 4), row * inner.width * 4);
    }
    return out;
}

/**
 * Effect strength by coverage 0…255: the glow range stretches coverage (50 % is identity), then
 * the contour applies.
 */
function responseTable(shape: ContourShape, range = 50): Float32Array {
    const contour = contourTable(shape);
    if (range === 50) return contour;
    const table = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
        table[i] = contour[Math.round(Math.min(1, ((i / 255) * 50) / range) * 255)];
    }
    return table;
}

/** A straight-alpha pixel, channels and alpha in 0…1. */
type Pixel = Float64Array;

const mixBackdrop: [number, number, number] = [0, 0, 0];
const mixSource: [number, number, number] = [0, 0, 0];

/**
 * Applies paint onto a pixel in `mode`, using the W3C straight-alpha formula
 * `Co = [(1−αs)·αb·Cb + (1−αb)·αs·Cs + αs·αb·B] / αo`.
 */
function paintOver(px: Pixel, r: number, g: number, b: number, as: number, mode: BlendMode): void {
    if (as <= 0) return;
    const ab = px[3];
    const ao = as + ab * (1 - as);
    const own = (1 - as) * ab;
    if (mode === 'normal' || ab <= 0) {
        px[0] = (own * px[0] + as * r) / ao;
        px[1] = (own * px[1] + as * g) / ao;
        px[2] = (own * px[2] + as * b) / ao;
        px[3] = ao;
        return;
    }
    const bare = (1 - ab) * as;
    const mixed = as * ab;
    if (isSeparable(mode)) {
        const mr = mixChannel(mode, px[0], r);
        const mg = mixChannel(mode, px[1], g);
        const mb = mixChannel(mode, px[2], b);
        px[0] = (own * px[0] + bare * r + mixed * mr) / ao;
        px[1] = (own * px[1] + bare * g + mixed * mg) / ao;
        px[2] = (own * px[2] + bare * b + mixed * mb) / ao;
    } else {
        mixBackdrop[0] = px[0];
        mixBackdrop[1] = px[1];
        mixBackdrop[2] = px[2];
        mixSource[0] = r;
        mixSource[1] = g;
        mixSource[2] = b;
        const m = mixColor(mode, mixBackdrop, mixSource);
        for (let c = 0; c < 3; c++) {
            px[c] = (own * px[c] + bare * mixSource[c] + mixed * m[c]) / ao;
        }
    }
    px[3] = ao;
}

/** `out = from·(1 − t) + to·t` in premultiplied alpha. */
function lerpPixel(out: Pixel, from: Pixel, to: Pixel, t: number): void {
    const fa = from[3] * (1 - t);
    const ta = to[3] * t;
    const alpha = fa + ta;
    if (alpha <= 0) {
        out.fill(0);
        return;
    }
    for (let c = 0; c < 3; c++) out[c] = (from[c] * fa + to[c] * ta) / alpha;
    out[3] = alpha;
}

/** Paint color of an effect at a point: solid, gradient or pattern. */
type PaintSource = (out: Pixel, docX: number, docY: number) => void;

function solidPaint(color: string): PaintSource {
    const { r, g, b } = hexToRgb(color);
    return (out) => {
        out[0] = r / 255;
        out[1] = g / 255;
        out[2] = b / 255;
        out[3] = 1;
    };
}

/** The style's 256-position RGBA gradient table. */
export function styleGradientTable(gradient: StyleGradient): Uint8ClampedArray {
    return gradientTable(
        gradient.stops.map((stop) => ({
            offset: stop.position / 100,
            color: stop.color,
            opacity: stop.opacity / 100
        }))
    );
}

function gradientPaint(gradient: StyleGradient, frame: StyleFrame): PaintSource {
    const table = styleGradientTable(gradient);
    const positionAt = anchoredGradient(gradient.kind, gradient, {
        width: frame.documentWidth,
        height: frame.documentHeight
    });
    return (out, docX, docY) => {
        const position = positionAt(docX, docY);
        const index = Math.round(gradientT(position, gradient.reverse) * 255) * 4;
        out[0] = table[index] / 255;
        out[1] = table[index + 1] / 255;
        out[2] = table[index + 2] / 255;
        out[3] = table[index + 3] / 255;
    };
}

function patternPaint(id: Parameters<typeof patternSampler>[0], scale: number): PaintSource {
    const sampler = patternSampler(id, scale);
    const data = sampler.tile.data;
    return (out, docX, docY) => {
        const at = sampler.at(sampler.row(docY), docX);
        out[0] = data[at] / 255;
        out[1] = data[at + 1] / 255;
        out[2] = data[at + 2] / 255;
        out[3] = 1;
    };
}

function strokePaint(stroke: StrokeStyle, frame: StyleFrame): PaintSource {
    switch (stroke.fill) {
        case 'gradient':
            return gradientPaint(stroke.gradient, frame);
        case 'pattern':
            return patternPaint(stroke.pattern, stroke.patternScale);
        default:
            return solidPaint(stroke.color);
    }
}

/** Squared distances to the nearest seed (`f = 0`) on one axis (Felzenszwalb–Huttenlocher). */
function distance1d(
    f: Float64Array,
    offset: number,
    stride: number,
    n: number,
    d: Float64Array,
    v: Int32Array,
    z: Float64Array
): void {
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < n; q++) {
        const fq = f[offset + q * stride];
        if (fq === Infinity) continue;
        while (k >= 0) {
            const p = v[k];
            const fp = f[offset + p * stride];
            if (fp === Infinity) {
                k--;
                continue;
            }
            const s = (fq + q * q - (fp + p * p)) / (2 * q - 2 * p);
            if (s > z[k]) {
                k++;
                v[k] = q;
                z[k] = s;
                z[k + 1] = Infinity;
                break;
            }
            k--;
        }
        if (k < 0) {
            k = 0;
            v[0] = q;
            z[0] = -Infinity;
            z[1] = Infinity;
        }
    }
    if (f[offset + v[0] * stride] === Infinity) {
        for (let q = 0; q < n; q++) d[q] = Infinity;
    } else {
        k = 0;
        for (let q = 0; q < n; q++) {
            while (z[k + 1] < q) k++;
            const p = v[k];
            d[q] = (q - p) * (q - p) + f[offset + p * stride];
        }
    }
    for (let q = 0; q < n; q++) f[offset + q * stride] = d[q];
}

/** Euclidean distance in pixels from each pixel to the nearest one with `seed(i)`. */
function distanceField(width: number, height: number, seed: (i: number) => boolean): Float64Array {
    const f = new Float64Array(width * height);
    for (let i = 0; i < f.length; i++) f[i] = seed(i) ? 0 : Infinity;
    const longest = Math.max(width, height);
    const d = new Float64Array(longest);
    const v = new Int32Array(longest);
    const z = new Float64Array(longest + 1);
    for (let column = 0; column < width; column++) distance1d(f, column, width, height, d, v, z);
    for (let row = 0; row < height; row++) distance1d(f, row * width, 1, width, d, v, z);
    for (let i = 0; i < f.length; i++) f[i] = Math.sqrt(f[i]);
    return f;
}

/** Blurs a plane with a `2·radius + 1` window on both axes; the window is shorter at the edge. */
function boxBlur(plane: Float32Array, width: number, height: number, radius: number): void {
    if (radius < 1) return;
    const line = new Float32Array(Math.max(width, height));
    const pass = (offset: number, stride: number, n: number) => {
        for (let q = 0; q < n; q++) line[q] = plane[offset + q * stride];
        let sum = 0;
        let count = 0;
        for (let q = 0; q < Math.min(n, radius); q++) {
            sum += line[q];
            count++;
        }
        for (let q = 0; q < n; q++) {
            const enter = q + radius;
            if (enter < n) {
                sum += line[enter];
                count++;
            }
            const leave = q - radius - 1;
            if (leave >= 0) {
                sum -= line[leave];
                count--;
            }
            plane[offset + q * stride] = sum / count;
        }
    };
    for (let row = 0; row < height; row++) pass(row * width, 1, width);
    for (let column = 0; column < width; column++) pass(column, width, height);
}

/**
 * Recipe for the chisel-emboss relief height 0…1: `(signed distance to the opaque edge + lead) /
 * size`, then a mean window of radius `blur`. Smooth emboss uses the blurred alpha (`bevel`).
 */
export interface HeightsRecipe {
    size: number;
    lead: number;
    blur: number;
}

function heightsRecipe(bevel: BevelStyle, scale: number): HeightsRecipe {
    const size = Math.max(1, bevel.size * scale);
    const lead = bevel.kind === 'inner' ? 0 : bevel.kind === 'outer' ? size : size / 2;
    const rounding = bevel.technique === 'chiselSoft' ? Math.max(1, Math.round(size / 4)) : 0;
    return { size, lead, blur: rounding + Math.round(bevel.soften * scale) };
}

function chiselHeights(
    recipe: HeightsRecipe,
    alpha: (i: number) => number,
    box: PixelRect
): Float32Array {
    const count = box.width * box.height;
    const heights = new Float32Array(count);
    const { size, lead } = recipe;
    const inside = distanceField(box.width, box.height, (i) => alpha(i) < 128);
    const outside = distanceField(box.width, box.height, (i) => alpha(i) >= 128);
    for (let i = 0; i < count; i++) {
        const signed = alpha(i) >= 128 ? inside[i] - 0.5 : 0.5 - outside[i];
        heights[i] = Math.min(1, Math.max(0, (signed + lead) / size));
    }
    boxBlur(heights, box.width, box.height, recipe.blur);
    return heights;
}

/** Relief slope at a point relative to the light: > 0 is highlight, < 0 is shadow. */
function bevelShade(
    heights: Float32Array,
    box: PixelRect,
    column: number,
    row: number,
    slope: number,
    light: { x: number; y: number; z: number }
): number {
    const at = (x: number, y: number) =>
        heights[
            Math.max(0, Math.min(box.height - 1, y)) * box.width +
                Math.max(0, Math.min(box.width - 1, x))
        ];
    const gx = ((at(column + 1, row) - at(column - 1, row)) / 2) * slope;
    const gy = ((at(column, row + 1) - at(column, row - 1)) / 2) * slope;
    const length = Math.hypot(gx, gy, 1);
    return (-gx * light.x - gy * light.y + light.z) / length - light.z;
}

/** "Blend If" slider weight for a channel value 0…255: zero beyond the points, linear in splits. */
function blendIfTable({ black, white }: BlendIfRange): Float32Array {
    const table = new Float32Array(256);
    for (let value = 0; value < 256; value++) {
        if (value < black[0] || value > white[1]) continue;
        let weight = 1;
        if (value < black[1]) weight = (value - black[0]) / (black[1] - black[0]);
        if (value > white[0]) weight = Math.min(weight, (white[1] - value) / (white[1] - white[0]));
        table[value] = weight;
    }
    return table;
}

/** Color weight; straight alpha, channels 0…255. */
type BlendIfWeight = (r: number, g: number, b: number) => number;

/**
 * Pixel weight for one "Blend If" side: the product of channel weights, with gray as luma
 * `0.3·R + 0.59·G + 0.11·B`. `null` if the side hides nothing.
 */
function blendIfWeight(blendIf: BlendIf, side: 'layer' | 'underlying'): BlendIfWeight | null {
    const [gray, red, green, blue] = BLEND_IF_CHANNELS.map((key) => {
        const range = blendIf[key][side];
        return isNeutralBlendIfRange(range) ? null : blendIfTable(range);
    });
    if (!gray && !red && !green && !blue) return null;
    return (r, g, b) =>
        (gray ? gray[Math.round(0.3 * r + 0.59 * g + 0.11 * b)] : 1) *
        (red ? red[r] : 1) *
        (green ? green[g] : 1) *
        (blue ? blue[b] : 1);
}

/** A plain-object copy of the style; reading a reactive proxy in a 15 MP loop takes seconds. */
function plainStyle(style: LayerStyle): LayerStyle {
    return JSON.parse(JSON.stringify(style)) as LayerStyle;
}

/**
 * Effect alpha planes in the build frame, or their [`PlaneRecipe`]s. `bevel` is the smooth-emboss
 * height. `null` means the effect is off.
 */
export interface StylePlanes<P> {
    shadow: P | null;
    glow: P | null;
    outerStroke: P | null;
    innerStroke: P | null;
    satin: P | null;
    innerGlow: P | null;
    innerShadow: P | null;
    bevel: P | null;
}

export function mapPlanes<A, B>(
    planes: StylePlanes<A>,
    map: (plane: A, key: keyof StylePlanes<A>) => B | null
): StylePlanes<B> {
    const keys = Object.keys(planes) as (keyof StylePlanes<A>)[];
    return Object.fromEntries(
        keys.map((key) => {
            const plane = planes[key];
            return [key, plane === null ? null : map(plane, key)];
        })
    ) as unknown as StylePlanes<B>;
}

/** The layer in the build frame: straight color from `getImageData`, and a buffer in `box`. */
export interface StyleShape {
    box: PixelRect;
    content: Uint8ClampedArray;
    canvas: OffscreenCanvas;
}

/** Effect planes and chisel-emboss heights, built or as recipes. */
export interface StyleRelief<P, H> {
    planes: StylePlanes<P>;
    heights: H | null;
}

/** Builds planes and heights from recipes: canvas and JS for canvas, shaders for the GPU. */
export type ReliefBuilder<P, H> = (
    recipes: StyleRelief<PlaneRecipe, HeightsRecipe>,
    shape: StyleShape
) => StyleRelief<P, H>;

/** Planes from canvas operations (buffer alpha, one byte per pixel) and heights from JS. */
function canvasRelief(scratch: StyleScratch): ReliefBuilder<Uint8Array, Float32Array> {
    return (recipes, { box, content, canvas }) => {
        const work: Work = { take: (index) => scratch(index, box), rect: box };
        const draw = (ctx: Context) => copyRect(ctx, canvas, box, 0, 0);
        return {
            planes: mapPlanes(recipes.planes, (recipe) => {
                const ctx = canvasPlane(work, recipe, draw, PLANE_COLOR);
                return ctx && alphaPlane(ctx, box);
            }),
            heights:
                recipes.heights && chiselHeights(recipes.heights, (i) => content[i * 4 + 3], box)
        };
    };
}

/** Effect strength from a plane byte: range and contour, plus gloss for emboss. */
export interface StyleResponses {
    shadow: Float32Array;
    glow: Float32Array;
    innerShadow: Float32Array;
    innerGlow: Float32Array;
    satin: Float32Array;
    gloss: Float32Array;
}

/**
 * What per-pixel compositing of a styled layer needs from canvas and style, except the backdrop.
 * The canvas and GPU composites share it and differ only in the per-pixel formula.
 */
export interface StylePass<P, H> extends StyleRelief<P, H> {
    /** Plain copy of the style, not the store proxy. */
    style: LayerStyle;
    /** Build frame: the layer's opaque part grown by the style reach. */
    box: PixelRect;
    /** Straight-alpha layer pixels in `box`, as `getImageData` returns them. */
    content: Uint8ClampedArray;
    bevelInside: boolean;
    bevelOutside: boolean;
    /** Direction toward the emboss light. */
    light: { x: number; y: number; z: number };
    slope: number;
    lit: number;
    dark: number;
    /** Gloss offset in target pixels. */
    satinShift: { x: number; y: number };
    responses: StyleResponses;
}

/** Effects the build needs: outer (shadow, glow, outside stroke, outer emboss) and inner. */
export interface StyleParts {
    exterior: boolean;
    interior: boolean;
}

/** Build frame, layer pixels, effect planes and tables; `null` if the layer is empty there. */
export function prepareStylePass<P, H>(
    source: PlacedPixels,
    layerStyle: LayerStyle,
    frame: StyleFrame,
    scratch: StyleScratch,
    parts: StyleParts,
    build: ReliefBuilder<P, H>
): StylePass<P, H> | null {
    const style = plainStyle(layerStyle);
    const { area, scale } = frame;
    const size = imageSize(source.image);
    const layerRect = intersectRect(
        { x: source.x, y: source.y, width: size.width, height: size.height },
        area
    );
    if (!layerRect) return null;
    const reach = Math.ceil(reachOf(style) * scale) + 1;
    const readRect = intersectRect(grownRect(layerRect, reach), area);
    const reader = readRect && scratch(3, readRect);
    if (!readRect || !reader) return null;
    drawPlaced(reader, source);
    const read = reader.getImageData(readRect.x, readRect.y, readRect.width, readRect.height).data;
    const bounds = alphaBounds(read, readRect);
    const box = bounds && intersectRect(grownRect(bounds, reach), area);
    if (!box) return null;
    const content = cropPixels(read, readRect, box);
    const { dropShadow, outerGlow, innerShadow, innerGlow, satin, stroke, bevel } = style;
    const { exterior, interior } = parts;

    let outerStroke: PlaneRecipe | null = null;
    let innerStroke: PlaneRecipe | null = null;
    if (stroke.enabled) {
        const total = Math.max(1, Math.round(stroke.width * scale));
        if (exterior && stroke.position !== 'inside') {
            outerStroke = grownRecipe(
                'solid',
                outerStrokeSteps(total, stroke.position === 'center')
            );
        }
        if (interior && stroke.position !== 'outside') {
            const steps =
                stroke.position === 'inside' ? total : total - outerStrokeSteps(total, true);
            innerStroke = grownRecipe('outside', steps);
        }
    }
    const innerShadowLight = lightOf(innerShadow, frame.light.altitude, frame.light);
    const bevelInside = interior && bevel.enabled && bevel.kind !== 'outer';
    const bevelOutside = exterior && bevel.enabled && bevel.kind !== 'inner';
    const blur = (bevel.size + bevel.soften) * scale;
    const bevelUsed = bevelInside || bevelOutside;

    const planes: StylePlanes<PlaneRecipe> = {
        shadow:
            exterior && dropShadow.enabled
                ? blurRecipe(
                      'solid',
                      dropShadow.size * scale,
                      dropShadow.spread,
                      shadowOffset(style, frame)
                  )
                : null,
        glow:
            exterior && outerGlow.enabled
                ? blurRecipe('solid', outerGlow.size * scale, outerGlow.spread)
                : null,
        outerStroke,
        innerStroke,
        satin: interior && satin.enabled ? blurRecipe('solid', satin.size * scale, 0) : null,
        innerGlow:
            interior && innerGlow.enabled
                ? blurRecipe('outside', innerGlow.size * scale, innerGlow.choke)
                : null,
        innerShadow:
            interior && innerShadow.enabled
                ? blurRecipe(
                      'outside',
                      innerShadow.size * scale,
                      innerShadow.choke,
                      awayFromLight(innerShadowLight.angle, innerShadow.distance * scale)
                  )
                : null,
        bevel: bevelUsed && bevel.technique === 'smooth' ? blurRecipe('solid', blur, 0) : null
    };
    const heights = bevelUsed && bevel.technique !== 'smooth' ? heightsRecipe(bevel, scale) : null;
    const relief = build({ planes, heights }, { box, content, canvas: reader.canvas });
    const bevelLight = lightOf(bevel, bevel.altitude, frame.light);
    const azimuth = (bevelLight.angle * Math.PI) / 180;
    const altitude = (bevelLight.altitude * Math.PI) / 180;
    const light = {
        x: Math.cos(azimuth) * Math.cos(altitude),
        y: -Math.sin(azimuth) * Math.cos(altitude),
        z: Math.sin(altitude)
    };
    const slope =
        (bevel.depth / 100) * Math.max(1, blur * 1.25) * (bevel.direction === 'up' ? 1 : -1);
    const satinShift = awayFromLight(satin.angle, (satin.distance * scale) / 2);

    return {
        style,
        box,
        content,
        ...relief,
        bevelInside,
        bevelOutside,
        light,
        slope,
        lit: Math.max(0.05, 1 - light.z),
        dark: Math.max(0.05, light.z),
        satinShift: { x: Math.round(satinShift.x), y: Math.round(satinShift.y) },
        responses: {
            shadow: responseTable(dropShadow),
            glow: responseTable(outerGlow, outerGlow.range),
            innerShadow: responseTable(innerShadow),
            innerGlow: responseTable(innerGlow, innerGlow.range),
            satin: responseTable(satin),
            gloss: contourTable(bevel)
        }
    };
}

interface PassOptions {
    /** Whether to place outer effects and knock them out under the shape. */
    exterior: boolean;
    /** Whether to place the layer pixels with fill and the inner effects. */
    interior: boolean;
    mode: BlendMode;
    /** Layer opacity, 0…1. */
    opacity: number;
    channels: StyleChannels;
    /** Ready content (a clip base with its series) in place of layer pixels and inner effects. */
    body: PlacedPixels | null;
}

/**
 * Per-pixel compositing of a styled layer into `target`, over the layer's opaque frame grown by
 * the style reach. Dissolve places the interior whole or not at all; "Blend If" weights the
 * interior coverage by layer and backdrop color. Outer effects ignore both and the layer mode.
 */
function stylePass(
    target: Context,
    source: PlacedPixels,
    layerStyle: LayerStyle,
    frame: StyleFrame,
    scratch: StyleScratch,
    options: PassOptions
): void {
    const pass = prepareStylePass(
        source,
        layerStyle,
        frame,
        scratch,
        { exterior: options.exterior, interior: options.interior && !options.body },
        canvasRelief(scratch)
    );
    if (!pass) return;
    const { style, box, content, bevelInside, bevelOutside, light, slope, lit, dark } = pass;
    const { scale } = frame;
    const smooth = pass.planes.bevel;
    const heights = smooth ? Float32Array.from(smooth, (value) => value / 255) : pass.heights;

    let body: Uint8ClampedArray | null = null;
    if (options.body) {
        const bodyCtx = scratch(0, box);
        if (!bodyCtx) return;
        drawPlaced(bodyCtx, options.body);
        body = bodyCtx.getImageData(box.x, box.y, box.width, box.height).data;
    }

    const backdropImage = target.getImageData(box.x, box.y, box.width, box.height);
    const backdrop = backdropImage.data;
    const {
        dropShadow,
        outerGlow,
        innerShadow,
        innerGlow,
        satin,
        stroke,
        bevel,
        colorOverlay,
        gradientOverlay,
        patternOverlay
    } = style;
    const {
        shadow: shadowPlane,
        glow: glowPlane,
        outerStroke: outerStrokePlane,
        innerStroke: innerStrokePlane,
        satin: satinPlane,
        innerGlow: innerGlowPlane,
        innerShadow: innerShadowPlane
    } = pass.planes;
    const gloss = pass.responses.gloss;
    const highlight = solidPaint(bevel.highlightColor);
    const lowlight = solidPaint(bevel.shadowColor);

    const shadowResponse = pass.responses.shadow;
    const glowResponse = pass.responses.glow;
    const innerShadowResponse = pass.responses.innerShadow;
    const innerGlowResponse = pass.responses.innerGlow;
    const satinResponse = pass.responses.satin;
    const shadowPaint = solidPaint(dropShadow.color);
    const glowPaint = solidPaint(outerGlow.color);
    const innerShadowPaint = solidPaint(innerShadow.color);
    const innerGlowPaint = solidPaint(innerGlow.color);
    const satinPaint = solidPaint(satin.color);
    const colorPaint = solidPaint(colorOverlay.color);
    const overlayGradient = gradientOverlay.enabled ? gradientPaint(gradientOverlay, frame) : null;
    const overlayPattern = patternOverlay.enabled
        ? patternPaint(patternOverlay.pattern, patternOverlay.scale)
        : null;
    const strokeFill = strokePaint(stroke, frame);
    const satinX = pass.satinShift.x;
    const satinY = pass.satinShift.y;

    const fill = style.fillOpacity / 100;
    const group = style.blendInteriorAsGroup;
    const { opacity } = options;
    const dissolve = options.mode === 'dissolve';
    const mode: BlendMode = dissolve ? 'normal' : options.mode;
    const channels = { ...options.channels };
    const layerWeight = blendIfWeight(style.blendIf, 'layer');
    const underlyingWeight = blendIfWeight(style.blendIf, 'underlying');

    const before: Pixel = new Float64Array(4);
    const inner: Pixel = new Float64Array(4);
    const knocked: Pixel = new Float64Array(4);
    const layer: Pixel = new Float64Array(4);
    const paint: Pixel = new Float64Array(4);
    const result: Pixel = new Float64Array(4);

    /** Places effect paint with `coverage` and the effect opacity. */
    const lay = (
        into: Pixel,
        source: PaintSource,
        docX: number,
        docY: number,
        coverage: number,
        effectOpacity: number,
        effectMode: BlendMode
    ) => {
        if (coverage <= 0) return;
        source(paint, docX, docY);
        const amount = paint[3] * coverage * effectOpacity;
        if (effectMode === 'dissolve') {
            if (dissolves(Math.floor(docX), Math.floor(docY), amount)) {
                paintOver(into, paint[0], paint[1], paint[2], 1, 'normal');
            }
            return;
        }
        paintOver(into, paint[0], paint[1], paint[2], amount, effectMode);
    };
    const shade = (into: Pixel, amount: number, docX: number, docY: number) => {
        if (amount > 0) {
            const strength = gloss[Math.round(Math.min(1, amount / lit) * 255)];
            lay(
                into,
                highlight,
                docX,
                docY,
                strength,
                bevel.highlightOpacity / 100,
                bevel.highlightMode
            );
        } else if (amount < 0) {
            const strength = gloss[Math.round(Math.min(1, -amount / dark) * 255)];
            lay(into, lowlight, docX, docY, strength, bevel.shadowOpacity / 100, bevel.shadowMode);
        }
    };
    const sampleSatin = (plane: Uint8Array, column: number, row: number) =>
        column < 0 || row < 0 || column >= box.width || row >= box.height
            ? 0
            : plane[row * box.width + column] / 255;
    const withNoise = (value: number, amount: number, docX: number, docY: number, salt: number) =>
        amount > 0
            ? value * (1 - (amount / 100) * noiseAt(Math.floor(docX), Math.floor(docY), salt))
            : value;

    /** Effects that "Blend Interior Effects as Group" places on the layer pixels. */
    const groupEffects = (
        into: Pixel,
        i: number,
        column: number,
        row: number,
        docX: number,
        docY: number
    ) => {
        if (overlayPattern) {
            lay(
                into,
                overlayPattern,
                docX,
                docY,
                1,
                patternOverlay.opacity / 100,
                patternOverlay.blendMode
            );
        }
        if (overlayGradient) {
            lay(
                into,
                overlayGradient,
                docX,
                docY,
                1,
                gradientOverlay.opacity / 100,
                gradientOverlay.blendMode
            );
        }
        if (colorOverlay.enabled) {
            lay(
                into,
                colorPaint,
                docX,
                docY,
                1,
                colorOverlay.opacity / 100,
                colorOverlay.blendMode
            );
        }
        if (satinPlane) {
            const value = Math.abs(
                sampleSatin(satinPlane, column + satinX, row + satinY) -
                    sampleSatin(satinPlane, column - satinX, row - satinY)
            );
            const strength = satinResponse[Math.round(value * 255)];
            lay(
                into,
                satinPaint,
                docX,
                docY,
                satin.invert ? 1 - strength : strength,
                satin.opacity / 100,
                satin.blendMode
            );
        }
        if (innerGlowPlane) {
            const value = innerGlowPlane[i];
            const strength = innerGlowResponse[innerGlow.source === 'edge' ? value : 255 - value];
            lay(
                into,
                innerGlowPaint,
                docX,
                docY,
                withNoise(strength, innerGlow.noise, docX, docY, 3),
                innerGlow.opacity / 100,
                innerGlow.blendMode
            );
        }
    };

    for (let row = 0; row < box.height; row++) {
        const docY = frame.y + (box.y + row + 0.5) / scale;
        for (let column = 0; column < box.width; column++) {
            const i = row * box.width + column;
            const p = i * 4;
            const alpha = content[p + 3] / 255;
            if (
                alpha === 0 &&
                !bevelOutside &&
                !shadowPlane?.[i] &&
                !glowPlane?.[i] &&
                !outerStrokePlane?.[i]
            ) {
                continue;
            }
            const docX = frame.x + (box.x + column + 0.5) / scale;

            before[0] = backdrop[p] / 255;
            before[1] = backdrop[p + 1] / 255;
            before[2] = backdrop[p + 2] / 255;
            before[3] = backdrop[p + 3] / 255;
            inner.set(before);

            if (shadowPlane && !dropShadow.knockout && shadowPlane[i] > 0) {
                const strength = withNoise(
                    shadowResponse[shadowPlane[i]],
                    dropShadow.noise,
                    docX,
                    docY,
                    1
                );
                lay(
                    inner,
                    shadowPaint,
                    docX,
                    docY,
                    strength,
                    dropShadow.opacity / 100,
                    dropShadow.blendMode
                );
            }
            knocked.set(inner);
            if (shadowPlane && dropShadow.knockout && shadowPlane[i] > 0) {
                const strength = withNoise(
                    shadowResponse[shadowPlane[i]],
                    dropShadow.noise,
                    docX,
                    docY,
                    1
                );
                lay(
                    knocked,
                    shadowPaint,
                    docX,
                    docY,
                    strength,
                    dropShadow.opacity / 100,
                    dropShadow.blendMode
                );
            }
            if (glowPlane && glowPlane[i] > 0) {
                const strength = withNoise(
                    glowResponse[glowPlane[i]],
                    outerGlow.noise,
                    docX,
                    docY,
                    2
                );
                lay(
                    knocked,
                    glowPaint,
                    docX,
                    docY,
                    strength,
                    outerGlow.opacity / 100,
                    outerGlow.blendMode
                );
            }
            if (outerStrokePlane && outerStrokePlane[i] > 0) {
                lay(
                    knocked,
                    strokeFill,
                    docX,
                    docY,
                    outerStrokePlane[i] / 255,
                    stroke.opacity / 100,
                    stroke.blendMode
                );
            }
            if (heights && bevelOutside && alpha < 1) {
                const amount = bevelShade(heights, box, column, row, slope, light);
                shade(knocked, bevel.kind === 'pillow' ? -amount : amount, docX, docY);
            }

            let layerOpacity = opacity;
            let coverage = alpha;
            if (coverage > 0 && layerWeight) {
                coverage *= layerWeight(content[p], content[p + 1], content[p + 2]);
            }
            if (coverage > 0 && underlyingWeight) {
                coverage *= underlyingWeight(backdrop[p], backdrop[p + 1], backdrop[p + 2]);
            }
            if (coverage > 0 && (options.interior || body)) {
                const cellX = Math.floor(docX);
                const cellY = Math.floor(docY);
                const bodyFill = dissolve
                    ? Number(dissolves(cellX, cellY, coverage * opacity * fill))
                    : fill;
                if (body) {
                    const covered = Math.min(1, body[p + 3] / 255 / alpha);
                    paintOver(
                        inner,
                        body[p] / 255,
                        body[p + 1] / 255,
                        body[p + 2] / 255,
                        covered,
                        mode
                    );
                } else {
                    layer[0] = content[p] / 255;
                    layer[1] = content[p + 1] / 255;
                    layer[2] = content[p + 2] / 255;
                    layer[3] = 1;
                    if (group) {
                        groupEffects(layer, i, column, row, docX, docY);
                        paintOver(inner, layer[0], layer[1], layer[2], bodyFill, mode);
                    } else {
                        paintOver(inner, layer[0], layer[1], layer[2], bodyFill, mode);
                        groupEffects(inner, i, column, row, docX, docY);
                    }
                    if (innerShadowPlane && innerShadowPlane[i] > 0) {
                        const strength = withNoise(
                            innerShadowResponse[innerShadowPlane[i]],
                            innerShadow.noise,
                            docX,
                            docY,
                            4
                        );
                        lay(
                            inner,
                            innerShadowPaint,
                            docX,
                            docY,
                            strength,
                            innerShadow.opacity / 100,
                            innerShadow.blendMode
                        );
                    }
                    if (innerStrokePlane && innerStrokePlane[i] > 0) {
                        lay(
                            inner,
                            strokeFill,
                            docX,
                            docY,
                            innerStrokePlane[i] / 255,
                            stroke.opacity / 100,
                            stroke.blendMode
                        );
                    }
                    if (heights && bevelInside) {
                        shade(
                            inner,
                            bevelShade(heights, box, column, row, slope, light),
                            docX,
                            docY
                        );
                    }
                }
                if (!dissolve) {
                    lerpPixel(result, knocked, inner, coverage);
                } else if (dissolves(cellX, cellY, coverage * opacity)) {
                    result.set(inner);
                    layerOpacity = 1;
                } else {
                    result.set(knocked);
                }
            } else {
                result.set(knocked);
            }

            if (layerOpacity < 1) lerpPixel(result, before, result, layerOpacity);
            if (!channels.red) result[0] = before[0];
            if (!channels.green) result[1] = before[1];
            if (!channels.blue) result[2] = before[2];

            backdrop[p] = Math.round(result[0] * 255);
            backdrop[p + 1] = Math.round(result[1] * 255);
            backdrop[p + 2] = Math.round(result[2] * 255);
            backdrop[p + 3] = Math.round(result[3] * 255);
        }
    }
    target.putImageData(backdropImage, box.x, box.y);
}

/**
 * Draws the layer pixels with fill and inner effects, without the backdrop, into a clear target.
 * This is a clip base's content; the series goes on top.
 */
export function drawStyledBody(
    target: Context,
    source: PlacedPixels,
    style: LayerStyle,
    frame: StyleFrame,
    scratch: StyleScratch
): void {
    if (bodyIsPlain(style)) {
        drawPlaced(target, source);
        return;
    }
    stylePass(target, source, style, frame, scratch, {
        exterior: false,
        interior: true,
        mode: 'normal',
        opacity: 1,
        channels: { red: true, green: true, blue: true },
        body: null
    });
}

/**
 * Places a styled layer onto `target`. `source` holds the layer pixels under its mask, from which
 * shape and effects are built; `body` replaces them for a clip base (see [`drawStyledBody`]).
 */
export function placeStyledLayer(
    target: Context,
    source: PlacedPixels,
    style: LayerStyle,
    frame: StyleFrame,
    scratch: StyleScratch,
    blend: LayerBlend,
    body: PlacedPixels | null = null
): void {
    const opacity = blend.opacity / 100;
    if (opacity <= 0) return;
    if (!canvasOnly(style, blend.mode)) {
        stylePass(target, source, style, frame, scratch, {
            exterior: true,
            interior: true,
            mode: blend.mode,
            opacity,
            channels: style.channels,
            body
        });
        return;
    }

    const size = imageSize(source.image);
    const reach = Math.ceil(reachOf(style) * frame.scale) + 1;
    const rect = intersectRect(
        grownRect({ x: source.x, y: source.y, width: size.width, height: size.height }, reach),
        frame.area
    );
    if (!rect) return;
    let before: Context | null = null;
    if (opacity < 1) {
        before = scratch(3, rect);
        if (!before) return;
        copyRect(before, target.canvas, rect, 0, 0);
    }
    drawOuterEffects(target, source, style, frame, {
        take: (index) => scratch(index, rect),
        rect
    });
    drawPlaced(target, body ?? source);
    if (before) mixWithBefore(target, before, opacity, rect);
}
