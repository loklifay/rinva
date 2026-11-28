/** Spatial document filters; sizes are in document pixels (`FilterFrame.scale` converts). */

export type NoiseDistribution = 'uniform' | 'gaussian';

/** Which blur Smart Sharpen removes. */
export type SharpenRemove = 'gaussian' | 'motion';

/** Camera Raw settings. Signed scales span -100..100 and are neutral at 0; exposure is in stops. */
export interface CameraRawSettings {
    temperature: number;
    tint: number;
    exposure: number;
    contrast: number;
    highlights: number;
    shadows: number;
    whites: number;
    blacks: number;
    texture: number;
    clarity: number;
    dehaze: number;
    vibrance: number;
    saturation: number;
    vignetteAmount: number;
    vignetteMidpoint: number;
    vignetteRoundness: number;
    vignetteFeather: number;
    grainAmount: number;
    grainSize: number;
    grainRoughness: number;
    /** Grain depends only on the document coordinate and this generator seed. */
    seed: number;
}

export type CameraRawField = Exclude<keyof CameraRawSettings, 'seed'>;

export type Filter =
    | ({ kind: 'cameraRaw' } & CameraRawSettings)
    | {
          kind: 'shadowsHighlights';
          shadowsAmount: number;
          shadowsTone: number;
          shadowsRadius: number;
          highlightsAmount: number;
          highlightsTone: number;
          highlightsRadius: number;
      }
    | { kind: 'gaussianBlur'; radius: number }
    | { kind: 'unsharpMask'; amount: number; radius: number; threshold: number }
    | {
          kind: 'smartSharpen';
          amount: number;
          radius: number;
          noise: number;
          remove: SharpenRemove;
          /** Motion blur direction; unused when `remove` is `gaussian`. */
          angle: number;
      }
    | { kind: 'motionBlur'; angle: number; distance: number }
    | { kind: 'surfaceBlur'; radius: number; threshold: number }
    | { kind: 'median'; radius: number }
    | {
          kind: 'addNoise';
          amount: number;
          monochrome: boolean;
          distribution: NoiseDistribution;
          /** Noise depends only on the pixel coordinate and this seed, so frames match. */
          seed: number;
      }
    | { kind: 'pixelate'; cellSize: number }
    | { kind: 'highPass'; radius: number };

export type FilterKind = Filter['kind'];

/** Order in the Filters menu. */
export const FILTER_KINDS: readonly FilterKind[] = [
    'cameraRaw',
    'shadowsHighlights',
    'gaussianBlur',
    'motionBlur',
    'surfaceBlur',
    'unsharpMask',
    'smartSharpen',
    'median',
    'addNoise',
    'pixelate',
    'highPass'
];

/** Filters that start a menu section. */
export const FILTER_SECTION_STARTS: readonly FilterKind[] = [
    'gaussianBlur',
    'unsharpMask',
    'median',
    'pixelate'
];

/** Parameter limits. Median and surface blur are capped lower: their cost grows with radius. */
export const FILTER_LIMITS = {
    radius: { min: 0, max: 250 },
    amount: { min: 0, max: 500 },
    threshold: { min: 0, max: 255 },
    angle: { min: -180, max: 180 },
    distance: { min: 0, max: 500 },
    medianRadius: { min: 0, max: 25 },
    noise: { min: 0, max: 100 },
    cellSize: { min: 1, max: 500 },
    sharpenRadius: { min: 0, max: 64 },
    surfaceRadius: { min: 0, max: 25 },
    surfaceThreshold: { min: 2, max: 255 },
    percent: { min: 0, max: 100 },
    signed: { min: -100, max: 100 },
    exposure: { min: -5, max: 5 }
} as const;

