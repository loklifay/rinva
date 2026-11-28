import type { GradientType, PixelRect, Point } from '#lib/types/designer.js';
import { pointGradientPosition } from './gradientGeometry';

/** Gradient end color: channels 0…255, alpha 0…1. */
export interface GradientColor {
    r: number;
    g: number;
    b: number;
    a: number;
}

export interface GradientSpec {
    kind: GradientType;
    start: Point;
    end: Point;
    from: GradientColor;
    to: GradientColor;
}

/** Position of a point on the tool gradient, 0…1. */
export function gradientPosition(spec: GradientSpec, x: number, y: number): number {
    return pointGradientPosition(spec.kind, spec.start, spec.end, x, y);
}

/** Triangular noise within two low levels, zero mean; a coordinate hash, so reproducible. */
function ditherNoise(x: number, y: number, channel: number): number {
    let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(channel, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    const first = (h & 0xffff) / 0xffff;
    const second = (h >>> 16) / 0xffff;
    return first + second - 1;
}

/**
 * Draws the gradient into `image`, placed at `area`. Noise is added before rounding, as in
 * Photoshop's dithering, because canvas gradients band at 8 bits. Color interpolates in
 * premultiplied alpha so a fade to transparent does not darken midway.
 */
export function renderGradient(image: ImageData, area: PixelRect, spec: GradientSpec): void {
    const { from, to } = spec;
    const premultiplied = (color: GradientColor) => [
        color.r * color.a,
        color.g * color.a,
        color.b * color.a,
        color.a * 255
    ];
    const start = premultiplied(from);
    const delta = premultiplied(to).map((value, channel) => value - start[channel]);
    const data = image.data;

    for (let row = 0; row < image.height; row++) {
        const y = area.y + row;
        for (let column = 0; column < image.width; column++) {
            const x = area.x + column;
            const t = gradientPosition(spec, x + 0.5, y + 0.5);
            const i = (row * image.width + column) * 4;
            const alpha = start[3] + delta[3] * t + ditherNoise(x, y, 3);
            const a = Math.min(255, Math.max(0, Math.round(alpha)));
            data[i + 3] = a;
            if (a === 0) {
                data[i] = 0;
                data[i + 1] = 0;
                data[i + 2] = 0;
                continue;
            }
            const scale = 255 / Math.max(1, alpha);
            for (let channel = 0; channel < 3; channel++) {
                const value = (start[channel] + delta[channel] * t) * scale;
                data[i + channel] = Math.min(
                    255,
                    Math.max(0, Math.round(value + ditherNoise(x, y, channel)))
                );
            }
        }
    }
}
