import { createMask } from './mask';
import { squaredDistance } from './modify';
import type { PixelRect, SelectionMask } from '#lib/types/designer.js';

/**
 * Select and Mask: refines the selection edge from the image and decontaminates fringe colors.
 * The soft edge is a guided filter (He, Sun, Tang, "Guided Image Filtering"), followed by Smooth,
 * Feather, Contrast and Shift Edge in Photoshop order. Only tiles near a mask edge are computed.
 */

export interface RefineEdgeOptions {
    /** Width in px of the band where the edge follows the image; 0 disables the search. */
    radius: number;
    /** Narrows the band to the transition width seen in the image. */
    smartRadius: boolean;
    /** 0–100. */
    smooth: number;
    /** px. */
    feather: number;
    /** 0–100. */
    contrast: number;
    /** −100…100. */
    shiftEdge: number;
}

export const REFINE_EDGE_DEFAULTS: RefineEdgeOptions = {
    radius: 0,
    smartRadius: false,
    smooth: 0,
    feather: 0,
    contrast: 0,
    shiftEdge: 0
};

/** Decontamination changes pixels, so it needs a new layer. */
export type RefineEdgeOutput = 'selection' | 'layerMask' | 'newLayerWithMask';

export interface RefineEdgeApply {
    options: RefineEdgeOptions;
    output: RefineEdgeOutput;
    /** Decontamination strength in %; `null` disables it. */
    decontaminate: number | null;
}

/** Outputs available for the active layer. */
export interface RefineEdgeTargets {
    layerMask: boolean;
    newLayer: boolean;
}

export const REFINE_RADIUS_MAX = 250;
export const REFINE_FEATHER_MAX = 250;

/** Non-premultiplied RGBA, like `ImageData`. */
export interface RgbaImage {
    width: number;
    height: number;
    data: Uint8ClampedArray;
}

/** `core` is what the tile writes; `region` is what it reads, margin included. */
export interface RefineTile {
    index: number;
    core: PixelRect;
    region: PixelRect;
}

export const REFINE_TILE = 128;
const BLOCK = 16;
/** Guided filter regularization for color in unit range. */
const GUIDED_EPS = 1e-4;
/** A wider window smooths the transition more than the image shows. */
const GUIDED_RADIUS_MAX = 64;
/** Decontamination treats coverage below or above these as fully unselected or selected. */
const SOFT_LOW = 0.02;
const SOFT_HIGH = 0.98;

function guidedRadius(options: RefineEdgeOptions): number {
    return Math.min(GUIDED_RADIUS_MAX, Math.max(1, Math.ceil(options.radius)));
}

function smoothSigma(options: RefineEdgeOptions): number {
    return (clamp(options.smooth, 0, 100) / 100) * 4;
}

function featherSigma(options: RefineEdgeOptions): number {
    return Math.max(0, options.feather) / 2;
}

/**
 * Factor Shift Edge applies to the coverage odds `α / (1 − α)`: at −100 % half coverage drops to
 * 2 %, at +100 % it rises to 98 %. Fully selected and unselected pixels are unchanged.
 */
function shiftOdds(options: RefineEdgeOptions): number {
    return 49 ** (clamp(options.shiftEdge, -100, 100) / 100);
}

export function refineReadsImage(options: RefineEdgeOptions): boolean {
    return options.radius > 0;
}

/** Pixels around a result pixel that it reads. */
export function refineHalo(options: RefineEdgeOptions): number {
    let edge = 0;
    if (refineReadsImage(options)) {
        const window = guidedRadius(options);
        const filterReach = 2 * window + (options.smartRadius ? window + 1 : 0);
        edge = Math.max(Math.ceil(options.radius), filterReach);
    }
    return edge + gaussianReach(smoothSigma(options)) + gaussianReach(featherSigma(options)) + 2;
}

/**
 * Mask uniformity per 16×16 square: 0 and 255 mean the whole square has that coverage, −1 means
 * mixed. A tile is tested against the squares its field touches, not against neighboring tiles.
 */
export interface CoverageBlocks {
    columns: number;
    rows: number;
    states: Int16Array;
}

