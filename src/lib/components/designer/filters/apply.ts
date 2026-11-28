import type { DocumentSize } from '../gradientGeometry';
import { applyCameraRaw, cameraRawReach } from './cameraRaw';
import {
    blurReach,
    boxLine,
    clampedRows,
    gaussianPlane,
    hash01,
    lumaPlane,
    tabulate,
    type PlaneFilter
} from './planes';
import { isNeutralFilter, type Filter } from './types';

/**
 * Applies filters to pixels. Averaging works in premultiplied alpha, per channel plane, and the
 * frame edge repeats its outermost pixel. A viewport copy needs a `filterReach` margin.
 */

export interface PixelImage {
    data: Uint8ClampedArray;
    width: number;
    height: number;
}

/** Where the buffer sits in the document: top-left corner and buffer pixels per document pixel. */
export interface FilterFrame {
    x: number;
    y: number;
    scale: number;
}

export const DOCUMENT_FRAME: FilterFrame = { x: 0, y: 0, scale: 1 };

/** Pass over colour minus its blur, shared by the sharpeners and High Pass; alpha is unchanged. */
function detailPass(
    image: PixelImage,
    blur: PlaneFilter,
    shape: (value: number, detail: number) => number
): void {
    const { data, width, height } = image;
    const count = width * height;
    const alphaPlane = new Float32Array(count);
    for (let p = 0; p < count; p++) alphaPlane[p] = data[p * 4 + 3];
    const blurredAlpha = blur(alphaPlane);

    const plane = new Float32Array(count);
    for (let channel = 0; channel < 3; channel++) {
        for (let p = 0; p < count; p++) {
            plane[p] = (data[p * 4 + channel] * data[p * 4 + 3]) / 255;
        }
        const blurred = blur(plane);
        for (let p = 0; p < count; p++) {
            const i = p * 4 + channel;
            if (data[p * 4 + 3] === 0 || blurredAlpha[p] <= 0) continue;
            data[i] = shape(data[i], data[i] - (blurred[p] * 255) / blurredAlpha[p]);
        }
    }
}

/** Unsharp mask: adds the colour's difference from its blur. */
function unsharpMask(image: PixelImage, sigma: number, amount: number, threshold: number): void {
    detailPass(image, gaussianPlane(image.width, image.height, sigma), (value, detail) =>
        Math.abs(detail) >= threshold ? value + amount * detail : value
    );
}

/** Difference level below which Smart Sharpen suppresses detail at 100% noise reduction. */
const SHARPEN_NOISE_LEVEL = 12;

/** Unsharp mask blurred with the removed kernel; soft noise threshold `d³/(d² + k²)`. */
function smartSharpen(
    image: PixelImage,
    filter: Extract<Filter, { kind: 'smartSharpen' }>,
    frame: FilterFrame
): void {
    const { width, height } = image;
    const radius = filter.radius * frame.scale;
    const blur =
        filter.remove === 'motion'
            ? motionPlane(width, height, filter.angle, 2 * radius, frame)
            : gaussianPlane(width, height, radius);
    const amount = filter.amount / 100;
    const knee = ((filter.noise / 100) * SHARPEN_NOISE_LEVEL) ** 2;
    detailPass(image, blur, (value, detail) => {
        const square = detail * detail;
        const kept = knee > 0 ? (detail * square) / (square + knee) : detail;
        return value + amount * kept;
    });
}

/** High Pass: difference from the blur around grey 128; only detail finer than the radius stays. */
function highPass(image: PixelImage, sigma: number): void {
    detailPass(image, gaussianPlane(image.width, image.height, sigma), (_, detail) => 128 + detail);
}

/** Integer surface blur weight for difference `d` at index `d + 255`; shared with the GPU. */
export function surfaceWeights(threshold: number): Int32Array {
    const weights = new Int32Array(511);
    for (let difference = -255; difference <= 255; difference++) {
        weights[difference + 255] = Math.round(
            256 * Math.max(0, 1 - Math.abs(difference) / (2.5 * threshold))
        );
    }
    return weights;
}

