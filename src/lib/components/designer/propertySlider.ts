/** Decimal places shown for a field with this step. */
export function propertyDecimals(step: number): number {
    return String(step).split('.')[1]?.length ?? 0;
}

export interface SliderRange {
    min: number;
    max: number;
    step: number;
}

/** Snaps to step and range; steps count from `min`, so 1…500 with step 2 allows odd numbers. */
export function snapToRange(value: number, range: SliderRange): number {
    const { min, max, step } = range;
    const snapped = Math.round((value - min) / step) * step + min;
    const clamped = Math.min(max, Math.max(min, snapped));
    return Number(clamped.toFixed(propertyDecimals(step)));
}

/** Step multiplier for arrows and wheel while Shift is held. */
const COARSE_FACTOR = 10;

/**
 * Value after a key press, or `null` if unchanged: arrows step (Shift ten), page keys move a
 * tenth of the range, Home and End jump to the ends.
 */
export function steppedByKey(
    value: number,
    key: string,
    shiftKey: boolean,
    range: SliderRange
): number | null {
    const small = range.step * (shiftKey ? COARSE_FACTOR : 1);
    const big = Math.max(range.step, (range.max - range.min) / 10);
    const moves: Record<string, number> = {
        ArrowRight: value + small,
        ArrowUp: value + small,
        ArrowLeft: value - small,
        ArrowDown: value - small,
        PageUp: value + big,
        PageDown: value - big,
        Home: range.min,
        End: range.max
    };
    return key in moves ? snapToRange(moves[key], range) : null;
}

export function steppedByWheel(
    value: number,
    deltaY: number,
    shiftKey: boolean,
    range: SliderRange
): number {
    const direction = deltaY < 0 ? 1 : -1;
    return snapToRange(value + direction * range.step * (shiftKey ? COARSE_FACTOR : 1), range);
}

/** Parses field text (comma or point separator, optional plus) into a snapped value, or `null`. */
export function parsePropertyValue(raw: string, range: SliderRange): number | null {
    const parsed = Number.parseFloat(raw.trim().replace(',', '.').replace(/^\+/, ''));
    return Number.isFinite(parsed) ? snapToRange(parsed, range) : null;
}
