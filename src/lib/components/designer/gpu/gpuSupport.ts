import type { GroupBlendMode, Layer, LayerGroup } from '#lib/types/designer.js';
import { channelLuts, isNeutral } from '../adjustments';
import { HUE_RANGES, hueShiftIsNeutral, type Adjustment } from '../adjustments/types';
import { isFill, isFilter, type Correction } from '../corrections';
import { gaussianPasses, isNeutralFilter, type GaussianPasses } from '../filters';
import { surfaceWeights } from '../filters/apply';
import type { CameraRawSettings } from '../filters/types';
import { gradientTable } from '../gradientGeometry';
import { hasStyle, styleNeedsPass } from '../layerStyles';
import type { UnitRun } from '../compositePlan';
import { ADJUST_KIND, GPU_BLEND_MODES } from './shaders';

/** Why a plan unit goes to the canvas. One unsupported layer sends its whole series there. */
export type CpuReason =
    'style' | 'correction' | 'blendMode' | 'blurRadius' | 'colorize' | 'unknownProperty';

/** Largest box pass radius that the GPU computes directly over the window. */
export const MAX_GPU_BOX_RADIUS = 64;

/**
 * Layer fields that GPU compositing knows. A new field may change compositing; until it is
 * added here the layer goes to the canvas and the screen stays correct.
 */
const KNOWN_LAYER_FIELDS: ReadonlySet<string> = new Set([
    'id',
    'name',
    'kind',
    'visible',
    'opacity',
    'blendMode',
    'locked',
    'lockTransparency',
    'lockPosition',
    'linkId',
    'canvas',
    'mask',
    'maskEnabled',
    'maskVisible',
    'maskDensity',
    'maskFeather',
    'groupId',
    'adjustment',
    'text',
    'shape',
    'smart',
    'clone',
    'colorize',
    'clipped',
    'style'
]);

const KNOWN_GROUP_FIELDS: ReadonlySet<string> = new Set([
    'id',
    'name',
    'visible',
    'collapsed',
    'opacity',
    'blendMode',
    'parentId'
]);

const KNOWN_MODES: ReadonlySet<string> = new Set(GPU_BLEND_MODES);

/** A correction in the form the shader executes. */
export type GpuCorrection =
    | { kind: 'adjust'; adjust: number; table: Uint8Array | null; params: number[] }
    | { kind: 'blur'; passes: GaussianPasses }
    | { kind: 'cameraRaw'; settings: CameraRawSettings }
    | { kind: 'surfaceBlur'; radius: number; weights: Int32Array };

const NO_PARAMS = new Array<number>(16).fill(0);

function tableOf(channels: Uint8ClampedArray[]): Uint8Array {
    const table = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
        table[i * 4] = channels[0][i];
        table[i * 4 + 1] = channels[1][i];
        table[i * 4 + 2] = channels[2][i];
        table[i * 4 + 3] = 255;
    }
    return table;
}

const IDENTITY = (() => {
    const identity = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) identity[i] = i;
    return tableOf([identity, identity, identity]);
})();

const IDENTITY_CORRECTION: GpuCorrection = {
    kind: 'adjust',
    adjust: ADJUST_KIND.lut,
    table: IDENTITY,
    params: NO_PARAMS
};

/**
 * The shader does not execute hue/saturation colour ranges: their eighteen values do not fit in
 * the sixteen parameters alongside the global ones, so such a layer is composited by the canvas.
 */
