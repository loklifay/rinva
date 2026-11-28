import { parseHexInput } from '#lib/utils.js';

/** Lowercase `#rrggbb`, or `null` if not a color; the leading `#` is required. */
export function normalizeSwatch(color: string): string | null {
    return color.trim().startsWith('#') ? parseHexInput(color) : null;
}

/** Swatches with the color added; duplicates are skipped. */
export function addSwatch(swatches: string[], color: string): string[] {
    const value = normalizeSwatch(color);
    if (!value || swatches.includes(value)) return swatches;
    return [...swatches, value];
}

export function removeSwatch(swatches: string[], index: number): string[] {
    return swatches.filter((_, at) => at !== index);
}

export function moveSwatch(swatches: string[], from: number, to: number): string[] {
    if (from === to || from < 0 || from >= swatches.length) return swatches;
    const next = [...swatches];
    const [moved] = next.splice(from, 1);
    next.splice(Math.max(0, Math.min(next.length, to)), 0, moved);
    return next;
}

/** Swatches from hand-editable settings; an invalid `background-color` renders as transparent. */
export function readSwatches(stored: readonly string[] | undefined): string[] {
    return (stored ?? []).reduce<string[]>((list, color) => addSwatch(list, color), []);
}
