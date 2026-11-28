import type { ToolOptions } from '#lib/types/designer.js';
import type { BrushPreset } from '#lib/types/settings.js';
import { readDynamics, sameDynamics } from './brushDynamics';

/** Brush options from a preset. A preset without dynamics leaves the current dynamics alone. */
export function presetOptions(preset: BrushPreset): Partial<ToolOptions> {
    const dynamics = readDynamics(preset.dynamics);
    return {
        size: preset.size,
        hardness: preset.hardness,
        opacity: preset.opacity,
        flow: preset.flow,
        brushAngle: preset.angle,
        brushRoundness: preset.roundness,
        brushSpacing: preset.spacing,
        brushScatter: preset.scatter,
        brushTip: preset.tip ?? null,
        ...(dynamics ? { brushDynamics: dynamics } : {})
    };
}

/** Whether the current brush matches a preset; this is how the selected preset is found. */
export function presetMatches(preset: BrushPreset, options: ToolOptions): boolean {
    const dynamics = readDynamics(preset.dynamics);
    return (
        preset.size === options.size &&
        preset.hardness === options.hardness &&
        preset.opacity === options.opacity &&
        preset.flow === options.flow &&
        preset.angle === options.brushAngle &&
        preset.roundness === options.brushRoundness &&
        preset.spacing === options.brushSpacing &&
        preset.scatter === options.brushScatter &&
        (preset.tip ?? null) === options.brushTip &&
        (dynamics === null || sameDynamics(dynamics, options.brushDynamics))
    );
}

/**
 * A preset name is its settings key, so built-in presets keep an English name that is
 * translated only for display.
 */
export const BUILTIN_PRESET_KEYS: Record<string, string> = {
    'Soft round': 'designer.options.brushPresets.softRound',
    'Hard round': 'designer.options.brushPresets.hardRound',
    Flat: 'designer.options.brushPresets.flat',
    Spatter: 'designer.options.brushPresets.spatter'
};

/** Tips still in use: referenced by a preset or the current brush. */
export function usedBrushTips(
    presets: readonly BrushPreset[],
    current: string | null
): Set<string> {
    const used = new Set<string>();
    for (const preset of presets) if (preset.tip) used.add(preset.tip);
    if (current) used.add(current);
    return used;
}

export function presetLabel(name: string, translate: (key: string) => string): string {
    const key = BUILTIN_PRESET_KEYS[name];
    return key ? translate(key) : name;
}

/**
 * Name for a new preset: `name`, or `name` with a space-separated number when another
 * preset's key or label already uses it.
 */
export function uniquePresetName(
    presets: readonly BrushPreset[],
    name: string,
    translate: (key: string) => string
): string {
    const taken = new Set(
        presets
            .flatMap((preset) => [preset.name, presetLabel(preset.name, translate)])
            .concat(Object.keys(BUILTIN_PRESET_KEYS))
    );
    let candidate = name;
    for (let n = 2; taken.has(candidate); n++) candidate = `${name} ${n}`;
    return candidate;
}

/**
 * Presets after a rename, or `null` when the name is unusable. A renamed built-in becomes a
 * user preset. The name is checked against both keys and displayed labels.
 */
export function renamePreset(
    presets: BrushPreset[],
    from: string,
    to: string,
    translate: (key: string) => string
): BrushPreset[] | null {
    const name = to.trim();
    if (!name) return null;
    if (!presets.some((preset) => preset.name === from)) return null;
    if (name === from || name === presetLabel(from, translate)) return null;
    const taken = presets
        .filter((preset) => preset.name !== from)
        .flatMap((preset) => [preset.name, presetLabel(preset.name, translate)])
        .concat(Object.keys(BUILTIN_PRESET_KEYS));
    if (taken.includes(name)) return null;
    return presets.map((preset) => (preset.name === from ? { ...preset, name } : preset));
}
