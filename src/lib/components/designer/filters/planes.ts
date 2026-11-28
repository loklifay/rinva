/**
 * Single-channel plane operations shared by filters. The buffer edge repeats its outermost
 * pixel; rows are padded and columns are walked row by row to avoid per-sample clamping.
 */

export type PlaneFilter = (plane: Float32Array) => Float32Array;

/** Moving average with a `2·radius + 1` window along the pixels listed in `path`; edges repeat. */
export function boxLine(
    source: Float32Array,
    target: Float32Array,
    path: Int32Array,
    count: number,
    radius: number
): void {
    const window = 2 * radius + 1;
    const last = count - 1;
    let sum = (radius + 1) * source[path[0]];
    for (let k = 1; k <= radius; k++) sum += source[path[Math.min(k, last)]];
    for (let i = 0; i < count; i++) {
        target[path[i]] = sum / window;
        sum += source[path[Math.min(i + radius + 1, last)]] - source[path[Math.max(i - radius, 0)]];
    }
}

/** Copies a row into `padded` with `radius` repeated edge pixels on each side. */
function padRow(
    source: Float32Array,
    start: number,
    width: number,
    radius: number,
    padded: Float32Array
): void {
    padded.fill(source[start], 0, radius);
    padded.set(source.subarray(start, start + width), radius);
    padded.fill(source[start + width - 1], radius + width, width + 2 * radius + 1);
}

/** Row starts for a vertical window: row `y + k - radius`, clamped to the buffer. */
export function clampedRows(height: number, width: number, radius: number): Int32Array {
    const rows = new Int32Array(height + 2 * radius + 1);
    for (let k = 0; k < rows.length; k++) {
        rows[k] = Math.min(height - 1, Math.max(0, k - radius)) * width;
    }
    return rows;
}

/** Mean over a `2·radius + 1` square. `target` may equal `source`; row sums use a buffer. */
export function boxMean(
    source: Float32Array,
    width: number,
    height: number,
    radius: number,
    target: Float32Array = new Float32Array(source.length)
): Float32Array {
    if (radius < 1) {
        if (target !== source) target.set(source);
        return target;
    }
    const span = 2 * radius;
    const sums = new Float32Array(source.length);
    const padded = new Float32Array(width + span + 1);
    for (let y = 0; y < height; y++) {
        const start = y * width;
        padRow(source, start, width, radius, padded);
        let sum = 0;
        for (let k = 0; k <= span; k++) sum += padded[k];
        for (let x = 0; x < width; x++) {
            sums[start + x] = sum;
            sum += padded[x + span + 1] - padded[x];
        }
    }

    const rows = clampedRows(height, width, radius);
    const columns = new Float64Array(width);
    for (let k = 0; k <= span; k++) {
        const row = rows[k];
        for (let x = 0; x < width; x++) columns[x] += sums[row + x];
    }
    const scale = 1 / ((span + 1) * (span + 1));
    for (let y = 0; y < height; y++) {
        const start = y * width;
        const entering = rows[y + span + 1];
        const leaving = rows[y];
        for (let x = 0; x < width; x++) {
            target[start + x] = columns[x] * scale;
            columns[x] += sums[entering + x] - sums[leaving + x];
        }
    }
    return target;
}

/** Radii of three box windows approximating a Gaussian of `sigma` at constant cost. */
export function gaussianBoxes(sigma: number): number[] {
    if (sigma <= 0) return [0, 0, 0];
    const passes = 3;
    const variance = sigma * sigma;
    let lower = Math.floor(Math.sqrt((12 * variance) / passes + 1));
    if (lower % 2 === 0) lower--;
    const upper = lower + 2;
    const lowerCount = Math.round(
        (12 * variance - passes * lower * lower - 4 * passes * lower - 3 * passes) /
            (-4 * lower - 4)
    );
    return [0, 1, 2].map((pass) => ((pass < lowerCount ? lower : upper) - 1) / 2);
}

/** Sigma below which blur uses an exact kernel; integer-width boxes miss the variance there. */
const EXACT_SIGMA = 3;

