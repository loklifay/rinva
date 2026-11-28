import type { IconName } from '#lib/icons.js';
import type { BlendMode } from '#lib/types/designer.js';

/** Blend mode list section, matching the separators in the Photoshop menu. */
export type BlendGroup = 'normal' | 'darken' | 'lighten' | 'contrast' | 'comparative' | 'component';

interface BlendInfo {
    key: string;
    icon: IconName;
    group: BlendGroup;
    /**
     * Canvas 2D mode. Per-pixel modes (`customBlend.ts`) have none and act as normal where no
     * per-pixel path exists (adjustments, fills).
     */
    canvas: GlobalCompositeOperation;
}

/**
 * Blend modes in Photoshop order; key order is list order. Keys are identifiers in the
 * project file and must not change.
 */
const BLEND_CATALOG: Record<BlendMode, BlendInfo> = {
    normal: {
        key: 'layers.blendNormal',
        icon: 'blendNormal',
        group: 'normal',
        canvas: 'source-over'
    },
    dissolve: {
        key: 'layers.blendDissolve',
        icon: 'blendDissolve',
        group: 'normal',
        canvas: 'source-over'
    },
    darken: { key: 'layers.blendDarken', icon: 'blendDarken', group: 'darken', canvas: 'darken' },
    multiply: {
        key: 'layers.blendMultiply',
        icon: 'blendMultiply',
        group: 'darken',
        canvas: 'multiply'
    },
    'color-burn': {
        key: 'layers.blendColorBurn',
        icon: 'blendColorBurn',
        group: 'darken',
        canvas: 'color-burn'
    },
    'linear-burn': {
        key: 'layers.blendLinearBurn',
        icon: 'blendLinearBurn',
        group: 'darken',
        canvas: 'source-over'
    },
    'darker-color': {
        key: 'layers.blendDarkerColor',
        icon: 'blendDarkerColor',
        group: 'darken',
        canvas: 'source-over'
    },
    lighten: {
        key: 'layers.blendLighten',
        icon: 'blendLighten',
        group: 'lighten',
        canvas: 'lighten'
    },
    screen: { key: 'layers.blendScreen', icon: 'blendScreen', group: 'lighten', canvas: 'screen' },
    'color-dodge': {
        key: 'layers.blendColorDodge',
        icon: 'blendColorDodge',
        group: 'lighten',
        canvas: 'color-dodge'
    },
    'linear-dodge': {
        key: 'layers.blendLinearDodge',
        icon: 'blendLinearDodge',
        group: 'lighten',
        canvas: 'source-over'
    },
    'lighter-color': {
        key: 'layers.blendLighterColor',
        icon: 'blendLighterColor',
        group: 'lighten',
        canvas: 'source-over'
    },
    overlay: {
        key: 'layers.blendOverlay',
        icon: 'blendOverlay',
        group: 'contrast',
        canvas: 'overlay'
    },
    'soft-light': {
        key: 'layers.blendSoftLight',
        icon: 'blendSoftLight',
        group: 'contrast',
        canvas: 'soft-light'
    },
    'hard-light': {
        key: 'layers.blendHardLight',
        icon: 'blendHardLight',
        group: 'contrast',
        canvas: 'hard-light'
    },
    'vivid-light': {
        key: 'layers.blendVividLight',
        icon: 'blendVividLight',
        group: 'contrast',
        canvas: 'source-over'
    },
    'linear-light': {
        key: 'layers.blendLinearLight',
        icon: 'blendLinearLight',
        group: 'contrast',
        canvas: 'source-over'
    },
    'pin-light': {
        key: 'layers.blendPinLight',
        icon: 'blendPinLight',
        group: 'contrast',
        canvas: 'source-over'
    },
    'hard-mix': {
        key: 'layers.blendHardMix',
        icon: 'blendHardMix',
        group: 'contrast',
        canvas: 'source-over'
    },
    difference: {
        key: 'layers.blendDifference',
        icon: 'blendDifference',
        group: 'comparative',
        canvas: 'difference'
    },
    exclusion: {
        key: 'layers.blendExclusion',
        icon: 'blendExclusion',
        group: 'comparative',
        canvas: 'exclusion'
    },
    subtract: {
        key: 'layers.blendSubtract',
        icon: 'blendSubtract',
        group: 'comparative',
        canvas: 'source-over'
    },
    divide: {
        key: 'layers.blendDivide',
        icon: 'blendDivide',
        group: 'comparative',
        canvas: 'source-over'
    },
    hue: { key: 'layers.blendHue', icon: 'blendHue', group: 'component', canvas: 'hue' },
    saturation: {
        key: 'layers.blendSaturation',
        icon: 'blendSaturation',
        group: 'component',
        canvas: 'saturation'
    },
    color: { key: 'layers.blendColor', icon: 'blendColor', group: 'component', canvas: 'color' },
    luminosity: {
        key: 'layers.blendLuminosity',
        icon: 'blendLuminosity',
        group: 'component',
        canvas: 'luminosity'
    }
};

export interface BlendCatalogEntry extends Omit<BlendInfo, 'canvas'> {
    value: BlendMode;
}

/** Modes in list order. */
export const BLEND_CATALOG_ENTRIES: readonly BlendCatalogEntry[] = Object.entries(
    BLEND_CATALOG
).map(([value, { key, icon, group }]) => ({ value: value as BlendMode, key, icon, group }));

/** Whether the mode is known; used when parsing a project file. */
export function isBlendMode(value: unknown): value is BlendMode {
    return typeof value === 'string' && Object.hasOwn(BLEND_CATALOG, value);
}

/**
 * Canvas mode for a layer mode. `source-over` is the fallback for a mode from foreign or
 * corrupt state that is not in the catalog.
 */
export function blendModeToComposite(mode: BlendMode): GlobalCompositeOperation {
    return Object.hasOwn(BLEND_CATALOG, mode) ? BLEND_CATALOG[mode].canvas : 'source-over';
}