export function coverageBlocks(mask: SelectionMask): CoverageBlocks {
    const { width, height, data } = mask;
    const columns = Math.ceil(width / BLOCK);
    const rows = Math.ceil(height / BLOCK);
    const states = new Int16Array(columns * rows);
    for (let row = 0; row < rows; row++) {
        const y0 = row * BLOCK;
        const y1 = Math.min(height, y0 + BLOCK);
        for (let column = 0; column < columns; column++) {
            const x0 = column * BLOCK;
            const x1 = Math.min(width, x0 + BLOCK);
            const first = data[y0 * width + x0];
            let state = first === 0 || first === 255 ? first : -1;
            for (let y = y0; y < y1 && state !== -1; y++) {
                for (let i = y * width + x0, end = y * width + x1; i < end; i++) {
                    if (data[i] !== first) {
                        state = -1;
                        break;
                    }
                }
            }
            states[row * columns + column] = state;
        }
    }
    return { columns, rows, states };
}

function uniformRegion(blocks: CoverageBlocks, region: PixelRect): boolean {
    const c0 = Math.floor(region.x / BLOCK);
    const c1 = Math.floor((region.x + region.width - 1) / BLOCK);
    const r0 = Math.floor(region.y / BLOCK);
    const r1 = Math.floor((region.y + region.height - 1) / BLOCK);
    const first = blocks.states[r0 * blocks.columns + c0];
    if (first === -1) return false;
    for (let row = r0; row <= r1; row++) {
        for (let column = c0; column <= c1; column++) {
            if (blocks.states[row * blocks.columns + column] !== first) return false;
        }
    }
    return true;
}

function tiles(
    width: number,
    height: number,
    halo: number,
    keep: (core: PixelRect, region: PixelRect) => boolean
): RefineTile[] {
    const columns = Math.ceil(width / REFINE_TILE);
    const rows = Math.ceil(height / REFINE_TILE);
    const out: RefineTile[] = [];
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            const x = column * REFINE_TILE;
            const y = row * REFINE_TILE;
            const core = {
                x,
                y,
                width: Math.min(REFINE_TILE, width - x),
                height: Math.min(REFINE_TILE, height - y)
            };
            const region = inflate(core, halo, width, height);
            if (keep(core, region)) out.push({ index: row * columns + column, core, region });
        }
    }
    return out;
}

/** The tile grid ignores parameters, so a tile index is a stable position. */
export function refineLayout(
    width: number,
    height: number,
    blocks: CoverageBlocks,
    options: RefineEdgeOptions
): RefineTile[] {
    return tiles(width, height, refineHalo(options), (_, region) => !uniformRegion(blocks, region));
}

/** Inputs cover `tile.region` (`guide` only if [`refineReadsImage`]); returns `tile.core`. */
export function refineTile(
    coverage: Uint8Array,
    guide: Uint8ClampedArray | null,
    tile: RefineTile,
    options: RefineEdgeOptions
): Uint8Array {
    const { region, core } = tile;
    const alpha = new Float32Array(coverage.length);
    for (let i = 0; i < coverage.length; i++) alpha[i] = coverage[i] / 255;
    const planes = guide && refineReadsImage(options) ? guidePlanes(guide) : null;
    const refined = refineCoverage(alpha, planes, region.width, region.height, options);
    const out = new Uint8Array(core.width * core.height);
    for (let y = 0; y < core.height; y++) {
        const from = (core.y - region.y + y) * region.width + (core.x - region.x);
        for (let x = 0; x < core.width; x++) {
            out[y * core.width + x] = Math.round(clamp(refined[from + x], 0, 1) * 255);
        }
    }
    return out;
}

/** Single-threaded equivalent of dispatching [`refineTile`] to workers. */
export function refineEdge(
    mask: SelectionMask,
    guide: RgbaImage | null,
    options: RefineEdgeOptions
): SelectionMask {
    const out = createMask(mask.width, mask.height);
    out.data.set(mask.data);
    const reads = guide !== null && refineReadsImage(options);
    for (const tile of refineLayout(mask.width, mask.height, coverageBlocks(mask), options)) {
        const coverage = cropCoverage(mask, tile.region);
        const pixels = reads && guide ? cropRgba(guide, tile.region) : null;
        placeCoverage(out, tile.core, refineTile(coverage, pixels, tile, options));
    }
    return out;
}

