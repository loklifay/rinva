import type {
    BevelKind,
    BevelStyle,
    BevelTechnique,
    BlendIf,
    BlendIfChannel,
    BlendIfChannelKey,
    BlendIfRange,
    BlendMode,
    ColorOverlayStyle,
    ContourId,
    ContourShape,
    DropShadowStyle,
    GlobalLight,
    GlowSource,
    GradientOverlayStyle,
    GradientStop,
    InnerGlowStyle,
    InnerShadowStyle,
    LayerStyle,
    OuterGlowStyle,
    PatternOverlayStyle,
    SatinStyle,
    StrokeFill,
    StrokePosition,
    StrokeStyle,
    StyleGradient
} from '#lib/types/designer.js';
import { CONTOUR_IDS } from './contours';
import { isGradientShape } from './gradientGeometry';
import { isBlendMode } from './blendCatalog';
import { PATTERN_SCALE, isKnownPattern, type PatternCheck } from './patterns';

/**
 * Style parameter limits for the style dialog and for normalizing loaded styles. Stroke width and
 * shadow spread count silhouette-growing passes, so an unbounded size would stall compositing.
 */
export const STYLE_LIMITS = {
    opacity: { min: 0, max: 100 },
    percent: { min: 0, max: 100 },
    range: { min: 1, max: 100 },
    strokeWidth: { min: 1, max: 50 },
    size: { min: 0, max: 100 },
    distance: { min: 0, max: 200 },
    angle: { min: -180, max: 180 },
    soften: { min: 0, max: 16 },
    depth: { min: 1, max: 1000 },
    altitude: { min: 0, max: 90 },
    gradientScale: { min: 10, max: 150 },
    patternScale: PATTERN_SCALE,
    gradientStops: { min: 2, max: 16 },
    blendIf: { min: 0, max: 255 }
} as const;

// Defaults follow Photoshop; they are document values and do not depend on the theme.
const LINEAR_CONTOUR = { contour: 'linear', antiAliased: false } as const;

const DEFAULT_GRADIENT: StyleGradient = {
    stops: [
        { position: 0, color: '#000000', opacity: 100 },
        { position: 100, color: '#ffffff', opacity: 100 }
    ],
    kind: 'linear',
    angle: 90,
    scale: 100,
    reverse: false
};

export const DEFAULT_GLOBAL_LIGHT: GlobalLight = { angle: 120, altitude: 30 };

export const BLEND_IF_CHANNELS = [
    'gray',
    'red',
    'green',
    'blue'
] as const satisfies readonly BlendIfChannelKey[];

export const NEUTRAL_BLEND_IF_RANGE: BlendIfRange = { black: [0, 0], white: [255, 255] };

const NEUTRAL_BLEND_IF_CHANNEL: BlendIfChannel = {
    layer: NEUTRAL_BLEND_IF_RANGE,
    underlying: NEUTRAL_BLEND_IF_RANGE
};

export const DEFAULT_LAYER_STYLE: LayerStyle = {
    fillOpacity: 100,
    blendInteriorAsGroup: false,
    channels: { red: true, green: true, blue: true },
    blendIf: {
        gray: NEUTRAL_BLEND_IF_CHANNEL,
        red: NEUTRAL_BLEND_IF_CHANNEL,
        green: NEUTRAL_BLEND_IF_CHANNEL,
        blue: NEUTRAL_BLEND_IF_CHANNEL
    },
    dropShadow: {
        enabled: false,
        blendMode: 'multiply',
        opacity: 75,
        color: '#000000',
        useGlobalLight: true,
        angle: 120,
        distance: 5,
        spread: 0,
        size: 5,
        noise: 0,
        knockout: true,
        ...LINEAR_CONTOUR
    },
    outerGlow: {
        enabled: false,
        blendMode: 'screen',
        opacity: 75,
        color: '#ffffbe',
        spread: 0,
        size: 5,
        noise: 0,
        range: 50,
        ...LINEAR_CONTOUR
    },
    innerShadow: {
        enabled: false,
        blendMode: 'multiply',
        opacity: 75,
        color: '#000000',
        useGlobalLight: true,
        angle: 120,
        distance: 5,
        choke: 0,
        size: 5,
        noise: 0,
        ...LINEAR_CONTOUR
    },
    innerGlow: {
        enabled: false,
        blendMode: 'screen',
        opacity: 75,
        color: '#ffffbe',
        source: 'edge',
        choke: 0,
        size: 5,
        noise: 0,
        range: 50,
        ...LINEAR_CONTOUR
    },
    satin: {
        enabled: false,
        blendMode: 'multiply',
        opacity: 50,
        color: '#000000',
        angle: 19,
        distance: 11,
        size: 14,
        invert: true,
        ...LINEAR_CONTOUR
    },
    colorOverlay: { enabled: false, blendMode: 'normal', opacity: 100, color: '#ff0000' },
    gradientOverlay: {
        enabled: false,
        blendMode: 'normal',
        opacity: 100,
        ...DEFAULT_GRADIENT
    },
    patternOverlay: {
        enabled: false,
        blendMode: 'normal',
        opacity: 100,
        pattern: 'checker',
        scale: 100
    },
    stroke: {
        enabled: false,
        blendMode: 'normal',
        opacity: 100,
        width: 3,
        position: 'outside',
        fill: 'color',
        color: '#000000',
        gradient: DEFAULT_GRADIENT,
        pattern: 'checker',
        patternScale: 100
    },
    bevel: {
        enabled: false,
        kind: 'inner',
        technique: 'smooth',
        useGlobalLight: true,
        ...LINEAR_CONTOUR,
        depth: 100,
        direction: 'up',
        size: 5,
        soften: 0,
        angle: 120,
        altitude: 30,
        highlightColor: '#ffffff',
        highlightMode: 'screen',
        highlightOpacity: 75,
        shadowColor: '#000000',
        shadowMode: 'multiply',
        shadowOpacity: 75
    }
};

