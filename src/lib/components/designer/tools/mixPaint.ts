/**
 * Mix brush paint: premultiplied color, channels and alpha in 0…1, so a transparent (usually
 * black) pixel under the brush does not mix in black.
 */
export type Paint = [number, number, number, number];

/** Mix parameters, all 0…1. */
export interface MixSettings {
    /** How much canvas paint the brush picks up per dab. */
    wetness: number;
    /** Paint supply: how long it lasts before the brush runs dry. */
    load: number;
    /** Share of picked-up canvas paint in the paint that is laid down. */
    mix: number;
}

/**
 * Brush state: the supply is the loaded paint and its remainder; the pickup is canvas paint,
 * `null` if none yet.
 */
export interface MixBrush {
    reservoir: Paint;
    amount: number;
    pickup: Paint | null;
}

/**
 * Supply drained per dab at zero load; at a spacing of a tenth of the diameter an empty brush dries
 * out within a few diameters.
 */
const DRAIN = 0.05;

function mixed(from: Paint, to: Paint, share: number): Paint {
    return [
        from[0] + (to[0] - from[0]) * share,
        from[1] + (to[1] - from[1]) * share,
        from[2] + (to[2] - from[2]) * share,
        from[3] + (to[3] - from[3]) * share
    ];
}

/** Brush loaded with a clean color; no canvas paint is mixed in yet. */
export function loadedBrush(red: number, green: number, blue: number): MixBrush {
    const paint: Paint = [red / 255, green / 255, blue / 255, 1];
    return { reservoir: paint, amount: 1, pickup: [...paint] };
}

export function cleanBrush(): MixBrush {
    return { reservoir: [0, 0, 0, 0], amount: 0, pickup: null };
}

/**
 * Mean premultiplied color under the dab, weighted by the mask; `pixels` is non-premultiplied
 * `getImageData` output. `null` if the dab touches no pixel.
 */
export function paintUnder(pixels: Uint8ClampedArray, mask: Float32Array): Paint | null {
    let red = 0;
    let green = 0;
    let blue = 0;
    let alpha = 0;
    let weight = 0;
    for (let i = 0; i < mask.length; i++) {
        const share = mask[i];
        if (share <= 0) continue;
        const offset = i * 4;
        const opacity = pixels[offset + 3] / 255;
        red += share * opacity * pixels[offset];
        green += share * opacity * pixels[offset + 1];
        blue += share * opacity * pixels[offset + 2];
        alpha += share * opacity;
        weight += share;
    }
    if (weight === 0) return null;
    return [red / weight / 255, green / weight / 255, blue / weight / 255, alpha / weight];
}

/**
 * One dab; `null` if nothing is laid. The draining supply share shifts to the pickup, so a dry
 * brush smears instead of painting transparent.
 */
export function mixStep(brush: MixBrush, under: Paint | null, settings: MixSettings): Paint | null {
    if (under) {
        brush.pickup = brush.pickup ? mixed(brush.pickup, under, settings.wetness) : [...under];
    }
    const reservoirShare = (1 - settings.mix) * brush.amount;
    const paint = brush.pickup
        ? mixed(brush.pickup, brush.reservoir, reservoirShare)
        : brush.amount > 0
          ? [...brush.reservoir]
          : null;
    brush.amount *= 1 - (1 - settings.load) * DRAIN;
    return paint as Paint | null;
}

/**
 * Lays paint on pixels: each moves toward it by mask × flow in premultiplied alpha; `pixels` is
 * `getImageData` output.
 */
export function depositPaint(
    pixels: Uint8ClampedArray,
    mask: Float32Array,
    paint: Paint,
    flow: number
): void {
    for (let i = 0; i < mask.length; i++) {
        const share = mask[i] * flow;
        if (share <= 0) continue;
        const offset = i * 4;
        const opacity = pixels[offset + 3] / 255;
        const alpha = opacity + (paint[3] - opacity) * share;
        if (alpha <= 0) {
            pixels.fill(0, offset, offset + 4);
            continue;
        }
        for (let channel = 0; channel < 3; channel++) {
            const below = (pixels[offset + channel] / 255) * opacity;
            const value = below + (paint[channel] - below) * share;
            pixels[offset + channel] = Math.round((value / alpha) * 255);
        }
        pixels[offset + 3] = Math.round(alpha * 255);
    }
}

/**
 * Dab coverage: the brush's ellipse and soft falloff plus one pixel of edge antialiasing so a hard
 * brush avoids stair-stepping.
 */
export function dabMask(
    width: number,
    height: number,
    centerX: number,
    centerY: number,
    radius: number,
    roundness: number,
    angle: number,
    hardness: number
): Float32Array {
    const mask = new Float32Array(width * height);
    const squeeze = Math.max(0.01, Math.min(1, roundness / 100));
    const cos = Math.cos((angle * Math.PI) / 180);
    const sin = Math.sin((angle * Math.PI) / 180);
    const core = Math.min(1, Math.max(0, hardness / 100));
    for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
            const dx = column + 0.5 - centerX;
            const dy = row + 0.5 - centerY;
            const along = dx * cos + dy * sin;
            const across = (-dx * sin + dy * cos) / squeeze;
            const distance = Math.hypot(along, across);
            const edge = Math.min(1, Math.max(0, radius - distance + 0.5));
            if (edge <= 0) continue;
            const reach = distance / radius;
            let soft = 1;
            if (core < 1 && reach > core) {
                soft =
                    reach >= 1 ? 0 : 0.5 * (1 + Math.cos((Math.PI * (reach - core)) / (1 - core)));
            }
            mask[row * width + column] = edge * soft;
        }
    }
    return mask;
}
