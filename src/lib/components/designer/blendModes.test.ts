import { describe, it, expect } from 'vitest';
import {
    BLEND_MODES,
    GROUP_BLEND_MODES,
    PAINT_MODES,
    modeOptions,
    type ModeEntry
} from './blendModes';
import { blendModeToComposite } from './blendCatalog';
import { isCorrectionBlend, isCustomBlend } from './customBlend';
import type { BlendMode } from '#lib/types/designer.js';

function sectionStarts<T>(modes: readonly ModeEntry<T>[]): T[] {
    return modeOptions(modes, (key) => key)
        .filter((option) => option.sectionStart)
        .map((option) => option.value);
}

describe('blend mode list sections', () => {
    it('separators sit where they do in the Photoshop menu', () => {
        expect(sectionStarts(BLEND_MODES)).toEqual([
            'darken',
            'lighten',
            'overlay',
            'difference',
            'hue'
        ]);
    });

    it('group and brush modes are added to the first section', () => {
        expect(sectionStarts(GROUP_BLEND_MODES)).toEqual(sectionStarts(BLEND_MODES));
        expect(sectionStarts(PAINT_MODES)).toEqual(sectionStarts(BLEND_MODES));
    });

    it('after filtering the separator moves to the first remaining mode of the section', () => {
        const correction = BLEND_MODES.filter((mode) => isCorrectionBlend(mode.value));

        expect(sectionStarts(correction)).toEqual([
            'darken',
            'lighten',
            'overlay',
            'difference',
            'hue'
        ]);
        expect(sectionStarts(BLEND_MODES.filter((mode) => mode.value !== 'difference'))).toContain(
            'exclusion'
        );
    });

    it('every mode has its own icon', () => {
        const icons = [...GROUP_BLEND_MODES, ...PAINT_MODES.slice(2, 4)].map((mode) => mode.icon);

        expect(new Set(icons).size).toBe(icons.length);
    });

    it('modes follow the Photoshop menu order', () => {
        expect(BLEND_MODES.map((mode) => mode.value)).toEqual([
            'normal',
            'dissolve',
            'darken',
            'multiply',
            'color-burn',
            'linear-burn',
            'darker-color',
            'lighten',
            'screen',
            'color-dodge',
            'linear-dodge',
            'lighter-color',
            'overlay',
            'soft-light',
            'hard-light',
            'vivid-light',
            'linear-light',
            'pin-light',
            'hard-mix',
            'difference',
            'exclusion',
            'subtract',
            'divide',
            'hue',
            'saturation',
            'color',
            'luminosity'
        ]);
    });
});

describe('canvas mode for a layer mode', () => {
    it('a per-pixel or unknown mode falls back to normal blending', () => {
        for (const mode of BLEND_MODES) {
            const expected =
                mode.value === 'normal' || isCustomBlend(mode.value) ? 'source-over' : mode.value;
            expect(blendModeToComposite(mode.value), mode.value).toBe(expected);
        }
        expect(blendModeToComposite('pass-through' as BlendMode)).toBe('source-over');
    });
});