/** Normalised Gaussian kernel of radius `3σ`. */
export function gaussianKernel(sigma: number): Float64Array {
    const radius = Math.ceil(sigma * 3);
    const kernel = new Float64Array(radius * 2 + 1);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
        kernel[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
        sum += kernel[i + radius];
    }
    for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
    return kernel;
}

/** In-place convolution with a separable kernel: rows first, then columns. */
function convolve(plane: Float32Array, width: number, height: number, kernel: Float64Array): void {
    const radius = (kernel.length - 1) / 2;
    const taps = kernel.length;
    const scratch = new Float32Array(plane.length);
    const padded = new Float32Array(width + 2 * radius + 1);
    for (let y = 0; y < height; y++) {
        const start = y * width;
        padRow(plane, start, width, radius, padded);
        for (let x = 0; x < width; x++) {
            let sum = 0;
            for (let k = 0; k < taps; k++) sum += padded[x + k] * kernel[k];
            scratch[start + x] = sum;
        }
    }

    const rows = clampedRows(height, width, radius);
    const sums = new Float64Array(width);
    for (let y = 0; y < height; y++) {
        sums.fill(0);
        for (let k = 0; k < taps; k++) {
            const row = rows[y + k];
            const weight = kernel[k];
            for (let x = 0; x < width; x++) sums[x] += scratch[row + x] * weight;
        }
        plane.set(sums, y * width);
    }
}

/** Buffer pixels a blur with this sigma reads past a pixel. */
export function blurReach(sigma: number): number {
    if (sigma <= 0) return 0;
    if (sigma < EXACT_SIGMA) return Math.ceil(sigma * 3);
    return gaussianBoxes(sigma).reduce((sum, radius) => sum + radius, 0);
}

/** Passes of a blur: an exact kernel or boxes, each along rows then columns. */
export type GaussianPasses =
    { kind: 'kernel'; kernel: Float64Array } | { kind: 'boxes'; radii: number[] };

export function gaussianPasses(sigma: number): GaussianPasses {
    if (sigma > 0 && sigma < EXACT_SIGMA) return { kind: 'kernel', kernel: gaussianKernel(sigma) };
    const radii = sigma > 0 ? gaussianBoxes(sigma).filter((radius) => radius > 0) : [];
    return { kind: 'boxes', radii };
}

/** In-place Gaussian blur of a plane. */
export function gaussianPlane(width: number, height: number, sigma: number): PlaneFilter {
    const passes = gaussianPasses(sigma);
    if (passes.kind === 'kernel') {
        const { kernel } = passes;
        return (plane) => {
            convolve(plane, width, height, kernel);
            return plane;
        };
    }
    const { radii } = passes;
    return (plane) => {
        for (const radius of radii) boxMean(plane, width, height, radius, plane);
        return plane;
    };
}

/** Window radius in buffer pixels; the nominal sizes are in document pixels. */
export function scaledRadius(radius: number, scale: number): number {
    return Math.round(radius * scale);
}

/**
 * Guided filter grid of `factor`-pixel cells, anchored to document coordinates so partial renders
 * average the same pixels. `originX`/`originY` offset the buffer from its first cell.
 */
export interface Grid {
    factor: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
}

/** Cell side for a window of `radius` pixels: a quarter of it (He and Sun, 2015). */
export function gridFactor(radius: number): number {
    return Math.max(1, Math.floor(radius / 4));
}

export function gridFor(
    radius: number,
    left: number,
    top: number,
    width: number,
    height: number
): Grid {
    const factor = gridFactor(radius);
    const originX = ((Math.round(left) % factor) + factor) % factor;
    const originY = ((Math.round(top) % factor) + factor) % factor;
    return {
        factor,
        originX,
        originY,
        width: Math.ceil((width + originX) / factor),
        height: Math.ceil((height + originY) / factor)
    };
}

/** Window radius in grid cells. */
export function gridRadius(radius: number, factor: number): number {
    return factor === 1 ? radius : Math.max(1, Math.round(radius / factor));
}

