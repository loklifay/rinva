import { applyAdjustment } from '../adjustments/apply';
import {
    identityCurve,
    neutralHueRanges,
    perChannel,
    type Adjustment,
    type ChannelKey,
    type CurvePoint
} from '../adjustments/types';

/**
 * One-click effects: sets of ordinary adjustment layers. Thumbnails are rendered with the
 * same [`applyAdjustment`] as flattening.
 */

/** Layer mask clear in the middle, dense at the edges; radii are fractions of half the side. */
export interface Vignette {
    /** Where darkening starts: 0 is the centre, 1 the middle of a frame side. */
    inner: number;
    /** Where it reaches full strength. */
    outer: number;
}

export interface EffectStep {
    adjustment: Adjustment;
    vignette?: Vignette;
}

export type EffectId =
    | 'warm'
    | 'cool'
    | 'vivid'
    | 'vintage'
    | 'faded'
    | 'sepia'
    | 'blackWhite'
    | 'crossProcess'
    | 'lomo'
    | 'vignette';

export interface EffectPreset {
    id: EffectId;
    steps: EffectStep[];
}

function curves(channels: Partial<Record<ChannelKey, CurvePoint[]>>): Adjustment {
    return { kind: 'curves', channels: { ...perChannel(identityCurve), ...channels } };
}

function curve(...points: [number, number][]): CurvePoint[] {
    return points.map(([input, output]) => ({ input, output }));
}

function saturation(amount: number): Adjustment {
    return {
        kind: 'hueSaturation',
        hue: 0,
        saturation: amount,
        lightness: 0,
        colorize: false,
        ranges: neutralHueRanges()
    };
}

function balance(redCyan: number, blueYellow: number): Adjustment {
    const shift = (scale: number) => ({
        redCyan: Math.round(redCyan * scale),
        greenMagenta: 0,
        blueYellow: Math.round(blueYellow * scale)
    });
    return {
        kind: 'colorBalance',
        shadows: shift(0.4),
        midtones: shift(1),
        highlights: shift(0.5),
        preserveLuminosity: true
    };
}

const DARKEN_EDGES: Adjustment = curves({ rgb: curve([0, 0], [128, 70], [255, 150]) });

/** Tile order in the dialog. */
export const EFFECT_PRESETS: readonly EffectPreset[] = [
    { id: 'warm', steps: [{ adjustment: balance(12, -16) }] },
    { id: 'cool', steps: [{ adjustment: balance(-10, 16) }] },
    {
        id: 'vivid',
        steps: [
            { adjustment: curves({ rgb: curve([0, 0], [64, 56], [192, 204], [255, 255]) }) },
            { adjustment: saturation(35) }
        ]
    },
    {
        id: 'vintage',
        steps: [
            {
                adjustment: curves({
                    rgb: curve([0, 26], [128, 126], [255, 234]),
                    blue: curve([0, 36], [255, 206])
                })
            },
            { adjustment: saturation(-30) }
        ]
    },
    {
        id: 'faded',
        steps: [
            { adjustment: curves({ rgb: curve([0, 50], [100, 108], [255, 228]) }) },
            { adjustment: saturation(-40) }
        ]
    },
    {
        id: 'sepia',
        steps: [
            {
                adjustment: {
                    kind: 'gradientMap',
                    stops: [
                        { offset: 0, color: '#1e140b' },
                        { offset: 0.55, color: '#9a7452' },
                        { offset: 1, color: '#f7ecd6' }
                    ]
                }
            }
        ]
    },
    {
        id: 'blackWhite',
        steps: [
            {
                adjustment: {
                    kind: 'channelMixer',
                    red: { red: 40, green: 45, blue: 15, constant: 0 },
                    green: { red: 0, green: 100, blue: 0, constant: 0 },
                    blue: { red: 0, green: 0, blue: 100, constant: 0 },
                    monochrome: true
                }
            },
            { adjustment: curves({ rgb: curve([0, 0], [64, 40], [192, 218], [255, 255]) }) }
        ]
    },
    {
        id: 'crossProcess',
        steps: [
            {
                adjustment: curves({
                    red: curve([0, 0], [64, 46], [192, 222], [255, 255]),
                    green: curve([0, 0], [64, 54], [192, 210], [255, 255]),
                    blue: curve([0, 40], [128, 128], [255, 212])
                })
            },
            { adjustment: saturation(12) }
        ]
    },
    {
        id: 'lomo',
        steps: [
            { adjustment: curves({ rgb: curve([0, 0], [64, 38], [192, 222], [255, 255]) }) },
            { adjustment: saturation(30) },
            { adjustment: DARKEN_EDGES, vignette: { inner: 0.45, outer: 1.25 } }
        ]
    },
    {
        id: 'vignette',
        steps: [{ adjustment: DARKEN_EDGES, vignette: { inner: 0.6, outer: 1.4 } }]
    }
];

