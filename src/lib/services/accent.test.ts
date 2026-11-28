import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    ACCENT_BASE,
    ACCENT_PRESETS,
    THEME_BG,
    accentBase,
    deriveAccent,
    type ResolvedTheme
} from './accent';
import { contrastRatio, hexToHsv, hexToOklch, hsvToHex, oklchToHex } from './color';
import { defaultSettings } from '#lib/types/settings.js';

const THEMES: ResolvedTheme[] = ['light', 'dark'];

/** AA threshold for body text; the same one `deriveAccent` targets. */
const AA = 4.5;

/**
 * Yellow and lime darken the most on white; black, white and gray have no hue to preserve.
 */
const HARD_CASES = ['#ffff00', '#00ff00', '#000000', '#ffffff', '#808080', '#010203'];

describe('accent adjustment', () => {
    it('brings every preset to the AA threshold in both themes', () => {
        for (const [name, base] of Object.entries(ACCENT_BASE)) {
            for (const theme of THEMES) {
                const { accent, contrast } = deriveAccent(base, theme);
                expect(
                    contrastRatio(accent, THEME_BG[theme]),
                    `${name} on theme ${theme}: ${accent}`
                ).toBeGreaterThanOrEqual(AA);
                expect(contrast).toBeCloseTo(contrastRatio(accent, THEME_BG[theme]), 6);
            }
        }
    });

    it('keeps the label readable on both the fill and the hover state', () => {
        for (const [name, base] of Object.entries(ACCENT_BASE)) {
            for (const theme of THEMES) {
                const { accent, accentHover, accentText, hoverTextContrast } = deriveAccent(
                    base,
                    theme
                );
                expect(
                    contrastRatio(accent, accentText),
                    `${name}/${theme}: label on the fill`
                ).toBeGreaterThanOrEqual(AA);
                expect(
                    contrastRatio(accentHover, accentText),
                    `${name}/${theme}: label on hover`
                ).toBeGreaterThanOrEqual(AA);
                expect(hoverTextContrast).toBeCloseTo(contrastRatio(accentHover, accentText), 6);
            }
        }
    });

    it('makes hover stand out from the fill rather than fade', () => {
        for (const base of Object.values(ACCENT_BASE)) {
            for (const theme of THEMES) {
                const { accent, accentHover } = deriveAccent(base, theme);
                expect(contrastRatio(accentHover, THEME_BG[theme])).toBeGreaterThan(
                    contrastRatio(accent, THEME_BG[theme])
                );
            }
        }
    });

    it('keeps the hue: only lightness is adjusted', () => {
        for (const [name, base] of Object.entries(ACCENT_BASE)) {
            for (const theme of THEMES) {
                const before = hexToOklch(base);
                const after = hexToOklch(deriveAccent(base, theme).accent);
                const drift = Math.abs(((after.h - before.h + 540) % 360) - 180);
                expect(drift, `${name}/${theme}`).toBeLessThan(2);
            }
        }
    });

    it('leaves a color that already has enough contrast', () => {
        const dark = '#123a8a';
        expect(contrastRatio(dark, THEME_BG.light)).toBeGreaterThanOrEqual(AA);
        const derived = deriveAccent(dark, 'light');
        expect(derived.accent).toBe(dark);
        expect(derived.adjusted).toBe(false);
    });

    it('handles degenerate colors', () => {
        for (const base of HARD_CASES) {
            for (const theme of THEMES) {
                const { accent, accentText, accentHover } = deriveAccent(base, theme);
                expect(accent, `${base}/${theme}`).toMatch(/^#[0-9a-f]{6}$/);
                expect(
                    contrastRatio(accent, THEME_BG[theme]),
                    `${base}/${theme}`
                ).toBeGreaterThanOrEqual(AA);
                expect(contrastRatio(accentHover, accentText)).toBeGreaterThanOrEqual(AA);
            }
        }
    });

    it('monochrome has no base, so there is nothing to override', () => {
        expect(accentBase({ preset: 'mono', custom: '#3b82f6', exact: false })).toBeNull();
        expect(accentBase({ preset: 'blue', custom: '#3b82f6', exact: false })).toBe(
            ACCENT_BASE.blue
        );
        expect(accentBase({ preset: 'custom', custom: '#abcdef', exact: false })).toBe('#abcdef');
    });

    it('an exact color is applied as is', () => {
        const pale = '#ffe680';
        expect(contrastRatio(pale, THEME_BG.light)).toBeLessThan(AA);

        const exact = deriveAccent(pale, 'light', true);
        expect(exact.accent).toBe(pale);
        expect(exact.adjusted).toBe(false);
        expect(contrastRatio(exact.accent, exact.accentText)).toBeGreaterThanOrEqual(AA);

        expect(deriveAccent(pale, 'light').accent).not.toBe(pale);
    });

    it('the default is monochrome: nothing changes for users who never touched the setting', () => {
        expect(defaultSettings.appearance.accent.preset).toBe('mono');
    });

    it('the preset list and the shade table describe the same set', () => {
        expect([...ACCENT_PRESETS].sort()).toEqual(['mono', ...Object.keys(ACCENT_BASE)].sort());
    });
});

describe('the background that contrast is measured against', () => {
    it('matches --bg-primary in app.css', () => {
        const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf-8');
        const declared = [...css.matchAll(/--bg-primary:\s*(#[0-9a-f]{6});/gi)].map((m) =>
            m[1].toLowerCase()
        );
        expect(declared).toEqual([THEME_BG.light, THEME_BG.dark]);
    });
});

describe('color conversions', () => {
    it('HSV round-trips to the same color', () => {
        for (const hex of ['#3b82f6', '#ffff00', '#123456', '#ffffff', '#000000']) {
            expect(hsvToHex(hexToHsv(hex))).toBe(hex);
        }
    });

    it('OKLCH round-trips to the same color', () => {
        for (const hex of ['#3b82f6', '#ffff00', '#123456', '#808080']) {
            expect(oklchToHex(hexToOklch(hex))).toBe(hex);
        }
    });

    it('an out-of-gamut color loses saturation, not hue', () => {
        const blue = hexToOklch('#3b82f6');
        const forced = oklchToHex({ ...blue, l: 0.9 });
        const drift = Math.abs(((hexToOklch(forced).h - blue.h + 540) % 360) - 180);
        expect(drift).toBeLessThan(2);
        expect(hexToOklch(forced).c).toBeLessThan(blue.c);
    });

    it('computes contrast per WCAG', () => {
        expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
        expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
        // #767676 is the known AA boundary on white.
        expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(AA);
        expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(AA);
    });
});
