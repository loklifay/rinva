import type {
    Point,
    SelectionBounds,
    SelectionData,
    SelectionMask,
    SelectionMode
} from '#lib/types/designer.js';

/** Rasterizes selections into coverage masks without a canvas. */

/** Sub-scanlines per pixel when anti-aliasing. */
const SUBSCANLINES = 4;

/** A pixel is inside the selection from half coverage. */
export const INSIDE_THRESHOLD = 128;

type SpanSink = (x0: number, x1: number) => void;
type SpanSource = (y: number, emit: SpanSink) => void;

export function createMask(width: number, height: number, fill = 0): SelectionMask {
    const data = new Uint8Array(width * height);
    if (fill !== 0) data.fill(fill);
    return { width, height, data };
}

export function cloneMask(mask: SelectionMask): SelectionMask {
    return { width: mask.width, height: mask.height, data: new Uint8Array(mask.data) };
}

/** Adds coverage of span `[x0, x1)` with `weight`; end pixels get their covered fraction. */
function addSpan(row: Float32Array, x0: number, x1: number, weight: number): void {
    const width = row.length;
    const left = Math.max(0, x0);
    const right = Math.min(width, x1);
    if (right <= left) return;

    const first = Math.floor(left);
    const last = Math.ceil(right) - 1;
    if (first === last) {
        row[first] += (right - left) * weight;
        return;
    }
    row[first] += (first + 1 - left) * weight;
    for (let x = first + 1; x < last; x++) row[x] += weight;
    row[last] += (right - last) * weight;
}

/**
 * Shared sub-scanline rasterizer. Pixel values only rise, so several shapes can be filled into one
 * mask. Without anti-aliasing span ends are rounded to pixel borders.
 */
function fillSpans(
    mask: SelectionMask,
    extent: SelectionBounds,
    antiAlias: boolean,
    spansAt: SpanSource
): void {
    const { width, height, data } = mask;
    const y0 = Math.max(0, Math.floor(extent.y));
    const y1 = Math.min(height, Math.ceil(extent.y + extent.height));
    const x0 = Math.max(0, Math.floor(extent.x));
    const x1 = Math.min(width, Math.ceil(extent.x + extent.width));
    if (y1 <= y0 || x1 <= x0) return;

    const samples = antiAlias ? SUBSCANLINES : 1;
    const row = new Float32Array(x1 - x0);
    const weight = 1 / samples;
    const emit: SpanSink = antiAlias
        ? (a, b) => addSpan(row, a - x0, b - x0, weight)
        : (a, b) => addSpan(row, Math.round(a) - x0, Math.round(b) - x0, weight);

    for (let y = y0; y < y1; y++) {
        row.fill(0);
        for (let s = 0; s < samples; s++) {
            spansAt(y + (s + 0.5) / samples, emit);
        }
        const base = y * width + x0;
        for (let x = 0; x < row.length; x++) {
            const value = row[x];
            if (value <= 0) continue;
            const level = value >= 1 ? 255 : Math.round(value * 255);
            if (level > data[base + x]) data[base + x] = level;
        }
    }
}

function rectSpans(b: SelectionBounds): SpanSource {
    const top = b.y;
    const bottom = b.y + b.height;
    const left = b.x;
    const right = b.x + b.width;
    return (y, emit) => {
        if (y >= top && y < bottom) emit(left, right);
    };
}

function ellipseSpans(b: SelectionBounds): SpanSource {
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const rx = b.width / 2;
    const ry = b.height / 2;
    return (y, emit) => {
        if (rx <= 0 || ry <= 0) return;
        const dy = (y - cy) / ry;
        if (dy <= -1 || dy >= 1) return;
        const dx = rx * Math.sqrt(1 - dy * dy);
        emit(cx - dx, cx + dx);
    };
}

