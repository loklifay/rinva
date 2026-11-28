import { applyVibrance } from '../adjustments/apply';
import { linearToSrgb, srgbToLinear } from '../colorMath';
import type { DocumentSize } from '../gradientGeometry';
import type { FilterFrame, PixelImage } from './apply';
import {
    boxMean,
    gridFactor,
    gridFor,
    gridRadius,
    guidedCoarse,
    guidedCoefficients,
    guidedOutput,
    guidedReach,
    guidedRows,
    hash01,
    pool,
    scaledRadius,
    smoothstep,
    tabulate
} from './planes';
import type { CameraRawSettings } from './types';

/**
 * Camera Raw filter. Stages: white balance and exposure in linear light, dehaze, tone, texture
 * and clarity, vibrance and saturation, vignette, grain. After exposure values are gamma-encoded
 * and unclamped above. Window radii are in document pixels.
 */

/** Base window for highlights, shadows and clarity. */
const TONE_RADIUS = 30;
/** Base variance threshold: steps above about 0.1 in luminance count as edges. */
const TONE_EPSILON = 0.01;
/** Dark channel window: a 15×15 square, as in He, Sun and Tang. */
const DARK_RADIUS = 7;
const DEHAZE_RADIUS = 30;
const DEHAZE_EPSILON = 0.001;
/** Lower bound `t0` of transmission from the same paper; without it dense haze amplifies noise. */
const MIN_TRANSMISSION = 0.1;
/** Texture window: the difference from its mean is detail finer than clarity picks up. */
const TEXTURE_RADIUS = 3;
/** Grey that negative dehaze pulls toward. */
const HAZE_LEVEL = 0.8;

const KELVIN_NEUTRAL = 6500;
/** Temperature shift at the scale end in mireds: ±100 is roughly 3900..18600 K. */
const MIRED_RANGE = 100;
/** Tint shift at the scale end: Duv distance from the Planckian locus in CIE 1960 uv. */
const DUV_RANGE = 0.04;

/** Top of the tone tables: +5 stops of exposure lifts white to about 4.3. */
const TONE_DOMAIN = 8;
/** Table nodes per unit of value. */
const TABLE_RESOLUTION = 1024;

/**
 * Chromaticity of a Planckian radiator, cubic approximations by Kim et al. (2002) as given in
 * the Wikipedia article "Planckian locus". Valid for 1667..25000 K.
 */
function planckianXy(kelvin: number): [number, number] {
    const t = Math.min(25000, Math.max(1667, kelvin));
    const t2 = t * t;
    const t3 = t2 * t;
    const x =
        t <= 4000
            ? -0.2661239e9 / t3 - 0.2343589e6 / t2 + 0.8776956e3 / t + 0.17991
            : -3.0258469e9 / t3 + 2.1070379e6 / t2 + 0.2226347e3 / t + 0.24039;
    const x2 = x * x;
    const x3 = x2 * x;
    const y =
        t <= 2222
            ? -1.1063814 * x3 - 1.3481102 * x2 + 2.18555832 * x - 0.20219683
            : t <= 4000
              ? -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867
              : 3.081758 * x3 - 5.8733867 * x2 + 3.75112997 * x - 0.37001483;
    return [x, y];
}

function xyToUv([x, y]: [number, number]): [number, number] {
    const d = -2 * x + 12 * y + 3;
    return [(4 * x) / d, (6 * y) / d];
}

/** White point in linear sRGB: locus point at `kelvin` offset by `duv` across it (+ is green). */
function whitePoint(kelvin: number, duv: number): [number, number, number] {
    const [u, v] = xyToUv(planckianXy(kelvin));
    const [u1, v1] = xyToUv(planckianXy(kelvin - 10));
    const [u2, v2] = xyToUv(planckianXy(kelvin + 10));
    const length = Math.hypot(u2 - u1, v2 - v1);
    let normalU = -(v2 - v1) / length;
    let normalV = (u2 - u1) / length;
    if (normalV < 0) {
        normalU = -normalU;
        normalV = -normalV;
    }
    const pu = u + duv * normalU;
    const pv = v + duv * normalV;
    const d = 2 * pu - 8 * pv + 4;
    const x = (3 * pu) / d;
    const y = (2 * pv) / d;
    const bigX = x / y;
    const bigZ = (1 - x - y) / y;
    return [
        3.2404542 * bigX - 1.5371385 - 0.4985314 * bigZ,
        -0.969266 * bigX + 1.8760108 + 0.041556 * bigZ,
        0.0556434 * bigX - 0.2040259 + 1.0572252 * bigZ
    ];
}

