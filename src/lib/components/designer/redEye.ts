/** Ellipse around the eye in buffer coordinates. */
export interface EyeArea {
    cx: number;
    cy: number;
    rx: number;
    ry: number;
}

/** Width of the redness transition at the threshold; a hard cut leaves a red rim at the iris. */
const COLOR_SOFTNESS = 0.2;

/** Radius fraction beyond which the effect fades toward the area edge. */
const SOLID_RADIUS = 0.75;

/** How far R exceeds both other channels, 0…1; a ratio, so dark and light pupils score alike. */
export function redness(r: number, g: number, b: number): number {
    const others = Math.max(g, b);
    if (r <= others) return 0;
    return (r - others) / r;
}

/**
 * Replaces R with the mean of G and B, fading toward the edge of `area`. At `threshold` 50 (of
 * 100) a pixel is red when R is twice both G and B. Returns the number of changed pixels.
 */
export function removeRedEye(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    area: EyeArea,
    threshold: number
): number {
    const rx = Math.max(0.5, area.rx);
    const ry = Math.max(0.5, area.ry);
    const limit = Math.min(100, Math.max(0, threshold)) / 100;
    const x0 = Math.max(0, Math.floor(area.cx - rx));
    const y0 = Math.max(0, Math.floor(area.cy - ry));
    const x1 = Math.min(width, Math.ceil(area.cx + rx) + 1);
    const y1 = Math.min(height, Math.ceil(area.cy + ry) + 1);

    let changed = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const distance = Math.hypot((x + 0.5 - area.cx) / rx, (y + 0.5 - area.cy) / ry);
            if (distance >= 1) continue;
            const spatial = distance <= SOLID_RADIUS ? 1 : (1 - distance) / (1 - SOLID_RADIUS);

            const i = (y * width + x) * 4;
            if (pixels[i + 3] === 0) continue;
            const r = pixels[i];
            const g = pixels[i + 1];
            const b = pixels[i + 2];
            const tint = Math.min(
                1,
                Math.max(0, (redness(r, g, b) - limit) / COLOR_SOFTNESS + 0.5)
            );
            const weight = spatial * tint;
            if (weight <= 0) continue;

            const next = Math.round(r + ((g + b) / 2 - r) * weight);
            if (next === r) continue;
            pixels[i] = next;
            changed++;
        }
    }
    return changed;
}