/** Effect order in the style dialog, top to bottom, as in Photoshop. */
export const STYLE_EFFECTS = [
    'bevel',
    'stroke',
    'innerShadow',
    'innerGlow',
    'satin',
    'colorOverlay',
    'gradientOverlay',
    'patternOverlay',
    'outerGlow',
    'dropShadow'
] as const satisfies readonly (keyof LayerStyle)[];

export type StyleEffectKey = (typeof STYLE_EFFECTS)[number];

/** Whether the style has anything that needs a buffer. */
export function isStyleActive(style: LayerStyle | null): boolean {
    if (!style) return false;
    return (
        style.fillOpacity < 100 ||
        restrictsChannels(style) ||
        restrictsBlendIf(style) ||
        STYLE_EFFECTS.some((key) => style[key].enabled)
    );
}

export function restrictsChannels(style: LayerStyle): boolean {
    const { red, green, blue } = style.channels;
    return !red || !green || !blue;
}

export function isNeutralBlendIfRange({ black, white }: BlendIfRange): boolean {
    return black[1] <= 0 && white[0] >= 255;
}

/** Whether "Blend If" hides any layer pixels. */
export function restrictsBlendIf(style: LayerStyle): boolean {
    return BLEND_IF_CHANNELS.some((key) => {
        const channel = style.blendIf[key];
        return !isNeutralBlendIfRange(channel.layer) || !isNeutralBlendIfRange(channel.underlying);
    });
}

/** Light angle and altitude of an effect: its own or the document's global one. */
export function lightOf(
    effect: { useGlobalLight: boolean; angle: number },
    altitude: number,
    global: GlobalLight
): GlobalLight {
    return effect.useGlobalLight ? global : { angle: effect.angle, altitude };
}

/** The store keeps light as a copy, so compare by value. */
export function sameGlobalLight(a: GlobalLight, b: GlobalLight): boolean {
    return a.angle === b.angle && a.altitude === b.altitude;
}

/** Document lighting from a project; an invalid field takes the Photoshop default (120°, 30°). */
export function normalizeGlobalLight(value: unknown): GlobalLight {
    if (!isFields(value)) return DEFAULT_GLOBAL_LIGHT;
    return {
        angle: angleOf(value.angle, DEFAULT_GLOBAL_LIGHT.angle),
        altitude: numberIn(value.altitude, STYLE_LIMITS.altitude, DEFAULT_GLOBAL_LIGHT.altitude)
    };
}

export function withEffect<K extends StyleEffectKey>(
    style: LayerStyle,
    key: K,
    patch: Partial<LayerStyle[K]>
): LayerStyle {
    return { ...style, [key]: { ...style[key], ...patch } };
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberIn(value: unknown, range: { min: number; max: number }, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(range.max, Math.max(range.min, value));
}

/** Wraps an angle into (−180, 180]; 270° becomes −90°, not 180°. */
function angleOf(value: unknown, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const wrapped = ((((value + 180) % 360) + 360) % 360) - 180;
    return wrapped === -180 ? 180 : wrapped;
}

function colorOf(value: unknown, fallback: string): string {
    return typeof value === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)
        ? value
        : fallback;
}

