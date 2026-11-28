import type { IconName } from '#lib/icons.js';
import type { BlendMode, GroupBlendMode, PaintMode } from '#lib/types/designer.js';
import { BLEND_CATALOG_ENTRIES, blendModeToComposite, type BlendGroup } from './blendCatalog';
import { isCustomBlend } from './customBlend';
import type { StrokeComposite } from './strokeComposite';

export type { BlendGroup };

export interface ModeEntry<T> {
    value: T;
    key: string;
    icon: IconName;
    group: BlendGroup;
}

/** Blend modes in Photoshop order, with label keys. */
export const BLEND_MODES: readonly ModeEntry<BlendMode>[] = BLEND_CATALOG_ENTRIES;

/** Layer group modes; Pass Through opens the first section, as in Photoshop. */
export const GROUP_BLEND_MODES: ModeEntry<GroupBlendMode>[] = [
    {
        value: 'pass-through',
        key: 'layers.blendPassThrough',
        icon: 'blendPassThrough',
        group: 'normal'
    },
    ...BLEND_MODES
];

/**
 * Brush modes in Photoshop order: canvas modes, Dissolve, Behind (paints only into
 * transparent areas) and Clear (erases with the brush shape).
 */
export const PAINT_MODES: ModeEntry<PaintMode>[] = [
    BLEND_MODES[0],
    BLEND_MODES[1],
    { value: 'behind', key: 'designer.options.paintBehind', icon: 'blendBehind', group: 'normal' },
    { value: 'clear', key: 'designer.options.paintClear', icon: 'blendClear', group: 'normal' },
    ...BLEND_MODES.slice(2).filter((mode) => !isCustomBlend(mode.value))
];

export interface ModeOption<T> {
    value: T;
    label: string;
    icon: IconName;
    /** First mode of its section; a separator is drawn above it. */
    sectionStart: boolean;
}

/**
 * Options for the select list. Section starts are derived from the neighbour because lists
 * filter modes.
 */
export function modeOptions<T>(
    modes: readonly ModeEntry<T>[],
    translate: (key: string) => string
): ModeOption<T>[] {
    return modes.map((mode, index) => ({
        value: mode.value,
        label: translate(mode.key),
        icon: mode.icon,
        sectionStart: index > 0 && modes[index - 1].group !== mode.group
    }));
}

export function paintModeToComposite(mode: PaintMode): StrokeComposite {
    if (mode === 'behind') return 'destination-over';
    if (mode === 'clear') return 'destination-out';
    if (mode === 'dissolve') return 'dissolve';
    return blendModeToComposite(mode);
}