/**
 * Bilateral filter with neighbour weight `max(0, 1 - |difference| / (2.5 · threshold))` per
 * channel, split into row and column passes (Pham and van Vliet, 2005). Alpha is unchanged.
 */
function surfaceBlur(image: PixelImage, radius: number, threshold: number): void {
    const { data, width, height } = image;
    const span = 2 * radius;
    const weights = surfaceWeights(threshold);

    const across = new Uint8ClampedArray(data.length);
    const padded = new Uint8ClampedArray((width + span) * 4);
    for (let y = 0; y < height; y++) {
        const start = y * width * 4;
        for (let k = 0; k < width + span; k++) {
            const from = start + Math.min(width - 1, Math.max(0, k - radius)) * 4;
            padded[k * 4] = data[from];
            padded[k * 4 + 1] = data[from + 1];
            padded[k * 4 + 2] = data[from + 2];
            padded[k * 4 + 3] = data[from + 3];
        }
        for (let x = 0; x < width; x++) {
            const middle = (x + radius) * 4;
            const red = 255 - padded[middle];
            const green = 255 - padded[middle + 1];
            const blue = 255 - padded[middle + 2];
            let redSum = 0;
            let greenSum = 0;
            let blueSum = 0;
            let redTotal = 0;
            let greenTotal = 0;
            let blueTotal = 0;
            for (let k = x * 4, end = (x + span) * 4; k <= end; k += 4) {
                const alpha = padded[k + 3];
                const r = padded[k];
                const g = padded[k + 1];
                const b = padded[k + 2];
                const wr = weights[r + red] * alpha;
                const wg = weights[g + green] * alpha;
                const wb = weights[b + blue] * alpha;
                redSum += wr * r;
                greenSum += wg * g;
                blueSum += wb * b;
                redTotal += wr;
                greenTotal += wg;
                blueTotal += wb;
            }
            const i = start + x * 4;
            across[i] = redTotal > 0 ? redSum / redTotal : 255 - red;
            across[i + 1] = greenTotal > 0 ? greenSum / greenTotal : 255 - green;
            across[i + 2] = blueTotal > 0 ? blueSum / blueTotal : 255 - blue;
            across[i + 3] = padded[middle + 3];
        }
    }

    const rows = clampedRows(height, width * 4, radius);
    const sums = new Float64Array(width * 3);
    const totals = new Float64Array(width * 3);
    for (let y = 0; y < height; y++) {
        const start = y * width * 4;
        sums.fill(0);
        totals.fill(0);
        for (let k = 0; k <= span; k++) {
            const row = rows[y + k];
            for (let x = 0, i = 0, j = 0; x < width; x++, i += 4, j += 3) {
                const at = row + i;
                const alpha = across[at + 3];
                const r = across[at];
                const g = across[at + 1];
                const b = across[at + 2];
                const wr = weights[r - across[start + i] + 255] * alpha;
                const wg = weights[g - across[start + i + 1] + 255] * alpha;
                const wb = weights[b - across[start + i + 2] + 255] * alpha;
                sums[j] += wr * r;
                sums[j + 1] += wg * g;
                sums[j + 2] += wb * b;
                totals[j] += wr;
                totals[j + 1] += wg;
                totals[j + 2] += wb;
            }
        }
        for (let x = 0, i = 0, j = 0; x < width; x++, i += 4, j += 3) {
            for (let channel = 0; channel < 3; channel++) {
                const total = totals[j + channel];
                data[start + i + channel] =
                    total > 0 ? sums[j + channel] / total : across[start + i + channel];
            }
        }
    }
}

/** Stops that Shadows/Highlights adds at 100% in the deepest shadow. */
const SHADOWS_HIGHLIGHTS_STOPS = 1.5;
const TONE_RESOLUTION = 1024;