/** Full pipeline in Photoshop order; a `null` `guide` skips the image edge search. */
export function refineCoverage(
    alpha: Float32Array,
    guide: GuidePlanes | null,
    width: number,
    height: number,
    options: RefineEdgeOptions
): Float32Array {
    let out = guide
        ? followImageEdge(alpha, guide, width, height, options)
        : Float32Array.from(alpha);

    const smooth = smoothSigma(options);
    if (smooth >= 0.3) {
        out = gaussianBlur(out, width, height, smooth);
        stretchAroundHalf(out, 1 + smooth);
    }

    out = gaussianBlur(out, width, height, featherSigma(options));

    if (options.contrast > 0) {
        stretchAroundHalf(out, 1 / (1 - (0.99 * clamp(options.contrast, 0, 100)) / 100));
    }

    const odds = shiftOdds(options);
    if (Math.abs(odds - 1) >= 1e-6) {
        for (let i = 0; i < out.length; i++) out[i] = shiftCoverage(out[i], odds);
    }
    return out;
}

/** Guided filter output replaces coverage in the Radius band; Smart Radius narrows the band. */
function followImageEdge(
    coverage: Float32Array,
    guide: GuidePlanes,
    width: number,
    height: number,
    options: RefineEdgeOptions
): Float32Array {
    const size = width * height;
    const alpha = Float32Array.from(coverage);
    const inside = new Uint8Array(size);
    for (let i = 0; i < size; i++) inside[i] = coverage[i] >= 0.5 ? 1 : 0;

    const edge = new Uint8Array(size);
    let anyEdge = false;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            const value = inside[i];
            if (
                (x > 0 && inside[i - 1] !== value) ||
                (x + 1 < width && inside[i + 1] !== value) ||
                (y > 0 && inside[i - width] !== value) ||
                (y + 1 < height && inside[i + width] !== value)
            ) {
                edge[i] = 1;
                anyEdge = true;
            }
        }
    }
    if (!anyEdge) return alpha;

    const distance = squaredDistance((i) => edge[i] === 1, width, height);
    const window = guidedRadius(options);
    const filtered = guidedFilter(guide, coverage, width, height, window, GUIDED_EPS);
    const widths = options.smartRadius ? edgeWidth(guide, width, height, window) : null;
    const widest = Math.max(1.5, options.radius);

    for (let i = 0; i < size; i++) {
        const reach = widths ? clamp(widths[i], 1.5, widest) : options.radius;
        const weight = clamp(reach + 1 - Math.sqrt(distance[i]), 0, 1);
        if (weight > 0) alpha[i] = coverage[i] + (clamp(filtered[i], 0, 1) - coverage[i]) * weight;
    }
    return alpha;
}

export interface GuidePlanes {
    red: Float32Array;
    green: Float32Array;
    blue: Float32Array;
}

function guidePlanes(rgba: Uint8ClampedArray): GuidePlanes {
    const size = rgba.length / 4;
    const red = new Float32Array(size);
    const green = new Float32Array(size);
    const blue = new Float32Array(size);
    for (let i = 0, p = 0; i < size; i++, p += 4) {
        red[i] = rgba[p] / 255;
        green[i] = rgba[p + 1] / 255;
        blue[i] = rgba[p + 2] / 255;
    }
    return { red, green, blue };
}

/** Downscale before fitting `a` and `b` (He, Sun, "Fast Guided Filter"); they vary slowly. */
export function guidedSubsample(radius: number): number {
    return radius >= 8 ? Math.floor(radius / 4) : 1;
}

