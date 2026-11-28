/**
 * Accent presets and colors derived from a base color. Hue and chroma (OKLCH) are kept;
 * lightness moves until the contrast with the theme background reaches the threshold.
 */
import { contrastRatio, hexToOklch, oklchToHex, clamp01 } from './color';
import { hexToRgb } from '#lib/utils.js';
import type { AccentPreset, AccentSettings } from '#lib/types/index.js';

/** Preset order in settings; the custom color is shown separately, last. */
export const ACCENT_PRESETS: readonly AccentPreset[] = [
    'mono',
    'blue',
    'indigo',
    'sky',
    'teal',
    'green',
    'lime',
    'amber',
    'orange',
    'red',
    'pink',
    'purple'
];

/** Base hue of a preset; goes through the same adjustment as a custom color. */
export const ACCENT_BASE: Record<Exclude<AccentPreset, 'mono' | 'custom'>, string> = {
    blue: '#3b82f6',
    indigo: '#6366f1',
    sky: '#06b6d4',
    teal: '#14b8a6',
    green: '#22c55e',
    lime: '#84cc16',
    amber: '#f59e0b',
    orange: '#f97316',
    red: '#ef4444',
    pink: '#ec4899',
    purple: '#8b5cf6'
};

/** Backgrounds the accent contrast is measured against; mirrors `app.css`. */
export const THEME_BG = { light: '#ffffff', dark: '#1a1a1a' } as const;

export type ResolvedTheme = keyof typeof THEME_BG;

/** 4.5:1 (WCAG 1.4.3); the accent is also used as a text color. */
export const CONTRAST_TARGET = 4.5;

/**
 * Hover lightness shift in OKLCH `L`, away from the background. Base lightness sits at the
 * threshold, so a step toward the background would drop below AA.
 */
const HOVER_STEP = 0.08;

export interface AccentVariants {
    accent: string;
    accentHover: string;
    accentText: string;
    /** `--accent` components as a string, for `rgba(var(--accent-rgb), a)`. */
    accentRgb: string;
    /** Contrast of the applied accent against the theme background. */
    contrast: number;
    /** Contrast of the label on the hover fill, the weaker of the two fills. */
    hoverTextContrast: number;
    /** Whether lightness had to move to reach the threshold. */
    adjusted: boolean;
}

/**
 * Base color of a selection; `null` for mono, whose colors are declared in `app.css`
 * and cannot be derived by adjustment.
 */
export function accentBase(settings: AccentSettings): string | null {
    if (settings.preset === 'mono') return null;
    if (settings.preset === 'custom') return settings.custom;
    return ACCENT_BASE[settings.preset] ?? null;
}

/** Lightness at which the contrast with the theme background first reaches the threshold. */
function lightnessForContrast(
    base: { c: number; h: number },
    from: number,
    theme: ResolvedTheme
): number {
    const bg = THEME_BG[theme];
    let lo = theme === 'light' ? 0 : from;
    let hi = theme === 'light' ? from : 1;

    const ok = (l: number) => contrastRatio(oklchToHex({ ...base, l }), bg) >= CONTRAST_TARGET;

    const edge = theme === 'light' ? lo : hi;
    if (!ok(edge)) return edge;

    for (let i = 0; i < 24; i += 1) {
        const mid = (lo + hi) / 2;
        if (theme === 'light') {
            if (ok(mid)) lo = mid;
            else hi = mid;
        } else if (ok(mid)) hi = mid;
        else lo = mid;
    }
    return theme === 'light' ? lo : hi;
}

/** Black or white label, whichever has the higher contrast on this fill. */
function textOn(fill: string): string {
    return contrastRatio(fill, '#ffffff') >= contrastRatio(fill, '#1a1a1a') ? '#ffffff' : '#1a1a1a';
}

/**
 * Accent variants for one theme. A color that already passes the threshold is unchanged.
 * `exact` disables the adjustment; the label color is still chosen by contrast.
 */
export function deriveAccent(base: string, theme: ResolvedTheme, exact = false): AccentVariants {
    const bg = THEME_BG[theme];
    const { l, c, h } = hexToOklch(base);

    const passes = exact || contrastRatio(base, bg) >= CONTRAST_TARGET;
    const lightness = passes ? l : lightnessForContrast({ c, h }, l, theme);
    const accent = passes ? base.toLowerCase() : oklchToHex({ l: lightness, c, h });

    const hoverL = clamp01(lightness + (theme === 'light' ? -HOVER_STEP : HOVER_STEP));
    const accentHover = oklchToHex({ l: hoverL, c, h });
    const accentText = textOn(accent);
    const { r, g, b } = hexToRgb(accent);

    return {
        accent,
        accentHover,
        accentText,
        accentRgb: `${r}, ${g}, ${b}`,
        contrast: contrastRatio(accent, bg),
        hoverTextContrast: contrastRatio(accentHover, accentText),
        adjusted: !passes
    };
}
