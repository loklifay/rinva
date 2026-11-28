import type { HueBounds } from './types';

/** Hue range bounds are stored unrolled (ascending, no wrap); weighting and drawing fold them. */

const TURN = 360;

/** Largest span. A full turn would make start equal end and drop the falloff edges. */
export const HUE_BOUNDS_MAX_SPAN = TURN - 1;

/** Hue in degrees on [0, 360). */
export function wrapHue(hue: number): number {
    return ((hue % TURN) + TURN) % TURN;
}

/** Canonical bounds: ascending, under one turn, midpoint in [-30, 330). */
export function canonicalHueBounds(bounds: unknown, fallback: HueBounds): HueBounds {
    if (
        !Array.isArray(bounds) ||
        bounds.length !== 4 ||
        !bounds.every((value) => typeof value === 'number' && Number.isFinite(value))
    ) {
        return fallback;
    }
    const values = bounds as number[];
    const unrolled = [values[0]];
    for (let index = 1; index < 4; index++) {
        const previous = unrolled[index - 1];
        unrolled.push(
            Math.min(previous + wrapHue(values[index] - previous), values[0] + HUE_BOUNDS_MAX_SPAN)
        );
    }
    const center = (unrolled[1] + unrolled[2]) / 2;
    const shift = wrapHue(center + 30) - 30 - center;
    const [start, fullStart, fullEnd, end] = unrolled.map((value) => value + shift);
    return [start, fullStart, fullEnd, end];
}

/** Position of a hue on the unrolled bounds: at or after the falloff start, under a turn away. */
function unrolledHue(hue: number, bounds: HueBounds): number {
    return bounds[0] + wrapHue(hue - bounds[0]);
}

/** Hue weight in the range, 0..1: full between the inner bounds, linear falloff outward. */
export function hueBoundsWeight(hue: number, bounds: HueBounds): number {
    const [start, fullStart, fullEnd, end] = bounds;
    const at = unrolledHue(hue, bounds);
    if (at < fullStart) return (at - start) / (fullStart - start);
    if (at <= fullEnd) return 1;
    if (at < end) return (end - at) / (end - fullEnd);
    return 0;
}

/** Slider part being dragged: a triangle, a bar, a falloff band (`rise`, `fall`) or `all`. */
export type HueBoundsPart = 'start' | 'fullStart' | 'fullEnd' | 'end' | 'rise' | 'fall' | 'all';

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** Bounds after moving `part` by `delta` degrees; ordering and span limits are kept. */
export function moveHueBounds(bounds: HueBounds, part: HueBoundsPart, delta: number): HueBounds {
    const [start, fullStart, fullEnd, end] = bounds;
    const next = ((): HueBounds => {
        switch (part) {
            case 'start':
                return [
                    clamp(start + delta, end - HUE_BOUNDS_MAX_SPAN, fullStart),
                    fullStart,
                    fullEnd,
                    end
                ];
            case 'fullStart':
                return [start, clamp(fullStart + delta, start, fullEnd), fullEnd, end];
            case 'fullEnd':
                return [start, fullStart, clamp(fullEnd + delta, fullStart, end), end];
            case 'end':
                return [
                    start,
                    fullStart,
                    fullEnd,
                    clamp(end + delta, fullEnd, start + HUE_BOUNDS_MAX_SPAN)
                ];
            case 'rise': {
                const shift = clamp(delta, end - HUE_BOUNDS_MAX_SPAN - start, fullEnd - fullStart);
                return [start + shift, fullStart + shift, fullEnd, end];
            }
            case 'fall': {
                const shift = clamp(delta, fullStart - fullEnd, start + HUE_BOUNDS_MAX_SPAN - end);
                return [start, fullStart, fullEnd + shift, end + shift];
            }
            case 'all':
                return [start + delta, fullStart + delta, fullEnd + delta, end + delta];
        }
    })();
    return canonicalHueBounds(next, bounds);
}

/** Track part under `hue` inside the range band; bars and triangles are hit-tested separately. */
export function hueBoundsZone(bounds: HueBounds, hue: number): 'rise' | 'all' | 'fall' | null {
    const [, fullStart, fullEnd, end] = bounds;
    const at = unrolledHue(hue, bounds);
    if (at < fullStart) return 'rise';
    if (at <= fullEnd) return 'all';
    if (at <= end) return 'fall';
    return null;
}

/** Set eyedropper: same-width range with its full-weight midpoint on `hue`. */
export function centerHueBounds(bounds: HueBounds, hue: number): HueBounds {
    const center = (bounds[1] + bounds[2]) / 2;
    const at = unrolledHue(hue, bounds);
    const forward = at - center;
    const delta = Math.abs(forward) <= TURN / 2 ? forward : forward - Math.sign(forward) * TURN;
    return moveHueBounds(bounds, 'all', delta);
}

/** Add eyedropper: full weight extends to the hue from the nearest side. */
export function addHueToBounds(bounds: HueBounds, hue: number): HueBounds {
    const [, fullStart, fullEnd] = bounds;
    const at = unrolledHue(hue, bounds);
    if (at >= fullStart && at <= fullEnd) return bounds;
    const after = at > fullEnd ? at - fullEnd : at + TURN - fullEnd;
    const before = at < fullStart ? fullStart - at : fullStart - (at - TURN);
    return after <= before
        ? moveHueBounds(bounds, 'fall', after)
        : moveHueBounds(bounds, 'rise', -before);
}

/** Subtract eyedropper: full-weight hues move into the falloff, falloff hues leave the range. */
export function subtractHueFromBounds(bounds: HueBounds, hue: number): HueBounds {
    const [start, fullStart, fullEnd, end] = bounds;
    const at = unrolledHue(hue, bounds);
    if (at < fullStart) return moveHueBounds(bounds, 'start', at - start);
    if (at <= fullEnd) {
        return at - fullStart <= fullEnd - at
            ? moveHueBounds(bounds, 'rise', at + 1 - fullStart)
            : moveHueBounds(bounds, 'fall', at - 1 - fullEnd);
    }
    if (at <= end) return moveHueBounds(bounds, 'end', at - end);
    return bounds;
}

/** Bound as the slider shows it: whole degrees on [0, 360). */
export function hueBoundLabel(value: number): number {
    return wrapHue(Math.round(value));
}

/**
 * Weight profile over the hue circle as a CSS mask from 0 to 360 degrees: opaque at full
 * weight, fading with the falloff. Stops are the bounds folded onto the circle, so the wrap
 * at 0 has no seam. Each stop has a left and a right value because a zero falloff is a step.
 */
export function hueBoundsMask(bounds: HueBounds): string {
    const NEAR = 1e-6;
    const stops = [...new Set([0, TURN, ...bounds.map(wrapHue)])].sort((a, b) => a - b);
    const parts = stops.flatMap((at) => {
        const position = `${((at / TURN) * 100).toFixed(3)}%`;
        const sides = [
            at > 0 ? hueBoundsWeight(at - NEAR, bounds) : null,
            at < TURN ? hueBoundsWeight(at + NEAR, bounds) : null
        ];
        return sides
            .filter((weight) => weight !== null)
            .map((weight) => `rgb(0 0 0 / ${weight.toFixed(3)}) ${position}`);
    });
    return `linear-gradient(to right, ${parts.join(', ')})`;
}