export function guidedReach(radius: number): number {
    if (radius < 1) return 0;
    const factor = gridFactor(radius);
    if (factor === 1) return 2 * radius;
    return (2 * gridRadius(radius, factor) + 2) * factor;
}

/** Plane on the grid: the mean or minimum of each cell's pixels. */
export function pool(
    plane: Float32Array,
    width: number,
    height: number,
    grid: Grid,
    reduce: 'mean' | 'min'
): Float32Array {
    if (grid.factor === 1) return plane;
    const { factor, originX, originY } = grid;
    const cells = new Float32Array(grid.width * grid.height);
    const minimum = reduce === 'min';
    if (minimum) cells.fill(Infinity);
    for (let y = 0; y < height; y++) {
        const row = (((y + originY) / factor) | 0) * grid.width;
        const start = y * width;
        let x = 0;
        for (let cell = 0; x < width; cell++) {
            const end = Math.min(width, (cell + 1) * factor - originX);
            let value = minimum ? Infinity : 0;
            for (; x < end; x++) {
                const sample = plane[start + x];
                value = minimum ? (sample < value ? sample : value) : value + sample;
            }
            const at = row + cell;
            cells[at] = minimum ? Math.min(cells[at], value) : cells[at] + value;
        }
    }
    if (minimum) return cells;
    for (let cellY = 0; cellY < grid.height; cellY++) {
        const rows =
            Math.min(height, (cellY + 1) * factor - originY) -
            Math.max(0, cellY * factor - originY);
        for (let cellX = 0; cellX < grid.width; cellX++) {
            const columns =
                Math.min(width, (cellX + 1) * factor - originX) -
                Math.max(0, cellX * factor - originX);
            cells[cellY * grid.width + cellX] /= rows * columns;
        }
    }
    return cells;
}

/** Guided filter coefficients (He, Sun and Tang, 2010), window-averaged; output is `a·I + b`. */
export function guidedCoefficients(
    guide: Float32Array,
    input: Float32Array,
    width: number,
    height: number,
    radius: number,
    epsilon: number
): { slope: Float32Array; offset: Float32Array } {
    const count = guide.length;
    const meanGuide = boxMean(guide, width, height, radius);
    const product = new Float32Array(count);
    for (let p = 0; p < count; p++) product[p] = guide[p] * guide[p];
    const meanSquare = boxMean(product, width, height, radius);
    let meanInput = meanGuide;
    let meanProduct = meanSquare;
    if (input !== guide) {
        meanInput = boxMean(input, width, height, radius);
        for (let p = 0; p < count; p++) product[p] = guide[p] * input[p];
        meanProduct = boxMean(product, width, height, radius, product);
    }
    const slope = product;
    const offset = new Float32Array(count);
    for (let p = 0; p < count; p++) {
        const variance = meanSquare[p] - meanGuide[p] * meanGuide[p];
        const covariance = meanProduct[p] - meanGuide[p] * meanInput[p];
        const a = covariance / (variance + epsilon);
        slope[p] = a;
        offset[p] = meanInput[p] - a * meanGuide[p];
    }
    return {
        slope: boxMean(slope, width, height, radius, meanSquare),
        offset: boxMean(offset, width, height, radius, offset)
    };
}

/** Lower cell and weight for each pixel of a line: linear interpolation between cell centres. */
function cellWeights(
    length: number,
    origin: number,
    factor: number,
    cells: number
): { low: Int32Array; weight: Float32Array } {
    const low = new Int32Array(length);
    const weight = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const position = Math.min(cells - 1, Math.max(0, (i + origin + 0.5) / factor - 0.5));
        const index = Math.min(cells - 2, Math.floor(position));
        low[i] = Math.max(0, index);
        weight[i] = cells < 2 ? 0 : position - low[i];
    }
    return { low, weight };
}

/** Guided filter coefficients on the grid. */
export interface GuidedCoarse {
    grid: Grid;
    slope: Float32Array;
    offset: Float32Array;
}