/**
 * Linear-light channel gains for white balance (a von Kries transform) and exposure, normalised
 * so grey keeps its luminance. A warmer slider models a bluer source illuminant.
 */
function channelGains(settings: CameraRawSettings): [number, number, number] {
    const exposure = 2 ** settings.exposure;
    if (settings.temperature === 0 && settings.tint === 0) return [exposure, exposure, exposure];
    const mired = 1e6 / KELVIN_NEUTRAL - (settings.temperature / 100) * MIRED_RANGE;
    const source = whitePoint(1e6 / mired, (settings.tint / 100) * DUV_RANGE);
    const target = whitePoint(KELVIN_NEUTRAL, 0);
    const gains = target.map((value, channel) => value / source[channel]);
    const grey = 0.2126 * gains[0] + 0.7152 * gains[1] + 0.0722 * gains[2];
    return [
        (gains[0] / grey) * exposure,
        (gains[1] / grey) * exposure,
        (gains[2] / grey) * exposure
    ];
}

/** Maps a channel byte to a gamma-encoded value after a linear-light gain. */
function channelTable(gain: number): Float32Array {
    const table = new Float32Array(256);
    for (let value = 0; value < 256; value++) {
        table[value] = linearToSrgb(srgbToLinear(value / 255) * gain);
    }
    return table;
}

/** Shared tone curve: contrast is a cubic S-curve around 18% grey (0.46 sRGB). */
function toneCurve(contrast: number, whites: number, blacks: number): (value: number) => number {
    const pivot = 0.46;
    return (value) => {
        let result = value;
        if (result < 1) result += 1.8 * contrast * result * (1 - result) * (result - pivot);
        result += 0.25 * whites * smoothstep(0.5, 1, result);
        result += 0.15 * blacks * (1 - smoothstep(0, 0.5, result));
        return result;
    };
}

/** Gain by base brightness, up to 1.5 stops; on gamma-encoded values it is `2^(stops/2.4)`. */
function toneGain(shadows: number, highlights: number): (base: number) => number {
    return (base) => {
        const stops =
            1.5 * shadows * (1 - smoothstep(0, 0.6, base)) +
            1.5 * highlights * smoothstep(0.4, 1, base);
        return 2 ** (stops / 2.4);
    };
}

/** Minimum over a `2·radius + 1` square (van Herk and Gil-Werman erosion). */
function erode(plane: Float32Array, width: number, height: number, radius: number): void {
    if (radius < 1) return;
    const window = 2 * radius + 1;
    const longest = Math.max(width, height) + 2 * radius;
    const padded = new Float32Array(longest);
    const head = new Float32Array(longest);
    const tail = new Float32Array(longest);
    const line = (start: number, step: number, length: number) => {
        const total = length + 2 * radius;
        for (let i = 0; i < total; i++) {
            padded[i] = plane[start + Math.min(length - 1, Math.max(0, i - radius)) * step];
        }
        for (let i = 0; i < total; i++) {
            head[i] = i % window === 0 ? padded[i] : Math.min(head[i - 1], padded[i]);
        }
        for (let i = total - 1; i >= 0; i--) {
            tail[i] =
                i % window === window - 1 || i === total - 1
                    ? padded[i]
                    : Math.min(tail[i + 1], padded[i]);
        }
        for (let i = 0; i < length; i++) {
            plane[start + i * step] = Math.min(tail[i], head[i + 2 * radius]);
        }
    };
    for (let y = 0; y < height; y++) line(y * width, 1, width);
    for (let x = 0; x < width; x++) line(x, width, height);
}

/**
 * Haze transmission from the dark channel (He, Sun and Tang, 2009), refined by a guided filter.
 * Atmospheric light is fixed at white so partial renders match the document.
 */