/** Color-guided filter (He et al., equations 19-21). */
export function guidedFilter(
    guide: GuidePlanes,
    input: Float32Array,
    width: number,
    height: number,
    radius: number,
    eps: number
): Float32Array {
    const step = guidedSubsample(radius);
    const coarseWidth = Math.ceil(width / step);
    const coarseHeight = Math.ceil(height / step);
    const shrink = (values: Float32Array) =>
        step === 1 ? values : downsample(values, width, height, step, coarseWidth, coarseHeight);
    const red = shrink(guide.red);
    const green = shrink(guide.green);
    const blue = shrink(guide.blue);
    const p = shrink(input);
    const window = Math.max(1, Math.round(radius / step));
    const size = coarseWidth * coarseHeight;
    const mean = (values: Float32Array) => boxMean(values, coarseWidth, coarseHeight, window);
    const product = (a: Float32Array, b: Float32Array) => {
        const out = new Float32Array(size);
        for (let i = 0; i < size; i++) out[i] = a[i] * b[i];
        return mean(out);
    };

    const meanR = mean(red);
    const meanG = mean(green);
    const meanB = mean(blue);
    const meanP = mean(p);
    const meanRP = product(red, p);
    const meanGP = product(green, p);
    const meanBP = product(blue, p);
    const meanRR = product(red, red);
    const meanRG = product(red, green);
    const meanRB = product(red, blue);
    const meanGG = product(green, green);
    const meanGB = product(green, blue);
    const meanBB = product(blue, blue);

    const aR = new Float32Array(size);
    const aG = new Float32Array(size);
    const aB = new Float32Array(size);
    const b = new Float32Array(size);
    for (let i = 0; i < size; i++) {
        const mr = meanR[i];
        const mg = meanG[i];
        const mb = meanB[i];
        const mp = meanP[i];
        const rr = meanRR[i] - mr * mr + eps;
        const rg = meanRG[i] - mr * mg;
        const rb = meanRB[i] - mr * mb;
        const gg = meanGG[i] - mg * mg + eps;
        const gb = meanGB[i] - mg * mb;
        const bb = meanBB[i] - mb * mb + eps;
        const covR = meanRP[i] - mr * mp;
        const covG = meanGP[i] - mg * mp;
        const covB = meanBP[i] - mb * mp;

        const i00 = gg * bb - gb * gb;
        const i01 = gb * rb - rg * bb;
        const i02 = rg * gb - gg * rb;
        const i11 = rr * bb - rb * rb;
        const i12 = rb * rg - rr * gb;
        const i22 = rr * gg - rg * rg;
        const det = rr * i00 + rg * i01 + rb * i02;
        let ar = 0;
        let ag = 0;
        let ab = 0;
        if (Math.abs(det) >= 1e-30) {
            ar = (i00 * covR + i01 * covG + i02 * covB) / det;
            ag = (i01 * covR + i11 * covG + i12 * covB) / det;
            ab = (i02 * covR + i12 * covG + i22 * covB) / det;
        }
        aR[i] = ar;
        aG[i] = ag;
        aB[i] = ab;
        b[i] = mp - ar * mr - ag * mg - ab * mb;
    }

    const grow = (values: Float32Array) =>
        step === 1 ? values : upsample(values, coarseWidth, coarseHeight, step, width, height);
    const meanAR = grow(mean(aR));
    const meanAG = grow(mean(aG));
    const meanAB = grow(mean(aB));
    const meanOffset = grow(mean(b));
    const out = new Float32Array(width * height);
    for (let i = 0; i < out.length; i++) {
        out[i] =
            meanAR[i] * guide.red[i] +
            meanAG[i] * guide.green[i] +
            meanAB[i] * guide.blue[i] +
            meanOffset[i];
    }
    return out;
}

/** Mean over `step`×`step` squares; edge squares may be partial. */
function downsample(
    values: Float32Array,
    width: number,
    height: number,
    step: number,
    outWidth: number,
    outHeight: number
): Float32Array {
    const sums = new Float32Array(outWidth * outHeight);
    const counts = new Uint16Array(outWidth * outHeight);
    for (let y = 0; y < height; y++) {
        const row = Math.floor(y / step) * outWidth;
        for (let x = 0; x < width; x++) {
            const cell = row + Math.floor(x / step);
            sums[cell] += values[y * width + x];
            counts[cell]++;
        }
    }
    for (let i = 0; i < sums.length; i++) sums[i] /= counts[i];
    return sums;
}

