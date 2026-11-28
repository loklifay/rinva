/** Value distribution per channel: 256 bins, one per level. */
export interface Histogram {
    red: Uint32Array;
    green: Uint32Array;
    blue: Uint32Array;
    /** Rec. 601 luma, the same formula as the grayscale conversion. */
    luma: Uint32Array;
    total: number;
    /** Largest bin across all channels. */
    peak: number;
    /** Frame pixels represented by one pixel of the downscaled sample. */
    pixelsPerSample: number;
}

export type HistogramChannel = 'luma' | 'red' | 'green' | 'blue';

/** Level range, both ends inclusive. */
export interface LevelRange {
    from: number;
    to: number;
}

export const FULL_RANGE: LevelRange = { from: 0, to: 255 };

/**
 * Channel statistics over a level range, as in GIMP: mean, deviation and median within the
 * range, fraction against all counted pixels. `null` when the range is empty.
 */
export interface ChannelStats {
    mean: number | null;
    stdDev: number | null;
    median: number | null;
    count: number;
    fraction: number;
}

export function channelStats(
    histogram: Histogram,
    channel: HistogramChannel,
    range: LevelRange
): ChannelStats {
    const values = histogram[channel];
    const from = Math.max(0, Math.min(range.from, range.to));
    const to = Math.min(255, Math.max(range.from, range.to));

    let count = 0;
    let sum = 0;
    for (let level = from; level <= to; level += 1) {
        count += values[level];
        sum += values[level] * level;
    }
    const fraction = histogram.total > 0 ? count / histogram.total : 0;
    const scaledCount = Math.round(count * histogram.pixelsPerSample);
    if (count === 0) {
        return { mean: null, stdDev: null, median: null, count: 0, fraction: 0 };
    }

    const mean = sum / count;
    let squares = 0;
    let median: number | null = null;
    let cumulative = 0;
    for (let level = from; level <= to; level += 1) {
        squares += values[level] * (level - mean) ** 2;
        cumulative += values[level];
        if (median === null && cumulative * 2 >= count) median = level;
    }

    return {
        mean,
        stdDev: Math.sqrt(squares / count),
        median,
        count: scaledCount,
        fraction
    };
}

/**
 * Sample side length: a full pass over 24 MP takes about 0.25 s of the main thread,
 * while a quarter megapixel gives the same curve.
 */
export const HISTOGRAM_SAMPLE_SIDE = 512;

/**
 * Fully transparent pixels are skipped; they usually hold black that is not visible.
 */
export function computeHistogram(pixels: ImageData): Histogram {
    const red = new Uint32Array(256);
    const green = new Uint32Array(256);
    const blue = new Uint32Array(256);
    const luma = new Uint32Array(256);

    const data = pixels.data;
    let total = 0;

    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;

        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];

        red[r] += 1;
        green[g] += 1;
        blue[b] += 1;
        luma[(0.299 * r + 0.587 * g + 0.114 * b) | 0] += 1;
        total += 1;
    }

    let peak = 0;
    for (const channel of [red, green, blue, luma]) {
        for (const value of channel) {
            if (value > peak) peak = value;
        }
    }

    return { red, green, blue, luma, total, peak, pixelsPerSample: 1 };
}

/** `null` when no 2D context is available or the image has not loaded. */
export function histogramOfImage(
    source: CanvasImageSource,
    width: number,
    height: number
): Histogram | null {
    if (width <= 0 || height <= 0) return null;

    const scale = Math.min(1, HISTOGRAM_SAMPLE_SIDE / Math.max(width, height));
    const sampleWidth = Math.max(1, Math.round(width * scale));
    const sampleHeight = Math.max(1, Math.round(height * scale));

    const canvas = new OffscreenCanvas(sampleWidth, sampleHeight);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.drawImage(source, 0, 0, sampleWidth, sampleHeight);
    const histogram = computeHistogram(ctx.getImageData(0, 0, sampleWidth, sampleHeight));
    histogram.pixelsPerSample = (width * height) / (sampleWidth * sampleHeight);
    return histogram;
}
