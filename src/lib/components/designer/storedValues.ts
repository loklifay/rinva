/** Checks of untrusted JSON from projects, settings and files. */

/** Arrays are not records. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/** `value` clamped to the limits, or `fallback` if it is not a finite number. */
export function numberIn(value: unknown, min: number, max: number, fallback: number): number {
    return isFiniteNumber(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function numberInRange(
    value: unknown,
    range: { min: number; max: number },
    fallback: number
): number {
    return numberIn(value, range.min, range.max, fallback);
}
