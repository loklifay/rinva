/**
 * Gallery filter by aspect ratio, size and capture date. Dimensions and dates load lazily; a file
 * whose needed property is still unknown does not pass, so the grid grows instead of shrinking.
 */

export const ASPECT_PRESETS = [
    '1:1',
    '4:3',
    '3:2',
    '16:9',
    '21:9',
    'portrait',
    'landscape'
] as const;

export type AspectPreset = (typeof ASPECT_PRESETS)[number];

/**
 * Aspect tolerance as a fraction of the ratio. 3% absorbs sensor cropping and sizes like
 * 1366x768 (1.779 vs 1.778) but still separates 4:3 from 3:2, which differ by 12%.
 */
export const ASPECT_TOLERANCE = 0.03;

const RATIOS: Record<Exclude<AspectPreset, 'portrait' | 'landscape'>, number> = {
    '1:1': 1,
    '4:3': 4 / 3,
    '3:2': 3 / 2,
    '16:9': 16 / 9,
    '21:9': 21 / 9
};

/**
 * Whether the frame matches the preset; dimensions are already EXIF-oriented. Ratios ignore
 * orientation (a 3:4 portrait matches 4:3); the portrait and landscape presets filter by
 * orientation. A near-square frame is neither.
 */
export function matchesAspect(width: number, height: number, preset: AspectPreset): boolean {
    if (width <= 0 || height <= 0) return false;
    const ratio = Math.max(width, height) / Math.min(width, height);
    const square = ratio <= 1 + ASPECT_TOLERANCE;

    if (preset === 'portrait') return height > width && !square;
    if (preset === 'landscape') return width > height && !square;
    const target = RATIOS[preset];
    return Math.abs(ratio - target) <= target * ASPECT_TOLERANCE;
}

const UNIT_POWERS: Record<string, number> = {
    b: 0,
    б: 0,
    k: 1,
    к: 1,
    m: 2,
    м: 2,
    g: 3,
    г: 3
};

/**
 * Parses typed sizes such as `500 KB`, `1,5 MB`, `2G`; a bare number is megabytes. Returns `null`
 * for empty input and `NaN` for unparsable text.
 */
export function parseByteSize(text: string): number | null {
    const trimmed = text.trim().toLowerCase();
    if (trimmed === '') return null;

    const match = /^(\d+(?:[.,]\d+)?)\s*([bбkкmмgг]?)[bб]?$/u.exec(trimmed);
    if (!match) return NaN;

    const value = Number(match[1].replace(',', '.'));
    const power = match[2] ? UNIT_POWERS[match[2]] : UNIT_POWERS.m;
    return Math.round(value * 1024 ** power);
}

export interface PropertyFilter {
    aspects: ReadonlySet<AspectPreset>;
    /** Size bounds as typed, in [`parseByteSize`] format. */
    minSize: string;
    maxSize: string;
    /** Inclusive capture-date bounds as `YYYY-MM-DD`. */
    takenFrom: string;
    takenTo: string;
}

export const NO_PROPERTY_FILTER: PropertyFilter = {
    aspects: new Set(),
    minSize: '',
    maxSize: '',
    takenFrom: '',
    takenTo: ''
};

/** The part of the filter that a listing answers without reading the files. */
export function listedProperties(filter: PropertyFilter): PropertyFilter {
    return { ...NO_PROPERTY_FILTER, minSize: filter.minSize, maxSize: filter.maxSize };
}

export function needsDimensions(filter: PropertyFilter): boolean {
    return filter.aspects.size > 0;
}

export function needsCaptureDates(filter: PropertyFilter): boolean {
    return filter.takenFrom !== '' || filter.takenTo !== '';
}

function sizeBound(text: string): number | null {
    const bytes = parseByteSize(text);
    return bytes === null || Number.isNaN(bytes) ? null : bytes;
}

export function isPropertyFilterActive(filter: PropertyFilter): boolean {
    return (
        needsDimensions(filter) ||
        needsCaptureDates(filter) ||
        sizeBound(filter.minSize) !== null ||
        sizeBound(filter.maxSize) !== null
    );
}

/**
 * Local midnight `daysAfter` calendar days after `YYYY-MM-DD`, in milliseconds. `null` if
 * unset or malformed. A day that changes the clock is 23 or 25 hours long.
 */
function dayStart(day: string, daysAfter = 0): number | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!match) return null;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + daysAfter).getTime();
}

export interface PropertyLookups {
    dimensionsOf(path: string): { width: number; height: number } | undefined;
    /**
     * Capture date in milliseconds; `null` if EXIF has none, `undefined` if not read yet.
     */
    captureDateOf(path: string): number | null | undefined;
}

/**
 * A file without a capture date falls back to its modified date, like Explorer's date column.
 */
export function filterByProperties<T extends { path: string; size: number; modified: number }>(
    images: T[],
    filter: PropertyFilter,
    lookups: PropertyLookups
): T[] {
    const minBytes = sizeBound(filter.minSize);
    const maxBytes = sizeBound(filter.maxSize);
    const fromDay = dayStart(filter.takenFrom);
    const toEnd = dayStart(filter.takenTo, 1);
    const aspects = [...filter.aspects];

    if (
        minBytes === null &&
        maxBytes === null &&
        fromDay === null &&
        toEnd === null &&
        aspects.length === 0
    ) {
        return images;
    }

    return images.filter((image) => {
        if (minBytes !== null && image.size < minBytes) return false;
        if (maxBytes !== null && image.size > maxBytes) return false;

        if (aspects.length > 0) {
            const size = lookups.dimensionsOf(image.path);
            if (!size) return false;
            if (!aspects.some((preset) => matchesAspect(size.width, size.height, preset))) {
                return false;
            }
        }

        if (fromDay !== null || toEnd !== null) {
            const taken = lookups.captureDateOf(image.path);
            if (taken === undefined) return false;
            const stamp = taken ?? image.modified * 1000;
            if (fromDay !== null && stamp < fromDay) return false;
            if (toEnd !== null && stamp >= toEnd) return false;
        }

        return true;
    });
}