function adjustmentOnGpu(adjustment: Adjustment): GpuCorrection | null {
    if (isNeutral(adjustment)) {
        return { kind: 'adjust', adjust: ADJUST_KIND.lut, table: IDENTITY, params: NO_PARAMS };
    }
    const luts = channelLuts(adjustment);
    if (luts) {
        return { kind: 'adjust', adjust: ADJUST_KIND.lut, table: tableOf(luts), params: NO_PARAMS };
    }
    const params = [...NO_PARAMS];
    switch (adjustment.kind) {
        case 'hueSaturation':
            if (
                !adjustment.colorize &&
                HUE_RANGES.some((range) => !hueShiftIsNeutral(adjustment.ranges[range]))
            ) {
                return null;
            }
            params.splice(
                0,
                4,
                adjustment.hue,
                adjustment.saturation,
                adjustment.lightness,
                adjustment.colorize ? 1 : 0
            );
            return { kind: 'adjust', adjust: ADJUST_KIND.hueSaturation, table: null, params };
        case 'channelMixer': {
            const mixes = [adjustment.red, adjustment.green, adjustment.blue];
            mixes.forEach((mix, index) =>
                params.splice(index * 4, 4, mix.red, mix.green, mix.blue, mix.constant)
            );
            params[12] = adjustment.monochrome ? 1 : 0;
            return { kind: 'adjust', adjust: ADJUST_KIND.channelMixer, table: null, params };
        }
        case 'threshold':
            params[0] = adjustment.level;
            return { kind: 'adjust', adjust: ADJUST_KIND.threshold, table: null, params };
        case 'desaturate':
            return { kind: 'adjust', adjust: ADJUST_KIND.desaturate, table: null, params };
        case 'gradientMap': {
            const table = new Uint8Array(gradientTable(adjustment.stops));
            for (let i = 3; i < table.length; i += 4) table[i] = 255;
            return { kind: 'adjust', adjust: ADJUST_KIND.gradientMap, table, params };
        }
        case 'colorBalance': {
            const bands = [adjustment.shadows, adjustment.midtones, adjustment.highlights];
            bands.forEach((band, index) =>
                params.splice(index * 4, 3, band.redCyan, band.greenMagenta, band.blueYellow)
            );
            params[12] = adjustment.preserveLuminosity ? 1 : 0;
            return { kind: 'adjust', adjust: ADJUST_KIND.colorBalance, table: null, params };
        }
        default:
            return null;
    }
}

/** How the GPU executes a correction; `null` means it cannot and the canvas computes it. */
export function correctionOnGpu(correction: Correction): GpuCorrection | null {
    if (isFill(correction)) return null;
    if (isFilter(correction)) {
        if (correction.kind === 'cameraRaw' || correction.kind === 'surfaceBlur') {
            if (isNeutralFilter(correction)) return IDENTITY_CORRECTION;
            return correction.kind === 'cameraRaw'
                ? { kind: 'cameraRaw', settings: correction }
                : {
                      kind: 'surfaceBlur',
                      radius: correction.radius,
                      weights: surfaceWeights(correction.threshold)
                  };
        }
        if (correction.kind !== 'gaussianBlur') return null;
        if (isNeutralFilter(correction))
            return { kind: 'blur', passes: { kind: 'boxes', radii: [] } };
        const passes = gaussianPasses(correction.radius);
        if (passes.kind === 'boxes' && passes.radii.some((radius) => radius > MAX_GPU_BOX_RADIUS)) {
            return null;
        }
        return { kind: 'blur', passes };
    }
    return adjustmentOnGpu(correction);
}

function knownFields(value: object, known: ReadonlySet<string>): boolean {
    return Object.keys(value).every((key) => known.has(key));
}

/** Why a layer goes to the canvas; `null` means the GPU composites it itself. */
export function layerCpuReason(layer: Layer): CpuReason | null {
    if (!knownFields(layer, KNOWN_LAYER_FIELDS)) return 'unknownProperty';
    if (layer.colorize) return 'colorize';
    if (!KNOWN_MODES.has(layer.blendMode)) return 'blendMode';
    if (layer.kind === 'adjustment') {
        if (!layer.adjustment) return null;
        if (correctionOnGpu(layer.adjustment)) return null;
        return isFilter(layer.adjustment) && layer.adjustment.kind === 'gaussianBlur'
            ? 'blurRadius'
            : 'correction';
    }
    if (hasStyle(layer) && !styleOnGpu(layer)) return 'style';
    return null;
}

/**
 * Whether the GPU composites a layer's style itself. It runs the per-pixel style pass with its own
 * shader and builds effect planes from the canvas recipes. A layer that the canvas alone can
 * handle (exterior effects in normal mode) goes to the canvas, since it uses a different formula.
 */
function styleOnGpu(layer: Layer): boolean {
    return layer.style !== null && styleNeedsPass(layer.style, layer.blendMode);
}

function groupModeKnown(mode: GroupBlendMode): boolean {
    return mode === 'pass-through' || KNOWN_MODES.has(mode);
}

/** Why the group itself goes to the canvas; its contents are decided by their own units. */
export function groupCpuReason(group: LayerGroup): CpuReason | null {
    if (!knownFields(group, KNOWN_GROUP_FIELDS)) return 'unknownProperty';
    return groupModeKnown(group.blendMode) ? null : 'blendMode';
}

/** Why a plan unit goes to the canvas; `null` means the GPU executes it. */
export function unitCpuReason(run: UnitRun): CpuReason | null {
    if (run.kind === 'group') return groupCpuReason(run.group);
    for (const layer of [run.base, ...run.clipped]) {
        const reason = layerCpuReason(layer);
        if (reason) return reason;
    }
    return null;
}
