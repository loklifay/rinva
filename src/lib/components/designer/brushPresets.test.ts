import { describe, it, expect } from 'vitest';
import { getDefaultToolOptions, type ToolOptions } from '#lib/types/designer.js';
import type { BrushPreset } from '#lib/types/settings.js';
import { identityCurve } from './adjustments/types';
import type { DynamicsLink } from './brushDynamics';
import {
    presetLabel,
    presetMatches,
    presetOptions,
    renamePreset,
    uniquePresetName,
    usedBrushTips
} from './brushPresets';

const LABELS: Record<string, string> = {
    'designer.options.brushPresets.softRound': 'Round soft',
    'designer.options.brushPresets.flat': 'Plain'
};

function translate(key: string): string {
    return LABELS[key] ?? key;
}

function preset(name: string): BrushPreset {
    return {
        name,
        size: 20,
        hardness: 0,
        opacity: 100,
        flow: 100,
        angle: 0,
        roundness: 100,
        spacing: 25,
        scatter: 0
    };
}

function names(presets: BrushPreset[] | null): string[] | null {
    return presets?.map((item) => item.name) ?? null;
}

describe('renaming a brush preset', () => {
    it('a built-in preset with a new name becomes a user preset', () => {
        const renamed = renamePreset(
            [preset('Soft round'), preset('Brush 1')],
            'Soft round',
            '  Ink ',
            translate
        );

        expect(names(renamed)).toEqual(['Ink', 'Brush 1']);
        expect(presetLabel('Ink', translate)).toBe('Ink');
    });

    it('the name of another preset, its label and the key of a built-in preset are taken', () => {
        const presets = [preset('Flat'), preset('Brush 1')];

        expect(renamePreset(presets, 'Brush 1', 'Plain', translate)).toBeNull();
        expect(renamePreset(presets, 'Brush 1', 'Flat', translate)).toBeNull();
        expect(renamePreset(presets, 'Brush 1', 'Spatter', translate)).toBeNull();
    });

    it('an empty or unchanged name changes nothing', () => {
        const presets = [preset('Soft round')];

        expect(renamePreset(presets, 'Soft round', '   ', translate)).toBeNull();
        expect(renamePreset(presets, 'Soft round', 'Round soft', translate)).toBeNull();
    });
});

describe('preset from a specific brush', () => {
    it('a taken name or built-in preset label gets a number', () => {
        const presets = [preset('Soft round'), preset('Leaf'), preset('Leaf 2')];

        expect(uniquePresetName(presets, 'Round soft', translate)).toBe('Round soft 2');
        expect(uniquePresetName(presets, 'Leaf', translate)).toBe('Leaf 3');
        expect(uniquePresetName(presets, 'Quill', translate)).toBe('Quill');
    });

    it('the tips of the presets and of the current brush are kept', () => {
        const presets = [{ ...preset('Leaf'), tip: 'tip:a' }, preset('Circle')];

        expect([...usedBrushTips(presets, 'tip:b')].sort()).toEqual(['tip:a', 'tip:b']);
        expect([...usedBrushTips(presets, null)]).toEqual(['tip:a']);
    });
});

describe('dynamics in a brush preset', () => {
    const tilted: DynamicsLink = {
        sensor: 'tilt',
        target: 'angle',
        enabled: true,
        curve: [
            { input: 0, output: 0 },
            { input: 128, output: 30 },
            { input: 255, output: 255 }
        ]
    };

    function brush(overrides: Partial<ToolOptions> = {}): ToolOptions {
        return { ...getDefaultToolOptions(), ...presetOptions(preset('Ink')), ...overrides };
    }

    it('a preset without dynamics leaves them alone', () => {
        expect(presetOptions(preset('Ink'))).not.toHaveProperty('brushDynamics');
        expect(presetMatches(preset('Ink'), brush({ brushDynamics: [] }))).toBe(true);
    });

    it('a preset with dynamics applies them and is recognized only with them', () => {
        const stored = { ...preset('Ink'), dynamics: [tilted] };
        const applied = brush(presetOptions(stored));

        expect(applied.brushDynamics).toEqual([tilted]);
        expect(presetMatches(stored, applied)).toBe(true);
        expect(presetMatches(stored, brush())).toBe(false);
    });

    it('matching ignores link order and empty links', () => {
        const pressure = getDefaultToolOptions().brushDynamics[0];
        const stored = {
            ...preset('Ink'),
            dynamics: [
                tilted,
                pressure,
                { sensor: 'speed', target: 'flow', enabled: false, curve: identityCurve() }
            ]
        };

        expect(presetMatches(stored, brush({ brushDynamics: [pressure, tilted] }))).toBe(true);
    });

    it('unknown and corrupted links are skipped', () => {
        const stored = {
            ...preset('Ink'),
            dynamics: [
                tilted,
                { sensor: 'rotation', target: 'angle', enabled: true, curve: identityCurve() },
                { sensor: 'speed', target: 'size', enabled: true, curve: [{ input: 0 }] },
                { sensor: 'pressure', target: 'size', enabled: 'yes', curve: identityCurve() }
            ]
        };

        expect(presetOptions(stored).brushDynamics).toEqual([tilted]);
    });
});