export const CAMERA_RAW_LIMITS: Record<CameraRawField, { min: number; max: number }> = {
    temperature: FILTER_LIMITS.signed,
    tint: FILTER_LIMITS.signed,
    exposure: FILTER_LIMITS.exposure,
    contrast: FILTER_LIMITS.signed,
    highlights: FILTER_LIMITS.signed,
    shadows: FILTER_LIMITS.signed,
    whites: FILTER_LIMITS.signed,
    blacks: FILTER_LIMITS.signed,
    texture: FILTER_LIMITS.signed,
    clarity: FILTER_LIMITS.signed,
    dehaze: FILTER_LIMITS.signed,
    vibrance: FILTER_LIMITS.signed,
    saturation: FILTER_LIMITS.signed,
    vignetteAmount: FILTER_LIMITS.signed,
    vignetteMidpoint: FILTER_LIMITS.percent,
    vignetteRoundness: FILTER_LIMITS.signed,
    vignetteFeather: FILTER_LIMITS.percent,
    grainAmount: FILTER_LIMITS.percent,
    grainSize: FILTER_LIMITS.percent,
    grainRoughness: FILTER_LIMITS.percent
};

/** Values Camera Raw opens with and a field resets to. */
export const CAMERA_RAW_DEFAULTS: Record<CameraRawField, number> = {
    temperature: 0,
    tint: 0,
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    texture: 0,
    clarity: 0,
    dehaze: 0,
    vibrance: 0,
    saturation: 0,
    vignetteAmount: 0,
    vignetteMidpoint: 50,
    vignetteRoundness: 0,
    vignetteFeather: 50,
    grainAmount: 0,
    grainSize: 25,
    grainRoughness: 50
};

const CAMERA_RAW_FIELDS = Object.keys(CAMERA_RAW_DEFAULTS) as CameraRawField[];

/** Fields that do nothing alone: vignette shape and grain shape need a non-zero amount. */
const CAMERA_RAW_SHAPE_FIELDS: readonly CameraRawField[] = [
    'vignetteMidpoint',
    'vignetteRoundness',
    'vignetteFeather',
    'grainSize',
    'grainRoughness'
];

export function isFilterKind(kind: string): kind is FilterKind {
    return (FILTER_KINDS as readonly string[]).includes(kind);
}

function newSeed(): number {
    return Math.floor(Math.random() * 0x7fffffff);
}

/** Filter with the parameters its dialog opens with. */
export function defaultFilter(kind: FilterKind): Filter {
    switch (kind) {
        case 'cameraRaw':
            return { kind, ...CAMERA_RAW_DEFAULTS, seed: newSeed() };
        case 'shadowsHighlights':
            return {
                kind,
                shadowsAmount: 35,
                shadowsTone: 50,
                shadowsRadius: 30,
                highlightsAmount: 0,
                highlightsTone: 50,
                highlightsRadius: 30
            };
        case 'gaussianBlur':
            return { kind, radius: 4 };
        case 'unsharpMask':
            return { kind, amount: 100, radius: 2, threshold: 0 };
        case 'smartSharpen':
            return { kind, amount: 200, radius: 1, noise: 10, remove: 'gaussian', angle: 0 };
        case 'surfaceBlur':
            return { kind, radius: 5, threshold: 15 };
        case 'highPass':
            return { kind, radius: 10 };
        case 'motionBlur':
            return { kind, angle: 0, distance: 20 };
        case 'median':
            return { kind, radius: 2 };
        case 'addNoise':
            return {
                kind,
                amount: 10,
                monochrome: false,
                distribution: 'gaussian',
                seed: newSeed()
            };
        case 'pixelate':
            return { kind, cellSize: 8 };
    }
}

/** Whether the filter changes nothing. High Pass is never neutral: radius 0 gives flat grey. */
export function isNeutralFilter(filter: Filter): boolean {
    switch (filter.kind) {
        case 'cameraRaw':
            return CAMERA_RAW_FIELDS.every(
                (field) =>
                    CAMERA_RAW_SHAPE_FIELDS.includes(field) ||
                    filter[field] === CAMERA_RAW_DEFAULTS[field]
            );
        case 'shadowsHighlights':
            return filter.shadowsAmount <= 0 && filter.highlightsAmount <= 0;
        case 'gaussianBlur':
        case 'median':
            return filter.radius <= 0;
        case 'surfaceBlur':
            return filter.radius < 1;
        case 'highPass':
            return false;
        case 'unsharpMask':
        case 'smartSharpen':
            return filter.amount <= 0 || filter.radius <= 0;
        case 'motionBlur':
            return filter.distance <= 1;
        case 'addNoise':
            return filter.amount <= 0;
        case 'pixelate':
            return filter.cellSize <= 1;
    }
}