/** Bilinear upscale; each downsampled sample sits at the center of its square. */
function upsample(
    values: Float32Array,
    coarseWidth: number,
    coarseHeight: number,
    step: number,
    width: number,
    height: number
): Float32Array {
    const out = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
        const fy = clamp((y + 0.5) / step - 0.5, 0, coarseHeight - 1);
        const y0 = Math.floor(fy);
        const y1 = Math.min(coarseHeight - 1, y0 + 1);
        const ty = fy - y0;
        for (let x = 0; x < width; x++) {
            const fx = clamp((x + 0.5) / step - 0.5, 0, coarseWidth - 1);
            const x0 = Math.floor(fx);
            const x1 = Math.min(coarseWidth - 1, x0 + 1);
            const tx = fx - x0;
            const top =
                values[y0 * coarseWidth + x0] * (1 - tx) + values[y0 * coarseWidth + x1] * tx;
            const bottom =
                values[y1 * coarseWidth + x0] * (1 - tx) + values[y1 * coarseWidth + x1] * tx;
            out[y * width + x] = top * (1 - ty) + bottom * ty;
        }
    }
    return out;
}

/** Per-pixel transition width in px: window luminance range over the largest neighbor step. */
export function edgeWidth(
    guide: GuidePlanes,
    width: number,
    height: number,
    radius: number
): Float32Array {
    const size = width * height;
    const luma = new Float32Array(size);
    for (let i = 0; i < size; i++) {
        luma[i] = 0.299 * guide.red[i] + 0.587 * guide.green[i] + 0.114 * guide.blue[i];
    }
    const gradient = new Float32Array(size);
    for (let y = 0; y < height; y++) {
        const up = Math.max(0, y - 1) * width;
        const down = Math.min(height - 1, y + 1) * width;
        const row = y * width;
        for (let x = 0; x < width; x++) {
            const gx =
                (luma[row + Math.min(width - 1, x + 1)] - luma[row + Math.max(0, x - 1)]) / 2;
            const gy = (luma[down + x] - luma[up + x]) / 2;
            gradient[row + x] = Math.sqrt(gx * gx + gy * gy);
        }
    }
    const steepest = squareExtreme(gradient, width, height, radius, true);
    const high = squareExtreme(luma, width, height, radius, true);
    const low = squareExtreme(luma, width, height, radius, false);
    const out = new Float32Array(size);
    for (let i = 0; i < size; i++) out[i] = (high[i] - low[i]) / Math.max(steepest[i], 1e-4);
    return out;
}

/** Maximum or minimum over a square window of `radius`, clipped at the region edge. */
function squareExtreme(
    values: Float32Array,
    width: number,
    height: number,
    radius: number,
    max: boolean
): Float32Array {
    const longest = Math.max(width, height);
    const rows = new Float32Array(values.length);
    const line = new Float32Array(longest);
    const result = new Float32Array(longest);
    const queue = new Int32Array(longest);
    for (let y = 0; y < height; y++) {
        line.set(values.subarray(y * width, (y + 1) * width));
        runningExtreme(line, result, width, radius, max, queue);
        rows.set(result.subarray(0, width), y * width);
    }
    const out = new Float32Array(values.length);
    for (let x = 0; x < width; x++) {
        for (let y = 0; y < height; y++) line[y] = rows[y * width + x];
        runningExtreme(line, result, height, radius, max, queue);
        for (let y = 0; y < height; y++) out[y * width + x] = result[y];
    }
    return out;
}

/** Sliding extreme via a monotonic queue; each sample enters and leaves once. */
function runningExtreme(
    line: Float32Array,
    out: Float32Array,
    count: number,
    radius: number,
    max: boolean,
    queue: Int32Array
): void {
    let head = 0;
    let tail = 0;
    let next = 0;
    for (let i = 0; i < count; i++) {
        const right = Math.min(count - 1, i + radius);
        while (next <= right) {
            const value = line[next];
            while (
                tail > head &&
                (max ? value >= line[queue[tail - 1]] : value <= line[queue[tail - 1]])
            ) {
                tail--;
            }
            queue[tail++] = next;
            next++;
        }
        while (queue[head] < i - radius) head++;
        out[i] = line[queue[head]];
    }
}

/** Shift Edge for one coverage value: multiplies its odds by `odds`; 0 and 1 are unchanged. */
export function shiftCoverage(value: number, odds: number): number {
    if (value <= 0 || value >= 1) return clamp(value, 0, 1);
    const shifted = (odds * value) / (odds * value + (1 - value));
    return Number.isFinite(shifted) ? clamp(shifted, 0, 1) : value;
}