function modeOf(value: unknown, fallback: BlendMode): BlendMode {
    return isBlendMode(value) ? value : fallback;
}

function flagOf(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
    return options.includes(value as T) ? (value as T) : fallback;
}

/** Common effect fields. A section without `enabled` is legacy: enabled, normal blend. */
function effectOf<T extends { enabled: boolean; blendMode: BlendMode; opacity: number }>(
    raw: Fields,
    defaults: T
): Pick<T, 'enabled' | 'blendMode' | 'opacity'> {
    const legacy = raw.enabled === undefined;
    return {
        enabled: legacy ? true : flagOf(raw.enabled, false),
        blendMode: legacy ? 'normal' : modeOf(raw.blendMode, defaults.blendMode),
        opacity: numberIn(raw.opacity, STYLE_LIMITS.opacity, defaults.opacity)
    };
}

function contourOf(raw: Fields): ContourShape {
    return {
        contour: oneOf<ContourId>(raw.contour, CONTOUR_IDS, 'linear'),
        antiAliased: flagOf(raw.antiAliased, false)
    };
}

/** Global light defaults to off for styles lacking the field, since they carry their own angle. */
function globalLightFlagOf(raw: Fields): boolean {
    return flagOf(raw.useGlobalLight, false);
}

function gradientOf(raw: Fields, base: StyleGradient): StyleGradient {
    return {
        stops: stopsOf(raw.stops),
        kind: isGradientShape(raw.kind) ? raw.kind : base.kind,
        angle: angleOf(raw.angle, base.angle),
        scale: numberIn(raw.scale, STYLE_LIMITS.gradientScale, base.scale),
        reverse: flagOf(raw.reverse, base.reverse)
    };
}

function strokeOf(raw: Fields, accepts: PatternCheck): StrokeStyle {
    const base = DEFAULT_LAYER_STYLE.stroke;
    return {
        ...effectOf(raw, base),
        width: numberIn(raw.width, STYLE_LIMITS.strokeWidth, base.width),
        position: oneOf<StrokePosition>(
            raw.position,
            ['outside', 'inside', 'center'],
            base.position
        ),
        fill: oneOf<StrokeFill>(raw.fill, ['color', 'gradient', 'pattern'], base.fill),
        color: colorOf(raw.color, base.color),
        gradient: gradientOf(isFields(raw.gradient) ? raw.gradient : {}, base.gradient),
        pattern: accepts(raw.pattern) ? raw.pattern : base.pattern,
        patternScale: numberIn(raw.patternScale, STYLE_LIMITS.patternScale, base.patternScale)
    };
}

/** A legacy-format shadow is given by an offset rather than angle and distance. */
function dropShadowOf(raw: Fields): DropShadowStyle {
    const base = DEFAULT_LAYER_STYLE.dropShadow;
    const legacy = raw.enabled === undefined;
    let { angle, distance, size } = raw;
    if (legacy) {
        const offsetX = numberIn(raw.offsetX, { min: -Infinity, max: Infinity }, 0);
        const offsetY = numberIn(raw.offsetY, { min: -Infinity, max: Infinity }, 0);
        angle = (Math.atan2(offsetY, -offsetX) * 180) / Math.PI;
        distance = Math.hypot(offsetX, offsetY);
        size = raw.blur;
    }
    return {
        ...effectOf(raw, base),
        ...contourOf(raw),
        color: colorOf(raw.color, base.color),
        useGlobalLight: globalLightFlagOf(raw),
        angle: angleOf(angle, base.angle),
        distance: numberIn(distance, STYLE_LIMITS.distance, base.distance),
        spread: numberIn(raw.spread, STYLE_LIMITS.percent, base.spread),
        size: numberIn(size, STYLE_LIMITS.size, base.size),
        noise: numberIn(raw.noise, STYLE_LIMITS.percent, base.noise),
        knockout: flagOf(raw.knockout, base.knockout)
    };
}

function outerGlowOf(raw: Fields): OuterGlowStyle {
    const base = DEFAULT_LAYER_STYLE.outerGlow;
    const size = raw.enabled === undefined ? raw.blur : raw.size;
    return {
        ...effectOf(raw, base),
        ...contourOf(raw),
        color: colorOf(raw.color, base.color),
        spread: numberIn(raw.spread, STYLE_LIMITS.percent, base.spread),
        size: numberIn(size, STYLE_LIMITS.size, base.size),
        noise: numberIn(raw.noise, STYLE_LIMITS.percent, base.noise),
        range: numberIn(raw.range, STYLE_LIMITS.range, base.range)
    };
}