/** Brightness base is a Gaussian blur of luma; shadows and highlights scale the colour. */
function shadowsHighlights(
    image: PixelImage,
    filter: Extract<Filter, { kind: 'shadowsHighlights' }>,
    scale: number
): void {
    const { data, width, height } = image;
    const count = width * height;
    const luma = lumaPlane(data, count);
    const blurred = (radius: number) =>
        gaussianPlane(width, height, radius * scale)(new Float32Array(luma));
    const shadowBase = filter.shadowsAmount > 0 ? blurred(filter.shadowsRadius) : null;
    const highlightBase =
        filter.highlightsAmount <= 0
            ? null
            : shadowBase && filter.highlightsRadius === filter.shadowsRadius
              ? shadowBase
              : blurred(filter.highlightsRadius);
    const stops = (amount: number, tone: number) => {
        const reach = Math.max(0.01, tone / 100);
        return tabulate(
            (distance) =>
                2 **
                (SHADOWS_HIGHLIGHTS_STOPS *
                    (amount / 100) *
                    Math.max(0, 1 - distance / reach) ** 2),
            1,
            TONE_RESOLUTION
        );
    };
    const shadowGain = stops(filter.shadowsAmount, filter.shadowsTone);
    const highlightGain = stops(filter.highlightsAmount, filter.highlightsTone);
    const last = TONE_RESOLUTION;
    const nearest = (value: number) => {
        const index = (value * TONE_RESOLUTION + 0.5) | 0;
        return index < 0 ? 0 : index > last ? last : index;
    };

    for (let p = 0, i = 0; p < count; p++, i += 4) {
        const lift = shadowBase ? shadowGain[nearest(shadowBase[p])] : 1;
        const fall = highlightBase ? highlightGain[nearest(1 - highlightBase[p])] : 1;
        for (let channel = 0; channel < 3; channel++) {
            const value = Math.min(1, (data[i + channel] / 255) * lift);
            data[i + channel] = (1 - (1 - value) * fall) * 255;
        }
    }
}

/**
 * Moving average along parallel lines at an angle. Lines are laid out from the document corner,
 * so the viewport copy samples the same pixels as the document.
 */
function motionPlane(
    width: number,
    height: number,
    angle: number,
    length: number,
    frame: FilterFrame
): PlaneFilter {
    const radians = (angle * Math.PI) / 180;
    const dx = Math.cos(radians);
    const dy = -Math.sin(radians);
    const alongX = Math.abs(dx) >= Math.abs(dy);
    const slope = alongX ? dy / dx : dx / dy;
    const radius = motionRadius(angle, length);
    const major = alongX ? width : height;
    const minor = alongX ? height : width;
    const majorOrigin = (alongX ? frame.x : frame.y) * frame.scale;
    const minorOrigin = Math.round((alongX ? frame.y : frame.x) * frame.scale);

    const offsets = new Int32Array(major);
    let lowest = 0;
    let highest = 0;
    for (let k = 0; k < major; k++) {
        offsets[k] = Math.round((k + majorOrigin) * slope) - minorOrigin;
        lowest = Math.min(lowest, offsets[k]);
        highest = Math.max(highest, offsets[k]);
    }

    return (plane) => {
        if (radius < 1) return plane;
        const target = new Float32Array(plane.length);
        const path = new Int32Array(major);
        for (let line = -highest; line < minor - lowest; line++) {
            let count = 0;
            for (let k = 0; k < major; k++) {
                const across = line + offsets[k];
                if (across < 0 || across >= minor) continue;
                path[count++] = alongX ? across * width + k : k * width + across;
            }
            if (count > 0) boxLine(plane, target, path, count, radius);
        }
        return target;
    };
}

/** Half the motion blur window, in steps along the major axis. */
function motionRadius(angle: number, length: number): number {
    const radians = (angle * Math.PI) / 180;
    const major = Math.max(Math.abs(Math.cos(radians)), Math.abs(Math.sin(radians)));
    return Math.floor((length * major) / 2);
}