function stretchAroundHalf(values: Float32Array, gain: number): void {
    for (let i = 0; i < values.length; i++) {
        values[i] = clamp((values[i] - 0.5) * gain + 0.5, 0, 1);
    }
}

/** Divides by the pixels inside the clipped window, so borders do not darken. */
export function boxMean(
    values: Float32Array,
    width: number,
    height: number,
    radius: number
): Float32Array {
    const size = width * height;
    const rows = new Float32Array(size);
    const reachX = Math.min(radius, width - 1);
    for (let y = 0; y < height; y++) {
        const base = y * width;
        let sum = 0;
        for (let x = 0; x <= reachX; x++) sum += values[base + x];
        for (let x = 0; x < width; x++) {
            const count = Math.min(width - 1, x + radius) - Math.max(0, x - radius) + 1;
            rows[base + x] = sum / count;
            if (x + radius + 1 < width) sum += values[base + x + radius + 1];
            if (x - radius >= 0) sum -= values[base + x - radius];
        }
    }

    const out = new Float32Array(size);
    const columns = new Float64Array(width);
    const reachY = Math.min(radius, height - 1);
    for (let y = 0; y <= reachY; y++) {
        const base = y * width;
        for (let x = 0; x < width; x++) columns[x] += rows[base + x];
    }
    for (let y = 0; y < height; y++) {
        const count = Math.min(height - 1, y + radius) - Math.max(0, y - radius) + 1;
        const base = y * width;
        for (let x = 0; x < width; x++) out[base + x] = columns[x] / count;
        if (y + radius + 1 < height) {
            const add = (y + radius + 1) * width;
            for (let x = 0; x < width; x++) columns[x] += rows[add + x];
        }
        if (y - radius >= 0) {
            const remove = (y - radius) * width;
            for (let x = 0; x < width; x++) columns[x] -= rows[remove + x];
        }
    }
    return out;
}

/** Three box radii approximating a Gaussian (Kovesi, "Fast almost-Gaussian filtering"). */
export function gaussianBoxes(sigma: number): number[] {
    const passes = 3;
    let lower = Math.floor(Math.sqrt((12 * sigma * sigma) / passes + 1));
    if (lower % 2 === 0) lower--;
    const upper = lower + 2;
    const lowerCount = Math.round(
        (12 * sigma * sigma - passes * lower * lower - 4 * passes * lower - 3 * passes) /
            (-4 * lower - 4)
    );
    return Array.from({ length: passes }, (_, i) => ((i < lowerCount ? lower : upper) - 1) / 2);
}

function gaussianReach(sigma: number): number {
    if (sigma < 0.1) return 0;
    return gaussianBoxes(sigma).reduce((total, radius) => total + radius, 0);
}

function gaussianBlur(
    values: Float32Array,
    width: number,
    height: number,
    sigma: number
): Float32Array {
    if (sigma < 0.1) return values;
    let out = values;
    for (const radius of gaussianBoxes(sigma)) {
        if (radius > 0) out = boxMean(out, width, height, radius);
    }
    return out;
}

/** Tiles containing a soft fringe; the only ones decontamination changes. */
export function decontaminationLayout(coverage: SelectionMask, radius: number): RefineTile[] {
    const blocks = coverageBlocks(coverage);
    const low = SOFT_LOW * 255;
    const high = SOFT_HIGH * 255;
    const soft = (core: PixelRect) => {
        if (uniformRegion(blocks, core)) return false;
        for (let y = core.y; y < core.y + core.height; y++) {
            for (let i = y * coverage.width + core.x, end = i + core.width; i < end; i++) {
                const value = coverage.data[i];
                if (value > low && value < high) return true;
            }
        }
        return false;
    };
    return tiles(coverage.width, coverage.height, decontaminationWindow(radius) * 4, (core) =>
        soft(core)
    );
}

function decontaminationWindow(radius: number): number {
    return Math.ceil(Math.max(3, radius));
}

/**
 * Pulls soft-fringe pixels by `amount` % toward the mean color of nearby fully selected pixels
 * (window `max(radius, 3)`, four times wider if none), more where more transparent.
 */
