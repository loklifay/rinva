import type { PixelRect, Point, SymmetryMode } from '#lib/types/designer.js';

/** One stroke copy, mirrored about the vertical (`flipX`) and horizontal (`flipY`) axes. */
export interface Reflection {
    flipX: boolean;
    flipY: boolean;
}

/** Stroke copies for the mode; the first is the stroke itself. Axes cross at the canvas center. */
export function reflections(mode: SymmetryMode): Reflection[] {
    const identity = { flipX: false, flipY: false };
    switch (mode) {
        case 'vertical':
            return [identity, { flipX: true, flipY: false }];
        case 'horizontal':
            return [identity, { flipX: false, flipY: true }];
        case 'both':
            return [
                identity,
                { flipX: true, flipY: false },
                { flipX: false, flipY: true },
                { flipX: true, flipY: true }
            ];
        default:
            return [identity];
    }
}

export function reflectPoint(
    point: Point,
    reflection: Reflection,
    width: number,
    height: number
): Point {
    return {
        x: reflection.flipX ? width - point.x : point.x,
        y: reflection.flipY ? height - point.y : point.y
    };
}

export function reflectRect(
    rect: PixelRect,
    reflection: Reflection,
    width: number,
    height: number
): PixelRect {
    return {
        x: reflection.flipX ? width - rect.x - rect.width : rect.x,
        y: reflection.flipY ? height - rect.y - rect.height : rect.y,
        width: rect.width,
        height: rect.height
    };
}

/**
 * Dab angle in a mirrored copy. An ellipse is symmetric under a 180° turn, so mirroring on one
 * axis negates the angle and mirroring on both keeps it.
 */
export function reflectAngle(angle: number, reflection: Reflection): number {
    return reflection.flipX !== reflection.flipY ? -angle : angle;
}

/** Symmetry axes on the chrome, in document coordinates. */
export function drawSymmetryAxes(
    chrome: CanvasRenderingContext2D,
    mode: SymmetryMode,
    width: number,
    height: number,
    zoom: number
): void {
    if (mode === 'off') return;
    const trace = () => {
        chrome.beginPath();
        if (mode === 'vertical' || mode === 'both') {
            chrome.moveTo(width / 2, 0);
            chrome.lineTo(width / 2, height);
        }
        if (mode === 'horizontal' || mode === 'both') {
            chrome.moveTo(0, height / 2);
            chrome.lineTo(width, height / 2);
        }
    };
    const pixel = 1 / Math.max(0.01, zoom);
    chrome.save();
    chrome.setLineDash([6 * pixel, 4 * pixel]);
    chrome.lineWidth = 3 * pixel;
    chrome.strokeStyle = 'rgba(0, 0, 0, 0.45)';
    trace();
    chrome.stroke();
    chrome.lineWidth = pixel;
    chrome.strokeStyle = 'rgba(200, 130, 255, 0.95)';
    trace();
    chrome.stroke();
    chrome.restore();
}