function hazeTransmission(
    data: Uint8ClampedArray,
    plan: DevelopPlan,
    width: number,
    height: number,
    frame: FilterFrame
): Float32Array {
    const count = width * height;
    const dark = new Float32Array(count);
    const guide = new Float32Array(count);
    const [red, green, blue] = plan.channels;
    for (let p = 0, i = 0; p < count; p++, i += 4) {
        const r = red[data[i]];
        const g = green[data[i + 1]];
        const b = blue[data[i + 2]];
        dark[p] = Math.min(1, r, g, b);
        guide[p] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const darkRadius = plan.windows.dark;
    const radius = plan.windows.dehaze;
    let refined: Float32Array;
    if (radius < 1) {
        erode(dark, width, height, darkRadius);
        refined = dark;
    } else {
        const grid = gridFor(radius, frame.x * frame.scale, frame.y * frame.scale, width, height);
        const coarseDark = pool(dark, width, height, grid, 'min');
        erode(coarseDark, grid.width, grid.height, gridRadius(darkRadius, grid.factor));
        const { slope, offset } = guidedCoefficients(
            pool(guide, width, height, grid, 'mean'),
            coarseDark,
            grid.width,
            grid.height,
            gridRadius(radius, grid.factor),
            plan.hazeEpsilon
        );
        refined = guidedOutput(guide, width, height, { grid, slope, offset });
    }
    for (let p = 0; p < count; p++) {
        refined[p] = Math.max(plan.minTransmission, 1 - plan.haze * refined[p]);
    }
    return refined;
}

function needsTone(settings: CameraRawSettings): boolean {
    return settings.shadows !== 0 || settings.highlights !== 0 || settings.clarity !== 0;
}

/**
 * Development numbers shared by the canvas code and the GPU shader. `curve` and `gains` are read
 * at the nearest node; windows are in buffer pixels.
 */
export interface DevelopPlan {
    channels: Float32Array[];
    curve: Uint8ClampedArray;
    gains: Float32Array;
    resolution: number;
    /** Dehaze strength `ω`; 0 removes no haze. */
    haze: number;
    clarity: number;
    texture: number;
    localTone: boolean;
    windows: { tone: number; dark: number; dehaze: number; texture: number };
    toneEpsilon: number;
    hazeEpsilon: number;
    minTransmission: number;
}

export function developPlan(settings: CameraRawSettings, scale: number): DevelopPlan {
    const dehaze = settings.dehaze / 100;
    const hazeMix = dehaze < 0 ? -0.6 * dehaze : 0;
    const channels = channelGains(settings).map((gain) => {
        const table = channelTable(gain);
        for (let value = 0; value < 256; value++) {
            table[value] += (HAZE_LEVEL - table[value]) * hazeMix;
        }
        return table;
    });
    const tone = toneCurve(settings.contrast / 100, settings.whites / 100, settings.blacks / 100);
    return {
        channels,
        curve: Uint8ClampedArray.from(
            tabulate((value) => tone(value) * 255, TONE_DOMAIN, TABLE_RESOLUTION)
        ),
        gains: tabulate(
            toneGain(settings.shadows / 100, settings.highlights / 100),
            2,
            TABLE_RESOLUTION
        ),
        resolution: TABLE_RESOLUTION,
        haze: dehaze > 0 ? 0.9 * dehaze : 0,
        clarity: 0.8 * (settings.clarity / 100),
        texture: settings.texture / 100,
        localTone: needsTone(settings),
        windows: {
            tone: scaledRadius(TONE_RADIUS, scale),
            dark: scaledRadius(DARK_RADIUS, scale),
            dehaze: scaledRadius(DEHAZE_RADIUS, scale),
            texture: scaledRadius(TEXTURE_RADIUS, scale)
        },
        toneEpsilon: TONE_EPSILON,
        hazeEpsilon: DEHAZE_EPSILON,
        minTransmission: MIN_TRANSMISSION
    };
}

/** 256-entry channel tables when no neighbourhood edit or dehaze is active; `null` otherwise. */
export function developLuts(plan: DevelopPlan): Uint8ClampedArray[] | null {
    if (plan.haze > 0 || plan.localTone || plan.texture !== 0) return null;
    const { curve, resolution } = plan;
    const last = curve.length - 1;
    const curveAt = (value: number) => {
        const index = (value * resolution + 0.5) | 0;
        return curve[index < 0 ? 0 : index > last ? last : index];
    };
    return plan.channels.map((table) => Uint8ClampedArray.from(table, curveAt));
}

export function isBasicNeutral(settings: CameraRawSettings): boolean {
    return (
        settings.temperature === 0 &&
        settings.tint === 0 &&
        settings.exposure === 0 &&
        settings.contrast === 0 &&
        settings.highlights === 0 &&
        settings.shadows === 0 &&
        settings.whites === 0 &&
        settings.blacks === 0 &&
        settings.texture === 0 &&
        settings.clarity === 0 &&
        settings.dehaze === 0
    );
}

/** Basic settings except vibrance; channels go through tables, not planes (288 MB on 24 MP). */
function develop(image: PixelImage, settings: CameraRawSettings, frame: FilterFrame): void {
    const { data, width, height } = image;
    const count = width * height;
    const scale = frame.scale;
    const plan = developPlan(settings, scale);
    const [red, green, blue] = plan.channels;
    const { curve, resolution } = plan;
    const last = curve.length - 1;

    const luts = developLuts(plan);
    if (luts) {
        const [redLut, greenLut, blueLut] = luts;
        for (let i = 0; i < data.length; i += 4) {
            data[i] = redLut[data[i]];
            data[i + 1] = greenLut[data[i + 1]];
            data[i + 2] = blueLut[data[i + 2]];
        }
        return;
    }

    const local = plan.localTone || plan.texture !== 0;
    const transmission = plan.haze > 0 ? hazeTransmission(data, plan, width, height, frame) : null;
    const luma = new Float32Array(count);
    if (local) {
        for (let p = 0, i = 0; p < count; p++, i += 4) {
            let r = red[data[i]];
            let g = green[data[i + 1]];
            let b = blue[data[i + 2]];
            if (transmission) {
                const t = transmission[p];
                r = 1 - (1 - r) / t;
                g = 1 - (1 - g) / t;
                b = 1 - (1 - b) / t;
            }
            luma[p] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
    }

    const { localTone, gains, clarity, texture } = plan;
    const toneRadius = plan.windows.tone;
    const base =
        localTone && toneRadius >= 1
            ? guidedRows(
                  guidedCoarse(
                      luma,
                      luma,
                      width,
                      height,
                      toneRadius,
                      plan.toneEpsilon,
                      frame.x * scale,
                      frame.y * scale
                  ),
                  width,
                  height
              )
            : null;
    const band = texture !== 0 ? boxMean(luma, width, height, plan.windows.texture) : null;
    const lastGain = gains.length - 1;

    for (let y = 0, p = 0, i = 0; y < height; y++) {
        base?.load(y);
        for (let x = 0; x < width; x++, p++, i += 4) {
            let r = red[data[i]];
            let g = green[data[i + 1]];
            let b = blue[data[i + 2]];
            if (transmission) {
                const t = transmission[p];
                r = 1 - (1 - r) / t;
                g = 1 - (1 - g) / t;
                b = 1 - (1 - b) / t;
            }
            let gain = 1;
            let detail = 0;
            if (localTone) {
                const level = base ? base.slope[x] * luma[p] + base.offset[x] : luma[p];
                const gainIndex = (level * resolution + 0.5) | 0;
                gain = gains[gainIndex < 0 ? 0 : gainIndex > lastGain ? lastGain : gainIndex];
                const midtones = Math.max(0, Math.min(1, 4 * level * (1 - level)));
                detail = clarity * (luma[p] - level) * midtones;
            }
            if (band) detail += texture * (luma[p] - band[p]);
            let index = ((r + detail) * gain * resolution + 0.5) | 0;
            data[i] = curve[index < 0 ? 0 : index > last ? last : index];
            index = ((g + detail) * gain * resolution + 0.5) | 0;
            data[i + 1] = curve[index < 0 ? 0 : index > last ? last : index];
            index = ((b + detail) * gain * resolution + 0.5) | 0;
            data[i + 2] = curve[index < 0 ? 0 : index > last ? last : index];
        }
    }
}

/**
 * Vignette relative to the document frame. Roundness 0 is an ellipse, +100 a circle, -100 a
 * near-rectangle. Darkening multiplies the colour, lightening pulls it toward white.
 */
export interface VignetteShape {
    amount: number;
    power: number;
    halfWidth: number;
    halfHeight: number;
    axisX: number;
    axisY: number;
    /**
     * Falloff weight by `|dx/axisX|^power + |dy/axisY|^power`, in steps of `1/resolution`;
     * past the table end, its last node.
     */
    weights: Float32Array;
    resolution: number;
}

export function vignetteShape(settings: CameraRawSettings, document: DocumentSize): VignetteShape {
    const roundness = settings.vignetteRoundness / 100;
    const halfWidth = document.width / 2;
    const halfHeight = document.height / 2;
    const power = roundness < 0 ? 2 - 6 * roundness : 2;
    const circle = Math.hypot(halfWidth, halfHeight) / Math.SQRT2;
    const lean = Math.max(0, roundness);
    const axisX = halfWidth + (circle - halfWidth) * lean;
    const axisY = halfHeight + (circle - halfHeight) * lean;
    const domain = (halfWidth / axisX) ** power + (halfHeight / axisY) ** power;
    const corner = domain ** (1 / power);
    const centre = 0.2 + 0.75 * (settings.vignetteMidpoint / 100);
    const half = 0.02 + 0.5 * (settings.vignetteFeather / 100);
    const resolution = 4096 / domain;
    const weights = tabulate(
        (sum) => smoothstep(centre - half, centre + half, sum ** (1 / power) / corner),
        domain,
        resolution
    );
    return {
        amount: settings.vignetteAmount / 100,
        power,
        halfWidth,
        halfHeight,
        axisX,
        axisY,
        weights,
        resolution
    };
}

function vignette(
    image: PixelImage,
    settings: CameraRawSettings,
    frame: FilterFrame,
    document: DocumentSize
): void {
    const { data, width, height } = image;
    const { amount, power, halfWidth, halfHeight, axisX, axisY, weights, resolution } =
        vignetteShape(settings, document);

    const columns = new Float32Array(width);
    const rows = new Float32Array(height);
    for (let x = 0; x < width; x++) {
        columns[x] = Math.abs((frame.x + (x + 0.5) / frame.scale - halfWidth) / axisX) ** power;
    }
    for (let y = 0; y < height; y++) {
        rows[y] = Math.abs((frame.y + (y + 0.5) / frame.scale - halfHeight) / axisY) ** power;
    }
    const last = weights.length - 1;

    for (let y = 0; y < height; y++) {
        const row = rows[y];
        for (let x = 0; x < width; x++) {
            const index = ((columns[x] + row) * resolution + 0.5) | 0;
            const weight = weights[index < 0 || index > last ? last : index];
            if (weight <= 0) continue;
            const i = (y * width + x) * 4;
            const shift = amount * weight;
            for (let channel = 0; channel < 3; channel++) {
                const value = data[i + channel];
                data[i + channel] =
                    amount < 0 ? value * (1 + shift) : value + (255 - value) * shift;
            }
        }
    }
}

/** Sides of the two coprime grain tiles; the pattern repeats after 251·241 nodes. */
export const GRAIN_TILES = [251, 241] as const;

function grainTile(side: number, seed: number, salt: number): Float32Array {
    const tile = new Float32Array(side * side);
    for (let i = 0; i < tile.length; i++) {
        tile[i] = hash01(i % side, (i / side) | 0, seed, salt) - 0.5;
    }
    return tile;
}

/** Lattice nodes along one axis: their indices in both tiles and the smoothed fraction. */
interface LatticeAxis {
    first: [Int32Array, Int32Array];
    second: [Int32Array, Int32Array];
    fraction: Float32Array;
}

function latticeAxis(count: number, origin: number, scale: number, cell: number): LatticeAxis {
    const axis: LatticeAxis = {
        first: [new Int32Array(count), new Int32Array(count)],
        second: [new Int32Array(count), new Int32Array(count)],
        fraction: new Float32Array(count)
    };
    for (let i = 0; i < count; i++) {
        const position = (origin + (i + 0.5) / scale) / cell;
        const node = Math.floor(position);
        const fraction = position - node;
        axis.fraction[i] = fraction * fraction * (3 - 2 * fraction);
        GRAIN_TILES.forEach((side, tile) => {
            axis.first[tile][i] = ((node % side) + side) % side;
            axis.second[tile][i] = (((node + 1) % side) + side) % side;
        });
    }
    return axis;
}

/**
 * Value-noise octave in -1..1 with a lattice step of `cell` document pixels and smooth
 * interpolation between nodes; `tiles` have the sides `GRAIN_TILES`.
 */
export interface GrainOctave {
    cell: number;
    weight: number;
    tiles: Float32Array[];
}

/** Monochrome value noise keyed by document coordinates; roughness adds an octave twice as fine. */
export function grainPlan(settings: CameraRawSettings): {
    strength: number;
    octaves: GrainOctave[];
} {
    const cell = 1 + 3 * (settings.grainSize / 100);
    const roughness = settings.grainRoughness / 100;
    const octave = (step: number, weight: number, salt: number): GrainOctave => ({
        cell: step,
        weight,
        tiles: GRAIN_TILES.map((side, tile) => grainTile(side, settings.seed, salt + tile))
    });
    const octaves = [octave(cell, 1 / (1 + roughness), 16)];
    if (roughness > 0) octaves.push(octave(cell / 2, roughness / (1 + roughness), 18));
    return { strength: (settings.grainAmount / 100) * 48, octaves };
}

function addOctave(
    plane: Float32Array,
    width: number,
    height: number,
    frame: FilterFrame,
    { cell, weight, tiles }: GrainOctave
): void {
    const [first, second] = tiles;
    const [firstSide, secondSide] = GRAIN_TILES;
    const columns = latticeAxis(width, frame.x, frame.scale, cell);
    const rows = latticeAxis(height, frame.y, frame.scale, cell);
    const [columnsA0, columnsB0] = columns.first;
    const [columnsA1, columnsB1] = columns.second;
    for (let y = 0; y < height; y++) {
        const topA = rows.first[0][y] * firstSide;
        const topB = rows.first[1][y] * secondSide;
        const bottomA = rows.second[0][y] * firstSide;
        const bottomB = rows.second[1][y] * secondSide;
        const down = rows.fraction[y];
        const start = y * width;
        for (let x = 0; x < width; x++) {
            const a0 = columnsA0[x];
            const a1 = columnsA1[x];
            const b0 = columnsB0[x];
            const b1 = columnsB1[x];
            const topLeft = first[topA + a0] + second[topB + b0];
            const topRight = first[topA + a1] + second[topB + b1];
            const bottomLeft = first[bottomA + a0] + second[bottomB + b0];
            const bottomRight = first[bottomA + a1] + second[bottomB + b1];
            const right = columns.fraction[x];
            const upper = topLeft + (topRight - topLeft) * right;
            const lower = bottomLeft + (bottomRight - bottomLeft) * right;
            plane[start + x] += weight * (upper + (lower - upper) * down);
        }
    }
}

/** Grain is strongest in midtones, as on film, and nearly vanishes in deep shadows and lights. */
function grain(image: PixelImage, settings: CameraRawSettings, frame: FilterFrame): void {
    const { data, width, height } = image;
    const { strength, octaves } = grainPlan(settings);
    const noise = new Float32Array(width * height);
    for (const octave of octaves) addOctave(noise, width, height, frame, octave);
    for (let p = 0, i = 0; p < noise.length; p++, i += 4) {
        const level = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
        const shift = noise[p] * strength * (0.25 + 3 * level * (1 - level));
        data[i] += shift;
        data[i + 1] += shift;
        data[i + 2] += shift;
    }
}

/** Modifies colour in place; alpha is untouched. */
export function applyCameraRaw(
    image: PixelImage,
    settings: CameraRawSettings,
    frame: FilterFrame,
    document: DocumentSize
): void {
    if (!isBasicNeutral(settings)) develop(image, settings, frame);
    if (settings.vibrance !== 0 || settings.saturation !== 0) {
        applyVibrance(image.data, settings.vibrance, settings.saturation);
    }
    if (settings.vignetteAmount !== 0) vignette(image, settings, frame, document);
    if (settings.grainAmount > 0) grain(image, settings, frame);
}

/** Buffer pixels Camera Raw reads past a pixel; dehaze adds to tone and texture. */
export function cameraRawReach(settings: CameraRawSettings, scale: number): number {
    const tone = needsTone(settings) ? guidedReach(scaledRadius(TONE_RADIUS, scale)) : 0;
    const texture = settings.texture !== 0 ? scaledRadius(TEXTURE_RADIUS, scale) : 0;
    return (settings.dehaze > 0 ? dehazeReach(scale) : 0) + Math.max(tone, texture);
}

/**
 * Dehaze window: erosion and guided filter on one grid, plus the partial edge cell and the
 * adjacent interpolation cell.
 */
function dehazeReach(scale: number): number {
    const darkRadius = scaledRadius(DARK_RADIUS, scale);
    const radius = scaledRadius(DEHAZE_RADIUS, scale);
    if (radius < 1) return darkRadius;
    const factor = gridFactor(radius);
    if (factor === 1) return darkRadius + 2 * radius;
    return (gridRadius(darkRadius, factor) + 2 * gridRadius(radius, factor) + 2) * factor;
}