/** Median over a `2·radius + 1` square with a sliding histogram (Huang). */
function medianPlane(width: number, height: number, radius: number): PlaneFilter {
    return (plane) => {
        if (radius < 1) return plane;
        const values = new Uint8Array(plane.length);
        for (let i = 0; i < plane.length; i++) values[i] = Math.round(plane[i]);
        const target = new Float32Array(plane.length);
        const histogram = new Int32Array(256);
        const side = 2 * radius + 1;
        const half = (side * side - 1) / 2;
        const rows = new Int32Array(side);
        const column = (x: number) => Math.min(width - 1, Math.max(0, x));

        for (let y = 0; y < height; y++) {
            histogram.fill(0);
            for (let j = 0; j < side; j++) {
                rows[j] = Math.min(height - 1, Math.max(0, y - radius + j)) * width;
            }
            for (let k = -radius; k <= radius; k++) {
                const x = column(k);
                for (let j = 0; j < side; j++) histogram[values[rows[j] + x]]++;
            }
            let median = 0;
            let below = 0;
            while (below + histogram[median] <= half) below += histogram[median++];

            for (let x = 0; x < width; x++) {
                target[y * width + x] = median;
                if (x === width - 1) break;
                const leaving = column(x - radius);
                const entering = column(x + radius + 1);
                for (let j = 0; j < side; j++) {
                    const out = values[rows[j] + leaving];
                    histogram[out]--;
                    if (out < median) below--;
                    const into = values[rows[j] + entering];
                    histogram[into]++;
                    if (into < median) below++;
                }
                while (below > half) below -= histogram[--median];
                while (below + histogram[median] <= half) below += histogram[median++];
            }
        }
        return target;
    };
}

/** Pixelate cell index of every buffer column or row. */
function cellIndices(count: number, origin: number, scale: number, cell: number): Int32Array {
    const indices = new Int32Array(count);
    for (let i = 0; i < count; i++) indices[i] = Math.floor((origin + (i + 0.5) / scale) / cell);
    return indices;
}

/** Cells are counted from the document corner so the viewport copy's grid stays put on pan. */
function pixelatePlane(
    width: number,
    height: number,
    cell: number,
    frame: FilterFrame
): PlaneFilter {
    const columns = cellIndices(width, frame.x, frame.scale, cell);
    const rows = cellIndices(height, frame.y, frame.scale, cell);
    return (plane) => {
        for (let top = 0; top < height;) {
            let bottom = top;
            while (bottom < height && rows[bottom] === rows[top]) bottom++;
            for (let left = 0; left < width;) {
                let right = left;
                while (right < width && columns[right] === columns[left]) right++;
                let sum = 0;
                for (let y = top; y < bottom; y++) {
                    for (let x = left; x < right; x++) sum += plane[y * width + x];
                }
                const mean = sum / ((bottom - top) * (right - left));
                for (let y = top; y < bottom; y++)
                    plane.fill(mean, y * width + left, y * width + right);
                left = right;
            }
            top = bottom;
        }
        return plane;
    };
}

/** Filters channels in premultiplied alpha, alpha first; colour is clamped to its alpha. */
function filterPremultiplied(image: PixelImage, process: PlaneFilter): void {
    const { data } = image;
    const count = image.width * image.height;
    const alphaPlane = new Float32Array(count);
    for (let p = 0; p < count; p++) alphaPlane[p] = data[p * 4 + 3];
    const alpha = process(alphaPlane);
    for (let p = 0; p < count; p++) alpha[p] = Math.min(255, Math.max(0, alpha[p]));

    const plane = new Float32Array(count);
    for (let channel = 0; channel < 3; channel++) {
        for (let p = 0; p < count; p++) {
            plane[p] = (data[p * 4 + channel] * data[p * 4 + 3]) / 255;
        }
        const filtered = process(plane);
        for (let p = 0; p < count; p++) {
            const a = alpha[p];
            const value = Math.min(a, Math.max(0, filtered[p]));
            data[p * 4 + channel] = a >= 0.5 ? (value * 255) / a : 0;
        }
    }
    for (let p = 0; p < count; p++) data[p * 4 + 3] = alpha[p];
}

/** Noise deviation as a fraction of the spread: uniform on `[-1, 1)`, Gaussian with sigma 1/2. */
function noiseSample(
    x: number,
    y: number,
    seed: number,
    channel: number,
    gaussian: boolean
): number {
    const first = hash01(x, y, seed, channel);
    if (!gaussian) return first * 2 - 1;
    const second = hash01(x, y, seed, channel + 8);
    return (Math.sqrt(-2 * Math.log(Math.max(first, 1e-12))) * Math.cos(2 * Math.PI * second)) / 2;
}