/** Non-zero winding rule, as canvas `fill()`: a lasso self-intersection loop stays inside. */
function polygonSpans(points: Point[]): SpanSource {
    const edges: { x0: number; y0: number; x1: number; y1: number; dir: number }[] = [];
    for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        if (a.y === b.y) continue;
        edges.push({ x0: a.x, y0: a.y, x1: b.x, y1: b.y, dir: b.y > a.y ? 1 : -1 });
    }

    const crossings: { x: number; dir: number }[] = [];
    return (y, emit) => {
        crossings.length = 0;
        for (const e of edges) {
            const ymin = Math.min(e.y0, e.y1);
            const ymax = Math.max(e.y0, e.y1);
            if (y < ymin || y >= ymax) continue;
            const t = (y - e.y0) / (e.y1 - e.y0);
            crossings.push({ x: e.x0 + t * (e.x1 - e.x0), dir: e.dir });
        }
        if (crossings.length < 2) return;
        crossings.sort((a, b) => a.x - b.x);

        let winding = 0;
        let start = 0;
        for (const crossing of crossings) {
            const before = winding;
            winding += crossing.dir;
            if (before === 0 && winding !== 0) start = crossing.x;
            else if (before !== 0 && winding === 0) emit(start, crossing.x);
        }
    };
}

function blurRadius(radius: number): number {
    return Math.max(1, Math.round(radius));
}

/** Pixels a feather of `radius` spreads coverage past the shape. */
export function featherReach(radius: number): number {
    return 2 * blurRadius(radius) + 1;
}

/** Blurs the mask with four box passes approximating a Gaussian. */
export function blurMask(mask: SelectionMask, radius: number): SelectionMask {
    const r = blurRadius(radius);
    const { width, height } = mask;
    const out = createMask(width, height);
    out.data.set(mask.data);

    const content = maskBounds(mask);
    if (!content) return out;

    const reach = featherReach(radius);
    const x0 = Math.max(0, content.x - reach);
    const y0 = Math.max(0, content.y - reach);
    const x1 = Math.min(width, content.x + content.width + reach);
    const y1 = Math.min(height, content.y + content.height + reach);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return out;

    const size = w * h;
    let src = new Float32Array(size);
    let dst = new Float32Array(size);
    for (let y = 0; y < h; y++) {
        const from = (y0 + y) * width + x0;
        const to = y * w;
        for (let x = 0; x < w; x++) src[to + x] = mask.data[from + x];
    }

    for (const horizontal of [true, false, true, false]) {
        if (horizontal) boxBlurH(src, dst, w, h, r);
        else boxBlurV(src, dst, w, h, r);
        const swap = src;
        src = dst;
        dst = swap;
    }

    for (let y = 0; y < h; y++) {
        const from = y * w;
        const to = (y0 + y) * width + x0;
        for (let x = 0; x < w; x++) {
            const v = src[from + x];
            out.data[to + x] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
        }
    }
    return out;
}

function boxBlurH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
    const d = 2 * r + 1;
    for (let y = 0; y < h; y++) {
        const row = y * w;
        let sum = 0;
        for (let x = -r; x <= r; x++) sum += src[row + Math.max(0, Math.min(x, w - 1))];
        for (let x = 0; x < w; x++) {
            dst[row + x] = sum / d;
            sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
        }
    }
}

function boxBlurV(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
    const d = 2 * r + 1;
    for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let y = -r; y <= r; y++) sum += src[Math.max(0, Math.min(y, h - 1)) * w + x];
        for (let y = 0; y < h; y++) {
            dst[y * w + x] = sum / d;
            sum += src[Math.min(h - 1, y + r + 1) * w + x] - src[Math.max(0, y - r) * w + x];
        }
    }
}

function invertMask(mask: SelectionMask): void {
    const { data } = mask;
    for (let i = 0; i < data.length; i++) data[i] = 255 - data[i];
}

/** A mask of another size is cropped or zero-padded; it is anchored to document pixels. */
function refitMask(mask: SelectionMask, width: number, height: number): SelectionMask {
    if (mask.width === width && mask.height === height) return mask;
    const out = createMask(width, height);
    const rows = Math.min(height, mask.height);
    const cols = Math.min(width, mask.width);
    for (let y = 0; y < rows; y++) {
        out.data.set(mask.data.subarray(y * mask.width, y * mask.width + cols), y * width);
    }
    return out;
}

function pointsExtent(points: readonly Point[]): SelectionBounds {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const p of points) {
        if (p.x < left) left = p.x;
        if (p.x > right) right = p.x;
        if (p.y < top) top = p.y;
        if (p.y > bottom) bottom = p.y;
    }
    return { x: left, y: top, width: right - left, height: bottom - top };
}

