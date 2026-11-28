import type { Point } from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';

/** Gradient geometry and stops shared by the Gradient tool, fills, gradient maps and styles. */

export type GradientShape = 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';

export const GRADIENT_SHAPES: readonly GradientShape[] = [
    'linear',
    'radial',
    'angle',
    'reflected',
    'diamond'
];

export function isGradientShape(value: unknown): value is GradientShape {
    return (GRADIENT_SHAPES as readonly unknown[]).includes(value);
}

export interface DocumentSize {
    width: number;
    height: number;
}

/**
 * Position of a document point on a document-anchored gradient scale, before clamping and
 * inversion. `angle` is counterclockwise degrees, `scale` a percentage. A linear gradient at
 * 100 % spans the document edge to edge at any angle; radial, reflected and diamond take half.
 */
export function anchoredGradientPosition(
    shape: GradientShape,
    geometry: { angle: number; scale: number },
    document: DocumentSize,
    x: number,
    y: number
): number {
    return anchoredGradient(shape, geometry, document)(x, y);
}

/** The same position as a function of the point; angles and length are computed once. */
export function anchoredGradient(
    shape: GradientShape,
    geometry: { angle: number; scale: number },
    document: DocumentSize
): (x: number, y: number) => number {
    const radians = (geometry.angle * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const span = Math.max(
        1e-6,
        ((Math.abs(cos) * document.width + Math.abs(sin) * document.height) * geometry.scale) / 100
    );
    const half = span / 2;
    const cx = document.width / 2;
    const cy = document.height / 2;
    switch (shape) {
        case 'linear':
            return (x, y) => 0.5 + ((x - cx) * cos - (y - cy) * sin) / span;
        case 'radial':
            return (x, y) => Math.hypot(x - cx, y - cy) / half;
        case 'reflected':
            return (x, y) => Math.abs((x - cx) * cos - (y - cy) * sin) / half;
        case 'diamond':
            return (x, y) => {
                const dx = x - cx;
                const dy = y - cy;
                return (Math.abs(dx * cos - dy * sin) + Math.abs(dx * sin + dy * cos)) / half;
            };
        case 'angle':
            return (x, y) => {
                const turn = Math.atan2(-(y - cy), x - cx) - radians;
                return (((turn / (2 * Math.PI)) % 1) + 1) % 1;
            };
    }
}

/**
 * Position 0…1 of a point on a gradient dragged from `start` to `end`. Radial, angle and diamond
 * measure from the press point, as in Photoshop: the drag defines the radius and direction.
 */
export function pointGradientPosition(
    shape: GradientShape,
    start: Point,
    end: Point,
    x: number,
    y: number
): number {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq === 0) return 0;
    const px = x - start.x;
    const py = y - start.y;

    switch (shape) {
        case 'radial':
            return Math.min(1, Math.hypot(px, py) / Math.sqrt(lengthSq));
        case 'angle': {
            const turn = (Math.atan2(py, px) - Math.atan2(dy, dx)) / (Math.PI * 2);
            return turn - Math.floor(turn);
        }
        case 'reflected':
            return Math.min(1, Math.abs(px * dx + py * dy) / lengthSq);
        case 'diamond':
            return Math.min(
                1,
                (Math.abs(px * dx + py * dy) + Math.abs(px * dy - py * dx)) / lengthSq
            );
        default:
            return Math.min(1, Math.max(0, (px * dx + py * dy) / lengthSq));
    }
}

/** Scale position clamped to 0…1, with inversion. */
export function gradientT(position: number, reverse: boolean): number {
    const t = Math.min(1, Math.max(0, position));
    return reverse ? 1 - t : t;
}

/** Stop: position 0…1, color, and opacity 0…1 (1 when absent). */
export interface ColorStop {
    offset: number;
    color: string;
    opacity?: number;
}

/** A 256-position RGBA table; color and opacity interpolate between stops and hold beyond them. */
export function gradientTable(stops: readonly ColorStop[]): Uint8ClampedArray {
    const sorted = [...stops].sort((a, b) => a.offset - b.offset);
    const table = new Uint8ClampedArray(256 * 4);
    if (sorted.length === 0) return table;

    const colors = sorted.map((stop) => hexToRgb(stop.color));
    for (let i = 0; i < 256; i++) {
        const position = i / 255;
        let index = 0;
        while (index < sorted.length - 1 && position > sorted[index + 1].offset) index++;

        const next = Math.min(index + 1, sorted.length - 1);
        const left = sorted[index];
        const right = sorted[next];
        const span = right.offset - left.offset;
        const t = span <= 0 ? 0 : Math.min(1, Math.max(0, (position - left.offset) / span));
        const from = colors[index];
        const to = colors[next];
        const fromOpacity = left.opacity ?? 1;
        const toOpacity = right.opacity ?? 1;
        table[i * 4] = from.r + (to.r - from.r) * t;
        table[i * 4 + 1] = from.g + (to.g - from.g) * t;
        table[i * 4 + 2] = from.b + (to.b - from.b) * t;
        table[i * 4 + 3] = (fromOpacity + (toOpacity - fromOpacity) * t) * 255;
    }
    return table;
}
