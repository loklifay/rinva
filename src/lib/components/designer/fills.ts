import { hexToRgb } from '#lib/utils.js';
import type { GradientStop } from './adjustments/types';
import type { FilterFrame, PixelImage } from './filters';
import {
    GRADIENT_SHAPES,
    anchoredGradient,
    anchoredGradientPosition,
    gradientT,
    gradientTable,
    isGradientShape,
    type DocumentSize,
    type GradientShape
} from './gradientGeometry';
import {
    PATTERN_SCALE,
    fillPattern,
    isKnownPattern,
    type PatternCheck,
    type PatternRef
} from './patterns';

export type { DocumentSize };

/**
 * Fill layers: color, gradient, pattern. A fill is an adjustment layer that replaces the composite
 * below it whole. The drawing is anchored to document coordinates, not buffer coordinates.
 */

export type GradientFillStyle = GradientShape;

export const GRADIENT_FILL_STYLES = GRADIENT_SHAPES;

export type Fill =
    | { kind: 'solidFill'; color: string }
    | {
          kind: 'gradientFill';
          stops: GradientStop[];
          style: GradientFillStyle;
          /** Direction in degrees counterclockwise; 90 points upward. */
          angle: number;
          /** Gradient length in percent of the document's projection onto the direction. */
          scale: number;
          reverse: boolean;
      }
    | { kind: 'patternFill'; pattern: PatternRef; scale: number };

export type FillKind = Fill['kind'];

/** Menu order. */
export const FILL_KINDS: readonly FillKind[] = ['solidFill', 'gradientFill', 'patternFill'];

/** Gradient scale limits, as in Photoshop's gradient fill. */
export const GRADIENT_FILL_SCALE = { min: 10, max: 150 } as const;

export function isFillKind(kind: string): kind is FillKind {
    return (FILL_KINDS as readonly string[]).includes(kind);
}

/** A fill with the dialog's initial parameters; colors come from the foreground and background. */
export function defaultFill(kind: FillKind, foreground = '#000000', background = '#ffffff'): Fill {
    switch (kind) {
        case 'solidFill':
            return { kind, color: foreground };
        case 'gradientFill':
            return {
                kind,
                stops: [
                    { offset: 0, color: foreground },
                    { offset: 1, color: background }
                ],
                style: 'linear',
                angle: 90,
                scale: 100,
                reverse: false
            };
        case 'patternFill':
            return { kind, pattern: 'checker', scale: 100 };
    }
}

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(max, Math.max(min, value))
        : fallback;
}

function isHex(value: unknown): value is string {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

/**
 * A fill loaded from a project, which validates shape only: missing fields get defaults and
 * out-of-range values are clamped. A pattern `accepts` refuses becomes the default one.
 */
export function normalizeFill(
    stored: Fill & Record<string, unknown>,
    accepts: PatternCheck = isKnownPattern
): Fill {
    const fallback = defaultFill(stored.kind);
    switch (fallback.kind) {
        case 'solidFill':
            return {
                kind: 'solidFill',
                color: isHex(stored.color) ? stored.color : fallback.color
            };
        case 'gradientFill': {
            const stops = Array.isArray(stored.stops)
                ? (stored.stops as unknown[]).filter(
                      (stop): stop is GradientStop =>
                          typeof stop === 'object' &&
                          stop !== null &&
                          isHex((stop as GradientStop).color) &&
                          Number.isFinite((stop as GradientStop).offset)
                  )
                : [];
            return {
                kind: 'gradientFill',
                stops:
                    stops.length >= 2
                        ? stops.map((stop) => ({
                              color: stop.color,
                              offset: Math.min(1, Math.max(0, stop.offset))
                          }))
                        : fallback.stops,
                style: isGradientShape(stored.style) ? stored.style : fallback.style,
                angle: numberIn(stored.angle, -360, 360, fallback.angle),
                scale: numberIn(
                    stored.scale,
                    GRADIENT_FILL_SCALE.min,
                    GRADIENT_FILL_SCALE.max,
                    fallback.scale
                ),
                reverse: stored.reverse === true
            };
        }
        case 'patternFill':
            return {
                kind: 'patternFill',
                pattern: accepts(stored.pattern) ? stored.pattern : fallback.pattern,
                scale: numberIn(stored.scale, PATTERN_SCALE.min, PATTERN_SCALE.max, fallback.scale)
            };
    }
}

/** Position of a document point on the gradient fill scale, 0…1 before inversion. */
export function gradientPosition(
    fill: Extract<Fill, { kind: 'gradientFill' }>,
    document: DocumentSize,
    x: number,
    y: number
): number {
    return anchoredGradientPosition(fill.style, fill, document, x, y);
}

/**
 * Fills the buffer, ignoring its contents. `frame` gives its place and scale in the document;
 * `document` is the size the gradient aligns to.
 */
export function applyFill(
    image: PixelImage,
    fill: Fill,
    frame: FilterFrame,
    document: DocumentSize
): void {
    const { data, width, height } = image;
    switch (fill.kind) {
        case 'solidFill': {
            const { r, g, b } = hexToRgb(fill.color);
            for (let i = 0; i < data.length; i += 4) {
                data[i] = r;
                data[i + 1] = g;
                data[i + 2] = b;
                data[i + 3] = 255;
            }
            return;
        }
        case 'patternFill':
            fillPattern(image, fill.pattern, frame, fill.scale);
            return;
        case 'gradientFill': {
            const lut = gradientTable(fill.stops);
            const positionAt = anchoredGradient(fill.style, fill, document);
            for (let y = 0; y < height; y++) {
                const docY = frame.y + (y + 0.5) / frame.scale;
                for (let x = 0; x < width; x++) {
                    const docX = frame.x + (x + 0.5) / frame.scale;
                    const position = positionAt(docX, docY);
                    const index = Math.round(gradientT(position, fill.reverse) * 255) * 4;
                    const to = (y * width + x) * 4;
                    data[to] = lut[index];
                    data[to + 1] = lut[index + 1];
                    data[to + 2] = lut[index + 2];
                    data[to + 3] = 255;
                }
            }
            return;
        }
    }
}

const previews = new WeakMap<Fill, { key: string; canvas: OffscreenCanvas }>();

/** Thumbnail swatch: the whole document at `side` pixels on its long side, cached per fill. */
export function fillPreview(
    fill: Fill,
    document: DocumentSize,
    side: number
): OffscreenCanvas | null {
    if (document.width <= 0 || document.height <= 0) return null;
    const scale = side / Math.max(document.width, document.height);
    const width = Math.max(1, Math.round(document.width * scale));
    const height = Math.max(1, Math.round(document.height * scale));
    const key = `${width}x${height}:${document.width}x${document.height}`;
    const cached = previews.get(fill);
    if (cached?.key === key) return cached.canvas;

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const pixels = ctx.createImageData(width, height);
    applyFill(pixels, fill, { x: 0, y: 0, scale }, document);
    ctx.putImageData(pixels, 0, 0);
    previews.set(fill, { key, canvas });
    return canvas;
}