/** Coefficients of one buffer row, interpolated vertically then horizontally from the grid. */
export function guidedRows(
    { grid, slope, offset }: GuidedCoarse,
    width: number,
    height: number
): { slope: Float32Array; offset: Float32Array; load: (y: number) => void } {
    const columns = cellWeights(width, grid.originX, grid.factor, grid.width);
    const rows = cellWeights(height, grid.originY, grid.factor, grid.height);
    const stride = grid.width;
    const nextRow = grid.height > 1 ? stride : 0;
    const cellSlope = new Float32Array(stride + 1);
    const cellOffset = new Float32Array(stride + 1);
    const rowSlope = new Float32Array(width);
    const rowOffset = new Float32Array(width);
    const load = (y: number) => {
        const top = rows.low[y] * stride;
        const down = rows.weight[y];
        for (let cell = 0; cell < stride; cell++) {
            const upper = top + cell;
            cellSlope[cell] = slope[upper] + (slope[upper + nextRow] - slope[upper]) * down;
            cellOffset[cell] = offset[upper] + (offset[upper + nextRow] - offset[upper]) * down;
        }
        cellSlope[stride] = cellSlope[stride - 1];
        cellOffset[stride] = cellOffset[stride - 1];
        const lows = columns.low;
        const rights = columns.weight;
        for (let x = 0; x < width; x++) {
            const cell = lows[x];
            const right = rights[x];
            rowSlope[x] = cellSlope[cell] + (cellSlope[cell + 1] - cellSlope[cell]) * right;
            rowOffset[x] = cellOffset[cell] + (cellOffset[cell + 1] - cellOffset[cell]) * right;
        }
    };
    return { slope: rowSlope, offset: rowOffset, load };
}

/** `a·I + b` at full resolution: grid coefficients applied to the full-resolution guide. */
export function guidedOutput(
    guide: Float32Array,
    width: number,
    height: number,
    coarse: GuidedCoarse
): Float32Array {
    const output = new Float32Array(guide.length);
    const rows = guidedRows(coarse, width, height);
    for (let y = 0; y < height; y++) {
        rows.load(y);
        const start = y * width;
        for (let x = 0; x < width; x++) {
            output[start + x] = rows.slope[x] * guide[start + x] + rows.offset[x];
        }
    }
    return output;
}

/** Guided filter with coefficients on the grid; its reach is [`guidedReach`]. */
export function guidedCoarse(
    guide: Float32Array,
    input: Float32Array,
    width: number,
    height: number,
    radius: number,
    epsilon: number,
    left: number,
    top: number
): GuidedCoarse {
    const grid = gridFor(radius, left, top, width, height);
    const coarseGuide = pool(guide, width, height, grid, 'mean');
    const coarseInput = input === guide ? coarseGuide : pool(input, width, height, grid, 'mean');
    return {
        grid,
        ...guidedCoefficients(
            coarseGuide,
            coarseInput,
            grid.width,
            grid.height,
            gridRadius(radius, grid.factor),
            epsilon
        )
    };
}

/** Rec. 709 luma 0..1 of a gamma-encoded colour; not linear luminance. */
export function lumaPlane(data: Uint8ClampedArray, count: number): Float32Array {
    const plane = new Float32Array(count);
    for (let p = 0, i = 0; p < count; p++, i += 4) {
        plane[p] = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
    }
    return plane;
}

export function smoothstep(from: number, to: number, value: number): number {
    const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
    return t * t * (3 - 2 * t);
}

/** Table of a function on `[0, domain]` in steps of `1/resolution`; callers inline the lookup. */
export function tabulate(
    map: (value: number) => number,
    domain: number,
    resolution: number
): Float32Array {
    const size = Math.ceil(domain * resolution);
    const values = new Float32Array(size + 1);
    for (let i = 0; i <= size; i++) values[i] = map(i / resolution);
    return values;
}

/** Deterministic number in 0..1 from a pixel coordinate and a seed. */
export function hash01(x: number, y: number, seed: number, salt: number): number {
    let h =
        Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(seed + salt, 0x9e3779b9);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12;
    h = Math.imul(h, 0x297a2d39);
    h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
}