function innerShadowOf(raw: Fields): InnerShadowStyle {
    const base = DEFAULT_LAYER_STYLE.innerShadow;
    return {
        ...effectOf(raw, base),
        ...contourOf(raw),
        color: colorOf(raw.color, base.color),
        useGlobalLight: globalLightFlagOf(raw),
        angle: angleOf(raw.angle, base.angle),
        distance: numberIn(raw.distance, STYLE_LIMITS.distance, base.distance),
        choke: numberIn(raw.choke, STYLE_LIMITS.percent, base.choke),
        size: numberIn(raw.size, STYLE_LIMITS.size, base.size),
        noise: numberIn(raw.noise, STYLE_LIMITS.percent, base.noise)
    };
}

function innerGlowOf(raw: Fields): InnerGlowStyle {
    const base = DEFAULT_LAYER_STYLE.innerGlow;
    return {
        ...effectOf(raw, base),
        ...contourOf(raw),
        color: colorOf(raw.color, base.color),
        source: oneOf<GlowSource>(raw.source, ['edge', 'center'], base.source),
        choke: numberIn(raw.choke, STYLE_LIMITS.percent, base.choke),
        size: numberIn(raw.size, STYLE_LIMITS.size, base.size),
        noise: numberIn(raw.noise, STYLE_LIMITS.percent, base.noise),
        range: numberIn(raw.range, STYLE_LIMITS.range, base.range)
    };
}

function satinOf(raw: Fields): SatinStyle {
    const base = DEFAULT_LAYER_STYLE.satin;
    return {
        ...effectOf(raw, base),
        ...contourOf(raw),
        color: colorOf(raw.color, base.color),
        angle: angleOf(raw.angle, base.angle),
        distance: numberIn(raw.distance, STYLE_LIMITS.distance, base.distance),
        size: numberIn(raw.size, STYLE_LIMITS.size, base.size),
        invert: flagOf(raw.invert, base.invert)
    };
}

function colorOverlayOf(raw: Fields): ColorOverlayStyle {
    const base = DEFAULT_LAYER_STYLE.colorOverlay;
    return { ...effectOf(raw, base), color: colorOf(raw.color, base.color) };
}

/** Stops by ascending position; fewer than two give the default gradient. */
function stopsOf(value: unknown): GradientStop[] {
    const base = DEFAULT_LAYER_STYLE.gradientOverlay.stops;
    if (!Array.isArray(value)) return base;
    const stops = value
        .filter(isFields)
        .slice(0, STYLE_LIMITS.gradientStops.max)
        .map((stop) => ({
            position: numberIn(stop.position, STYLE_LIMITS.percent, 0),
            color: colorOf(stop.color, '#000000'),
            opacity: numberIn(stop.opacity, STYLE_LIMITS.opacity, 100)
        }))
        .sort((a, b) => a.position - b.position);
    return stops.length >= STYLE_LIMITS.gradientStops.min ? stops : base;
}

function gradientOverlayOf(raw: Fields): GradientOverlayStyle {
    const base = DEFAULT_LAYER_STYLE.gradientOverlay;
    return { ...effectOf(raw, base), ...gradientOf(raw, base) };
}

function patternOverlayOf(raw: Fields, accepts: PatternCheck): PatternOverlayStyle {
    const base = DEFAULT_LAYER_STYLE.patternOverlay;
    return {
        ...effectOf(raw, base),
        pattern: accepts(raw.pattern) ? raw.pattern : base.pattern,
        scale: numberIn(raw.scale, STYLE_LIMITS.patternScale, base.scale)
    };
}

function bevelOf(raw: Fields): BevelStyle {
    const base = DEFAULT_LAYER_STYLE.bevel;
    return {
        enabled: flagOf(raw.enabled, false),
        kind: oneOf<BevelKind>(raw.kind, ['inner', 'outer', 'emboss', 'pillow'], base.kind),
        technique: oneOf<BevelTechnique>(
            raw.technique,
            ['smooth', 'chiselHard', 'chiselSoft'],
            base.technique
        ),
        useGlobalLight: globalLightFlagOf(raw),
        ...contourOf(raw),
        depth: numberIn(raw.depth, STYLE_LIMITS.depth, base.depth),
        direction: oneOf(raw.direction, ['up', 'down'] as const, base.direction),
        size: numberIn(raw.size, STYLE_LIMITS.size, base.size),
        soften: numberIn(raw.soften, STYLE_LIMITS.soften, base.soften),
        angle: angleOf(raw.angle, base.angle),
        altitude: numberIn(raw.altitude, STYLE_LIMITS.altitude, base.altitude),
        highlightColor: colorOf(raw.highlightColor, base.highlightColor),
        highlightMode: modeOf(raw.highlightMode, base.highlightMode),
        highlightOpacity: numberIn(
            raw.highlightOpacity,
            STYLE_LIMITS.opacity,
            base.highlightOpacity
        ),
        shadowColor: colorOf(raw.shadowColor, base.shadowColor),
        shadowMode: modeOf(raw.shadowMode, base.shadowMode),
        shadowOpacity: numberIn(raw.shadowOpacity, STYLE_LIMITS.opacity, base.shadowOpacity)
    };
}