function buildMask(sel: SelectionData, width: number, height: number): SelectionMask {
    let mask: SelectionMask;

    if (sel.type === 'mask' && sel.mask) {
        const source: SelectionMask = {
            width: sel.mask.width,
            height: sel.mask.height,
            data: sel.mask.data
        };
        const fitted = refitMask(source, width, height);
        // Inversion edits in place, so the shared source buffer is cloned.
        mask = sel.inverted && fitted.data === sel.mask.data ? cloneMask(fitted) : fitted;
    } else {
        mask = createMask(width, height);
        const antiAlias = sel.antiAlias;
        const b = sel.bounds;
        if (sel.type === 'ellipse') {
            fillSpans(mask, b, antiAlias, ellipseSpans(b));
        } else if ((sel.type === 'lasso' || sel.type === 'polygon') && sel.path) {
            const points = sel.path.points;
            if (points.length >= 3) {
                fillSpans(mask, pointsExtent(points), antiAlias, polygonSpans(points));
            }
        } else {
            fillSpans(mask, b, antiAlias, rectSpans(b));
        }
    }

    if (sel.feather > 0) mask = blurMask(mask, sel.feather);
    if (sel.inverted) invertMask(mask);
    return mask;
}

const maskCache = new WeakMap<
    SelectionData,
    { width: number; height: number; mask: SelectionMask }
>();

/** Selection mask at canvas size, cached per selection object, so selections are immutable. */
export function rasterizeSelection(
    sel: SelectionData,
    width: number,
    height: number
): SelectionMask {
    const cached = maskCache.get(sel);
    if (cached && cached.width === width && cached.height === height) return cached.mask;

    const mask = buildMask(sel, width, height);
    maskCache.set(sel, { width, height, mask });
    return mask;
}

export function combineMasks(
    base: SelectionMask,
    addition: SelectionMask,
    mode: SelectionMode
): SelectionMask {
    if (mode === 'new') return addition;

    const out = createMask(base.width, base.height);
    const a = base.data;
    const b = addition.data;
    for (let i = 0; i < a.length; i++) {
        const av = a[i];
        const bv = b[i];
        out.data[i] =
            mode === 'add'
                ? Math.max(av, bv)
                : mode === 'subtract'
                  ? Math.round((av * (255 - bv)) / 255)
                  : Math.round((av * bv) / 255);
    }
    return out;
}

/** Whole mask pixels covered by `within`, or the whole mask. */
export function scanRegion(
    mask: SelectionMask,
    within: SelectionBounds | undefined
): { left: number; top: number; right: number; bottom: number } {
    const { width, height } = mask;
    if (!within) return { left: 0, top: 0, right: width, bottom: height };
    return {
        left: Math.max(0, Math.floor(within.x)),
        top: Math.max(0, Math.floor(within.y)),
        right: Math.min(width, Math.ceil(within.x + within.width)),
        bottom: Math.min(height, Math.ceil(within.y + within.height))
    };
}

