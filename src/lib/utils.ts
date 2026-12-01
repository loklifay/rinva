export function getErrorMessage(error: unknown): string {
    if (typeof error === 'string') return error;
    if (error instanceof Error) return error.message;
    return String(error);
}

export function getExtension(filename: string): string {
    const dot = filename.lastIndexOf('.');
    return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

export type Rgb = { r: number; g: number; b: number };

/** `#RGB` or `#RRGGBB` to channels; invalid input yields black, not NaN. */
export function hexToRgb(hex: string): Rgb {
    const value = hex.replace('#', '');
    const h =
        value.length === 3
            ? value
                  .split('')
                  .map((char) => char + char)
                  .join('')
            : value;
    return {
        r: parseInt(h.substring(0, 2), 16) || 0,
        g: parseInt(h.substring(2, 4), 16) || 0,
        b: parseInt(h.substring(4, 6), 16) || 0
    };
}

/**
 * Color from a HEX field as `#rrggbb`, or `null` while the input is not a color.
 * `short: false` rejects `#rgb`; the backend parses only the full form.
 */
export function parseHexInput(raw: string, { short = true } = {}): string | null {
    const value = raw.trim().replace(/^#?/, '#').toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(value)) return value;
    const match = short ? /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(value) : null;
    return match ? `#${match[1]}${match[1]}${match[2]}${match[2]}${match[3]}${match[3]}` : null;
}

/** Channels to `#rrggbb`; values outside 0..255 are clamped. */
export function rgbToHex({ r, g, b }: Rgb): string {
    return (
        '#' +
        [r, g, b]
            .map((c) =>
                Math.max(0, Math.min(255, Math.round(c)))
                    .toString(16)
                    .padStart(2, '0')
            )
            .join('')
    );
}

/** Rec. 601 luma, 0..1. */
export function luminance({ r, g, b }: Rgb): number {
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

export function pickContrastColor(color: string | Rgb): '#000000' | '#ffffff' {
    const rgb = typeof color === 'string' ? hexToRgb(color) : color;
    return luminance(rgb) > 0.5 ? '#000000' : '#ffffff';
}

/** Formats a number for the interface language but always with a decimal point. */
export function decimalPointFormat(
    locale: string | undefined,
    options: Intl.NumberFormatOptions
): (value: number) => string {
    const format = new Intl.NumberFormat(locale, options);
    return (value) =>
        format
            .formatToParts(value)
            .map((part) => (part.type === 'decimal' ? '.' : part.value))
            .join('');
}

/** Binary units with decimal names, as in Explorer. */
export function formatFileSize(bytes: number, locale?: string): string {
    const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const;

    let value = Math.max(0, bytes);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    const fractionDigits = unit === 0 ? 0 : 1;
    return decimalPointFormat(locale, {
        style: 'unit',
        unit: units[unit],
        unitDisplay: 'short',
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits
    })(value);
}

export function formatDateTimeDisplay(
    timestamp: number | null,
    locale?: string
): { time: string; date: string } | null {
    if (timestamp === null) return null;

    const date = new Date(timestamp * 1000);
    if (Number.isNaN(date.getTime())) return null;

    return {
        time: new Intl.DateTimeFormat(locale, {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).format(date),
        date: new Intl.DateTimeFormat(locale, {
            day: 'numeric',
            month: 'long',
            year: 'numeric'
        }).format(date)
    };
}

/** Local date for `<input type="date">`, without the UTC shift of `toISOString`. */
export function formatDateForInput(date: Date): string {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
}

export function formatTimeForInput(date: Date): string {
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    return `${hours}:${minutes}`;
}

/** In menu display order. */
export const FILE_TYPE_FILTERS = [
    'jpg',
    'png',
    'webp',
    'gif',
    'bmp',
    'tiff',
    'ico',
    'svg',
    'other'
] as const;

type FileTypeFilter = (typeof FILE_TYPE_FILTERS)[number];

const TYPE_CATEGORIES: Record<string, FileTypeFilter> = {
    jpg: 'jpg',
    jpeg: 'jpg',
    png: 'png',
    webp: 'webp',
    gif: 'gif',
    bmp: 'bmp',
    tif: 'tiff',
    tiff: 'tiff',
    ico: 'ico',
    svg: 'svg'
};

function fileTypeCategory(filename: string): FileTypeFilter {
    return TYPE_CATEGORIES[getExtension(filename)] ?? 'other';
}

/** Allow or deny list of categories; an empty `types` passes everything in either mode. */
export interface TypeFilter {
    mode: 'include' | 'exclude';
    types: ReadonlySet<string>;
}

export const NO_TYPE_FILTER: TypeFilter = { mode: 'include', types: new Set() };

export function matchesTypeFilter(filename: string, filter: TypeFilter): boolean {
    if (filter.types.size === 0) return true;
    return filter.types.has(fileTypeCategory(filename)) === (filter.mode === 'include');
}

type ImageLike = { name: string; path: string };

/**
 * Case-insensitive name search: `*` is any run, `?` one character, `#` a digit. Segments
 * between `*` match leftmost in sequence, avoiding polynomial regex backtracking.
 */
function nameMatcher(query: string): (name: string) => boolean {
    const needle = query.trim().toLowerCase();
    if (!/[*?#]/.test(needle)) return (name) => name.toLowerCase().includes(needle);

    const segments = needle
        .split('*')
        .filter((segment) => segment !== '')
        .map((segment) => new RegExp([...segment].map(wildcardSource).join(''), 'giu'));
    return (name) => {
        let from = 0;
        for (const segment of segments) {
            segment.lastIndex = from;
            const found = segment.exec(name);
            if (!found) return false;
            from = found.index + found[0].length;
        }
        return true;
    };
}

function wildcardSource(char: string): string {
    if (char === '?') return '.';
    if (char === '#') return '\\d';
    return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

export function filterImages<T extends ImageLike>(
    images: T[],
    opts: {
        typeFilter?: TypeFilter;
        searchQuery?: string;
        /** Exactly these ratings, not a threshold; an empty set means no filtering. */
        ratings?: ReadonlySet<number>;
        /** An empty set means no filtering. */
        labels?: ReadonlySet<string>;
        /** A function rather than an entry field, since marks load after the list. */
        marksOf?: (path: string) => { rating: number; label: string | null };
    }
): T[] {
    const { typeFilter, searchQuery, ratings, labels, marksOf } = opts;
    const checks: ((img: T) => boolean)[] = [];

    if (typeFilter?.types.size) {
        checks.push((img) => matchesTypeFilter(img.name, typeFilter));
    }

    if (searchQuery?.trim()) {
        const matches = nameMatcher(searchQuery);
        checks.push((img) => matches(img.name));
    }

    if ((ratings?.size || labels?.size) && marksOf) {
        checks.push((img) => {
            const marks = marksOf(img.path);
            if (ratings?.size && !ratings.has(marks.rating)) return false;
            return !labels?.size || (marks.label !== null && labels.has(marks.label));
        });
    }

    if (checks.length === 0) return images;
    return images.filter((img) => checks.every((check) => check(img)));
}