function clampNumber(value: unknown, limits: { min: number; max: number }, fallback: number) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(limits.max, Math.max(limits.min, value));
}

function normalizeSeed(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
}

/** Clamps a filter read from a project; a huge radius from a foreign file would hang flattening. */
export function normalizeFilter(stored: { kind: FilterKind } & Record<string, unknown>): Filter {
    const base = defaultFilter(stored.kind);
    switch (base.kind) {
        case 'cameraRaw': {
            const next = { ...base, seed: normalizeSeed(stored.seed, base.seed) };
            for (const field of CAMERA_RAW_FIELDS) {
                next[field] = clampNumber(stored[field], CAMERA_RAW_LIMITS[field], base[field]);
            }
            return next;
        }
        case 'shadowsHighlights':
            return {
                ...base,
                shadowsAmount: clampNumber(
                    stored.shadowsAmount,
                    FILTER_LIMITS.percent,
                    base.shadowsAmount
                ),
                shadowsTone: clampNumber(
                    stored.shadowsTone,
                    FILTER_LIMITS.percent,
                    base.shadowsTone
                ),
                shadowsRadius: clampNumber(
                    stored.shadowsRadius,
                    FILTER_LIMITS.radius,
                    base.shadowsRadius
                ),
                highlightsAmount: clampNumber(
                    stored.highlightsAmount,
                    FILTER_LIMITS.percent,
                    base.highlightsAmount
                ),
                highlightsTone: clampNumber(
                    stored.highlightsTone,
                    FILTER_LIMITS.percent,
                    base.highlightsTone
                ),
                highlightsRadius: clampNumber(
                    stored.highlightsRadius,
                    FILTER_LIMITS.radius,
                    base.highlightsRadius
                )
            };
        case 'smartSharpen':
            return {
                ...base,
                amount: clampNumber(stored.amount, FILTER_LIMITS.amount, base.amount),
                radius: clampNumber(stored.radius, FILTER_LIMITS.sharpenRadius, base.radius),
                noise: clampNumber(stored.noise, FILTER_LIMITS.percent, base.noise),
                remove: stored.remove === 'motion' ? 'motion' : 'gaussian',
                angle: clampNumber(stored.angle, FILTER_LIMITS.angle, base.angle)
            };
        case 'surfaceBlur':
            return {
                ...base,
                radius: Math.round(
                    clampNumber(stored.radius, FILTER_LIMITS.surfaceRadius, base.radius)
                ),
                threshold: clampNumber(
                    stored.threshold,
                    FILTER_LIMITS.surfaceThreshold,
                    base.threshold
                )
            };
        case 'highPass':
            return {
                ...base,
                radius: clampNumber(stored.radius, FILTER_LIMITS.radius, base.radius)
            };
        case 'gaussianBlur':
            return {
                ...base,
                radius: clampNumber(stored.radius, FILTER_LIMITS.radius, base.radius)
            };
        case 'median':
            return {
                ...base,
                radius: clampNumber(stored.radius, FILTER_LIMITS.medianRadius, base.radius)
            };
        case 'unsharpMask':
            return {
                ...base,
                amount: clampNumber(stored.amount, FILTER_LIMITS.amount, base.amount),
                radius: clampNumber(stored.radius, FILTER_LIMITS.radius, base.radius),
                threshold: clampNumber(stored.threshold, FILTER_LIMITS.threshold, base.threshold)
            };
        case 'motionBlur':
            return {
                ...base,
                angle: clampNumber(stored.angle, FILTER_LIMITS.angle, base.angle),
                distance: clampNumber(stored.distance, FILTER_LIMITS.distance, base.distance)
            };
        case 'addNoise':
            return {
                ...base,
                amount: clampNumber(stored.amount, FILTER_LIMITS.noise, base.amount),
                monochrome:
                    typeof stored.monochrome === 'boolean' ? stored.monochrome : base.monochrome,
                distribution: stored.distribution === 'uniform' ? 'uniform' : 'gaussian',
                seed: normalizeSeed(stored.seed, base.seed)
            };
        case 'pixelate':
            return {
                ...base,
                cellSize: Math.round(
                    clampNumber(stored.cellSize, FILTER_LIMITS.cellSize, base.cellSize)
                )
            };
    }
}