/** Bounds of non-zero coverage; `within` limits the scan to where coverage can exist. */
export function maskBounds(mask: SelectionMask, within?: SelectionBounds): SelectionBounds | null {
    const { width, height, data } = mask;
    const { left, top, right, bottom } = scanRegion(mask, within);
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    for (let y = top; y < bottom; y++) {
        const base = y * width;
        for (let x = left; x < right; x++) {
            if (data[base + x] === 0) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }

    if (maxX < minX || maxY < minY) return null;
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/** Selection area in pixels; partial coverage counts fractionally. */
export function maskArea(mask: SelectionMask): number {
    let sum = 0;
    for (let i = 0; i < mask.data.length; i++) sum += mask.data[i];
    return Math.round(sum / 255);
}

/** Moves the selection; a raster mask is copied since selections are immutable and shared. */
export function translateSelection(sel: SelectionData, dx: number, dy: number): SelectionData {
    const bounds = {
        x: sel.bounds.x + dx,
        y: sel.bounds.y + dy,
        width: sel.bounds.width,
        height: sel.bounds.height
    };

    if (sel.type === 'mask' && sel.mask) {
        const shift = createMask(sel.mask.width, sel.mask.height);
        const stepX = Math.round(dx);
        const stepY = Math.round(dy);
        for (let y = 0; y < sel.mask.height; y++) {
            const target = y + stepY;
            if (target < 0 || target >= sel.mask.height) continue;
            for (let x = 0; x < sel.mask.width; x++) {
                const tx = x + stepX;
                if (tx < 0 || tx >= sel.mask.width) continue;
                shift.data[target * sel.mask.width + tx] = sel.mask.data[y * sel.mask.width + x];
            }
        }
        return { ...sel, bounds, mask: shift };
    }

    if (sel.path) {
        return {
            ...sel,
            bounds,
            path: {
                ...sel.path,
                points: sel.path.points.map((p) => ({ x: p.x + dx, y: p.y + dy }))
            }
        };
    }

    return { ...sel, bounds };
}

/** Selection from a finished mask; an empty mask gives `null`. */
export function selectionFromMask(
    mask: SelectionMask,
    antiAlias: boolean,
    within?: SelectionBounds
): SelectionData | null {
    const bounds = maskBounds(mask, within);
    if (!bounds) return null;
    // Feather and inversion are already baked into the mask.
    return { type: 'mask', bounds, mask, feather: 0, antiAlias, inverted: false };
}

function liesWithin(bounds: SelectionBounds, width: number, height: number): boolean {
    return (
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= width &&
        bounds.y + bounds.height <= height
    );
}

/**
 * Selection clipped to the `width`×`height` canvas; `null` if nothing remains. A rectangle stays
 * a rectangle; an ellipse, lasso or polygon that crosses the edge is baked into a mask.
 */
export function fitSelection(
    sel: SelectionData | null,
    width: number,
    height: number
): SelectionData | null {
    if (!sel) return null;
    const sized = sel.type !== 'mask' || (sel.mask?.width === width && sel.mask.height === height);
    if (sized && liesWithin(sel.bounds, width, height)) return sel;

    if (sel.type === 'rectangle') {
        const x = Math.max(0, sel.bounds.x);
        const y = Math.max(0, sel.bounds.y);
        const right = Math.min(width, sel.bounds.x + sel.bounds.width);
        const bottom = Math.min(height, sel.bounds.y + sel.bounds.height);
        if (right > x && bottom > y) {
            return { ...sel, bounds: { x, y, width: right - x, height: bottom - y } };
        }
        if (!sel.inverted) return null;
    }
    return selectionFromMask(
        rasterizeSelection(sel, width, height),
        sel.antiAlias,
        coverageExtent(sel)
    );
}

/**
 * Where coverage can lie: shape bounds plus feather reach, anywhere if inverted. A mask's
 * `bounds` must cover all its non-zero pixels.
 */
export function coverageExtent(sel: SelectionData): SelectionBounds | undefined {
    if (sel.inverted) return undefined;
    const shape =
        (sel.type === 'lasso' || sel.type === 'polygon') && sel.path
            ? pointsExtent(sel.path.points)
            : sel.bounds;
    const reach = sel.feather > 0 ? featherReach(sel.feather) : 0;
    return {
        x: shape.x - reach,
        y: shape.y - reach,
        width: shape.width + 2 * reach,
        height: shape.height + 2 * reach
    };
}

function samePoints(a: readonly Point[] | undefined, b: readonly Point[] | undefined): boolean {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    return a.every((point, i) => point.x === b[i].x && point.y === b[i].y);
}

function sameMask(a: SelectionMask | undefined, b: SelectionMask | undefined): boolean {
    if (a === b || a?.data === b?.data) return true;
    if (!a || !b || a.width !== b.width || a.height !== b.height) return false;
    const left = a.data;
    const right = b.data;
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

/** Compares contents, not identity: two Select All commands produce equal objects. */
export function sameSelection(a: SelectionData | null, b: SelectionData | null): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
        a.type === b.type &&
        a.feather === b.feather &&
        a.antiAlias === b.antiAlias &&
        !!a.inverted === !!b.inverted &&
        a.bounds.x === b.bounds.x &&
        a.bounds.y === b.bounds.y &&
        a.bounds.width === b.bounds.width &&
        a.bounds.height === b.bounds.height &&
        samePoints(a.path?.points, b.path?.points) &&
        sameMask(a.mask, b.mask)
    );
}
