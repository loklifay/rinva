export type SizeUnit = 'px' | 'percent';

/**
 * Side length in pixels from a field string. Empty, non-numeric and non-positive input gives 0,
 * which blocks applying the size. Percentages are taken of `base`, rounded to whole pixels.
 */
export function fieldPixels(value: string, base: number, unit: SizeUnit = 'px'): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return unit === 'px' ? Math.round(parsed) : Math.round((base * parsed) / 100);
}