export function decontaminateTile(
    pixels: Uint8ClampedArray,
    coverage: Uint8Array,
    tile: RefineTile,
    radius: number,
    amount: number
): Uint8ClampedArray {
    const { region, core } = tile;
    const size = region.width * region.height;
    const window = decontaminationWindow(radius);
    const strength = clamp(amount, 0, 100) / 100;
    const weights = new Float32Array(size);
    const channels = [new Float32Array(size), new Float32Array(size), new Float32Array(size)];
    for (let i = 0; i < size; i++) {
        const weight = coverage[i] / 255 >= SOFT_HIGH ? pixels[i * 4 + 3] / 255 : 0;
        weights[i] = weight;
        for (let c = 0; c < 3; c++) channels[c][i] = weight * pixels[i * 4 + c];
    }
    const near = boxMean(weights, region.width, region.height, window);
    const far = boxMean(weights, region.width, region.height, window * 4);
    const nearColor = channels.map((channel) =>
        boxMean(channel, region.width, region.height, window)
    );
    const farColor = channels.map((channel) =>
        boxMean(channel, region.width, region.height, window * 4)
    );

    const out = new Uint8ClampedArray(core.width * core.height * 4);
    for (let y = 0; y < core.height; y++) {
        for (let x = 0; x < core.width; x++) {
            const i = (core.y - region.y + y) * region.width + (core.x - region.x + x);
            const o = (y * core.width + x) * 4;
            for (let c = 0; c < 4; c++) out[o + c] = pixels[i * 4 + c];
            const a = coverage[i] / 255;
            if (a <= SOFT_LOW || a >= SOFT_HIGH) continue;
            const useNear = near[i] > 1e-4;
            if (!useNear && far[i] <= 1e-4) continue;
            const total = useNear ? near[i] : far[i];
            const sums = useNear ? nearColor : farColor;
            const pull = strength * clamp((1 - a) * 4, 0, 1);
            for (let c = 0; c < 3; c++) {
                const value = pixels[i * 4 + c];
                out[o + c] = value + (sums[c][i] / total - value) * pull;
            }
        }
    }
    return out;
}

/** Single-threaded, in place. */
export function decontaminateColors(
    pixels: RgbaImage,
    coverage: SelectionMask,
    radius: number,
    amount: number
): void {
    if (amount <= 0) return;
    const results = decontaminationLayout(coverage, radius).map((tile) => ({
        tile,
        data: decontaminateTile(
            cropRgba(pixels, tile.region),
            cropCoverage(coverage, tile.region),
            tile,
            radius,
            amount
        )
    }));
    for (const { tile, data } of results) placeRgba(pixels, tile.core, data);
}

export function cropCoverage(mask: SelectionMask, rect: PixelRect): Uint8Array {
    const out = new Uint8Array(rect.width * rect.height);
    for (let y = 0; y < rect.height; y++) {
        const from = (rect.y + y) * mask.width + rect.x;
        out.set(mask.data.subarray(from, from + rect.width), y * rect.width);
    }
    return out;
}

export function cropRgba(image: RgbaImage, rect: PixelRect): Uint8ClampedArray {
    const out = new Uint8ClampedArray(rect.width * rect.height * 4);
    for (let y = 0; y < rect.height; y++) {
        const from = ((rect.y + y) * image.width + rect.x) * 4;
        out.set(image.data.subarray(from, from + rect.width * 4), y * rect.width * 4);
    }
    return out;
}

export function placeCoverage(mask: SelectionMask, rect: PixelRect, data: Uint8Array): void {
    for (let y = 0; y < rect.height; y++) {
        mask.data.set(
            data.subarray(y * rect.width, (y + 1) * rect.width),
            (rect.y + y) * mask.width + rect.x
        );
    }
}

export function placeRgba(image: RgbaImage, rect: PixelRect, data: Uint8ClampedArray): void {
    for (let y = 0; y < rect.height; y++) {
        image.data.set(
            data.subarray(y * rect.width * 4, (y + 1) * rect.width * 4),
            ((rect.y + y) * image.width + rect.x) * 4
        );
    }
}

function inflate(rect: PixelRect, by: number, width: number, height: number): PixelRect {
    const x = Math.max(0, rect.x - by);
    const y = Math.max(0, rect.y - by);
    const right = Math.min(width, rect.x + rect.width + by);
    const bottom = Math.min(height, rect.y + rect.height + by);
    return { x, y, width: right - x, height: bottom - y };
}

function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}