/** Vignette density at a frame point: 0 leaves the correction off, 1 applies it fully. */
export function vignetteCoverage(
    x: number,
    y: number,
    width: number,
    height: number,
    vignette: Vignette
): number {
    const u = (x - width / 2) / (width / 2);
    const v = (y - height / 2) / (height / 2);
    const distance = Math.hypot(u, v);
    const span = Math.max(1e-6, vignette.outer - vignette.inner);
    const t = Math.min(1, Math.max(0, (distance - vignette.inner) / span));
    return t * t * (3 - 2 * t);
}

/** Vignette coverage of a `width × height` frame, one byte per pixel, sampled at pixel centres. */
export function vignetteMask(width: number, height: number, vignette: Vignette): Uint8Array {
    const mask = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            mask[y * width + x] = Math.round(
                255 * vignetteCoverage(x + 0.5, y + 0.5, width, height, vignette)
            );
        }
    }
    return mask;
}

/** Intersects a layer mask with the vignette, computed at up to 512 px and stretched. */
export function paintVignette(mask: OffscreenCanvas, vignette: Vignette): void {
    const scale = Math.min(1, 512 / Math.max(mask.width, mask.height));
    const width = Math.max(1, Math.round(mask.width * scale));
    const height = Math.max(1, Math.round(mask.height * scale));
    const small = new OffscreenCanvas(width, height);
    const smallCtx = small.getContext('2d');
    const ctx = mask.getContext('2d');
    if (!smallCtx || !ctx) return;

    const coverage = vignetteMask(width, height, vignette);
    const image = smallCtx.createImageData(width, height);
    for (let p = 0; p < coverage.length; p++) {
        image.data[p * 4] = 255;
        image.data[p * 4 + 1] = 255;
        image.data[p * 4 + 2] = 255;
        image.data[p * 4 + 3] = coverage[p];
    }
    smallCtx.putImageData(image, 0, 0);

    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, 0, 0, mask.width, mask.height);
    ctx.restore();
}

/** Effect on thumbnail pixels, layer by layer as flattening does; a mask blends by its coverage. */
export function renderEffect(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    preset: EffectPreset
): Uint8ClampedArray {
    let current = new Uint8ClampedArray(pixels);
    for (const step of preset.steps) {
        const next = new Uint8ClampedArray(current);
        applyAdjustment(next, step.adjustment);
        if (step.vignette) {
            const mask = vignetteMask(width, height, step.vignette);
            for (let i = 0, p = 0; i < next.length; i += 4, p++) {
                const weight = mask[p] / 255;
                next[i] = current[i] + (next[i] - current[i]) * weight;
                next[i + 1] = current[i + 1] + (next[i + 1] - current[i + 1]) * weight;
                next[i + 2] = current[i + 2] + (next[i + 2] - current[i + 2]) * weight;
            }
        }
        current = next;
    }
    return current;
}
