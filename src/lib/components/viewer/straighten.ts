/**
 * Inscribed rectangle formula, identical to the backend's: the on-screen crop box is in this
 * rectangle's coordinates.
 */

/** Largest angle in either direction; beyond it the rotation is a quarter turn. */
export const MAX_STRAIGHTEN = 45;

/** A line shorter than this (in screen points) counts as an accidental click. */
export const MIN_LINE_LENGTH = 10;

/**
 * Factor by which the inscribed rectangle side is smaller than the frame side.
 *
 * A rectangle `k·W × k·H` centered on the frame fits inside the frame rotated by `θ` when all
 * four corners fit:
 * `k(W·|cos θ| + H·|sin θ|) ≤ W` and `k(W·|sin θ| + H·|cos θ|) ≤ H`.
 */
export function inscribedScale(width: number, height: number, angleDegrees: number): number {
    if (width <= 0 || height <= 0) return 1;
    const radians = (angleDegrees * Math.PI) / 180;
    const sin = Math.abs(Math.sin(radians));
    const cos = Math.abs(Math.cos(radians));
    return Math.min(1, width / (width * cos + height * sin), height / (width * sin + height * cos));
}

/** Angle limited to ±45° in 0.1° steps. */
export function clampAngle(angle: number): number {
    if (!Number.isFinite(angle)) return 0;
    const rounded = Math.round(angle * 10) / 10;
    const clamped = Math.max(-MAX_STRAIGHTEN, Math.min(MAX_STRAIGHTEN, rounded));
    return clamped === 0 ? 0 : clamped;
}

/**
 * Angle that aligns a drawn line with the nearest axis.
 *
 * The line is drawn on screen where the frame is already rotated by `currentAngle`, so its slope
 * in the frame is the screen slope minus the current rotation. A horizon line levels to
 * horizontal and a wall line to vertical. `null` if the line is too short to judge.
 */
export function angleFromLine(dx: number, dy: number, currentAngle: number): number | null {
    if (Math.hypot(dx, dy) < MIN_LINE_LENGTH) return null;
    const onScreen = (Math.atan2(dy, dx) * 180) / Math.PI;
    const inFrame = onScreen - currentAngle;
    let deviation = ((inFrame % 90) + 90) % 90;
    if (deviation > 45) deviation -= 90;
    return clampAngle(-deviation);
}