/** A "Blend If" slider as ordered integers 0…255; each half is no further left than the last. */
function blendIfRangeOf(value: unknown): BlendIfRange {
    const raw = isFields(value) ? value : {};
    const pair = (pairValue: unknown): unknown[] => (Array.isArray(pairValue) ? pairValue : []);
    const [blackFrom, blackTo] = pair(raw.black);
    const [whiteFrom, whiteTo] = pair(raw.white);
    let floor: number = STYLE_LIMITS.blendIf.min;
    const next = (point: unknown, fallback: number) => {
        floor = Math.max(floor, Math.round(numberIn(point, STYLE_LIMITS.blendIf, fallback)));
        return floor;
    };
    const black: [number, number] = [next(blackFrom, 0), next(blackTo, 0)];
    const white: [number, number] = [next(whiteFrom, 255), next(whiteTo, 255)];
    return { black, white };
}

function blendIfOf(value: unknown): BlendIf {
    const raw = isFields(value) ? value : {};
    const channelOf = (channel: unknown): BlendIfChannel => {
        const fields = isFields(channel) ? channel : {};
        return {
            layer: blendIfRangeOf(fields.layer),
            underlying: blendIfRangeOf(fields.underlying)
        };
    };
    return {
        gray: channelOf(raw.gray),
        red: channelOf(raw.red),
        green: channelOf(raw.green),
        blue: channelOf(raw.blue)
    };
}

/**
 * Normalizes an external style to a complete one within [`STYLE_LIMITS`]: invalid fields take
 * defaults and legacy sections (`shadow`, `glow`) convert. A non-object gives `null` (no style).
 * `accepts` as in `normalizeFill`.
 */
export function normalizeLayerStyle(
    value: unknown,
    accepts: PatternCheck = isKnownPattern
): LayerStyle | null {
    if (!isFields(value)) return null;
    const section = (key: string, legacyKey?: string): Fields | null => {
        const raw = value[key] ?? (legacyKey ? value[legacyKey] : undefined);
        return isFields(raw) ? raw : null;
    };
    const read = <T>(raw: Fields | null, parse: (raw: Fields) => T, fallback: T): T =>
        raw ? parse(raw) : fallback;
    const base = DEFAULT_LAYER_STYLE;
    const channels = isFields(value.channels) ? value.channels : {};
    return {
        fillOpacity: numberIn(value.fillOpacity, STYLE_LIMITS.opacity, base.fillOpacity),
        blendInteriorAsGroup: flagOf(value.blendInteriorAsGroup, base.blendInteriorAsGroup),
        channels: {
            red: flagOf(channels.red, true),
            green: flagOf(channels.green, true),
            blue: flagOf(channels.blue, true)
        },
        blendIf: blendIfOf(value.blendIf),
        dropShadow: read(section('dropShadow', 'shadow'), dropShadowOf, base.dropShadow),
        outerGlow: read(section('outerGlow', 'glow'), outerGlowOf, base.outerGlow),
        innerShadow: read(section('innerShadow'), innerShadowOf, base.innerShadow),
        innerGlow: read(section('innerGlow'), innerGlowOf, base.innerGlow),
        satin: read(section('satin'), satinOf, base.satin),
        colorOverlay: read(section('colorOverlay'), colorOverlayOf, base.colorOverlay),
        gradientOverlay: read(section('gradientOverlay'), gradientOverlayOf, base.gradientOverlay),
        patternOverlay: read(
            section('patternOverlay'),
            (raw) => patternOverlayOf(raw, accepts),
            base.patternOverlay
        ),
        stroke: read(section('stroke'), (raw) => strokeOf(raw, accepts), base.stroke),
        bevel: read(section('bevel'), bevelOf, base.bevel)
    };
}