/** Noise is keyed by document pixel coordinates, so redraws and the viewport copy match. */
function addNoise(
    image: PixelImage,
    filter: Extract<Filter, { kind: 'addNoise' }>,
    frame: FilterFrame
): void {
    const { data, width, height } = image;
    const spread = filter.amount * 1.275;
    const gaussian = filter.distribution === 'gaussian';
    for (let y = 0; y < height; y++) {
        const docY = Math.floor(frame.y + (y + 0.5) / frame.scale);
        for (let x = 0; x < width; x++) {
            const docX = Math.floor(frame.x + (x + 0.5) / frame.scale);
            const i = (y * width + x) * 4;
            if (filter.monochrome) {
                const shift = noiseSample(docX, docY, filter.seed, 0, gaussian) * spread;
                data[i] += shift;
                data[i + 1] += shift;
                data[i + 2] += shift;
                continue;
            }
            for (let channel = 0; channel < 3; channel++) {
                data[i + channel] +=
                    noiseSample(docX, docY, filter.seed, channel, gaussian) * spread;
            }
        }
    }
}

/** Document pixels the filter reads past a pixel; the viewport copy extends that far. */
export function filterReach(filter: Filter, scale = 1): number {
    if (isNeutralFilter(filter)) return 0;
    let reach: number;
    switch (filter.kind) {
        case 'cameraRaw':
            reach = cameraRawReach(filter, scale);
            break;
        case 'shadowsHighlights':
            reach = Math.max(
                filter.shadowsAmount > 0 ? blurReach(filter.shadowsRadius * scale) : 0,
                filter.highlightsAmount > 0 ? blurReach(filter.highlightsRadius * scale) : 0
            );
            break;
        case 'gaussianBlur':
        case 'unsharpMask':
        case 'highPass':
            reach = blurReach(filter.radius * scale);
            break;
        case 'smartSharpen':
            reach =
                filter.remove === 'motion'
                    ? motionRadius(filter.angle, 2 * filter.radius * scale)
                    : blurReach(filter.radius * scale);
            break;
        case 'motionBlur':
            reach = motionRadius(filter.angle, filter.distance * scale);
            break;
        case 'median':
        case 'surfaceBlur':
            reach = Math.round(filter.radius * scale);
            break;
        case 'pixelate':
            return Math.ceil(filter.cellSize);
        case 'addNoise':
            return 0;
    }
    return reach > 0 ? Math.ceil((reach + 1) / scale) : 0;
}

/** Modifies pixels in place. `document` gives the Camera Raw vignette its frame. */
export function applyFilter(
    image: PixelImage,
    filter: Filter,
    frame: FilterFrame = DOCUMENT_FRAME,
    document: DocumentSize = { width: image.width, height: image.height }
): void {
    if (isNeutralFilter(filter) || image.width === 0 || image.height === 0) return;
    const { width, height } = image;
    const scale = frame.scale;
    switch (filter.kind) {
        case 'cameraRaw':
            applyCameraRaw(image, filter, frame, document);
            return;
        case 'shadowsHighlights':
            shadowsHighlights(image, filter, scale);
            return;
        case 'gaussianBlur':
            filterPremultiplied(image, gaussianPlane(width, height, filter.radius * scale));
            return;
        case 'unsharpMask':
            unsharpMask(image, filter.radius * scale, filter.amount / 100, filter.threshold);
            return;
        case 'smartSharpen':
            smartSharpen(image, filter, frame);
            return;
        case 'highPass':
            highPass(image, filter.radius * scale);
            return;
        case 'surfaceBlur':
            surfaceBlur(image, Math.round(filter.radius * scale), filter.threshold);
            return;
        case 'motionBlur':
            filterPremultiplied(
                image,
                motionPlane(width, height, filter.angle, filter.distance * scale, frame)
            );
            return;
        case 'median':
            filterPremultiplied(
                image,
                medianPlane(width, height, Math.round(filter.radius * scale))
            );
            return;
        case 'pixelate':
            filterPremultiplied(image, pixelatePlane(width, height, filter.cellSize, frame));
            return;
        case 'addNoise':
            addNoise(image, filter, frame);
            return;
    }
}
