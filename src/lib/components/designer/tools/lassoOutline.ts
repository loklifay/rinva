import type { Point } from '#lib/types/designer.js';

/** White line under black dashes, in screen pixels, readable over any image. */
export function strokeLassoOutline(
    chrome: CanvasRenderingContext2D,
    points: Iterable<Point>,
    pixel: number
): void {
    chrome.beginPath();
    let first = true;
    for (const point of points) {
        if (first) chrome.moveTo(point.x, point.y);
        else chrome.lineTo(point.x, point.y);
        first = false;
    }

    chrome.lineCap = 'round';
    chrome.lineJoin = 'round';
    chrome.setLineDash([]);
    chrome.strokeStyle = '#ffffff';
    chrome.lineWidth = 2 * pixel;
    chrome.stroke();

    chrome.setLineDash([4 * pixel, 3 * pixel]);
    chrome.strokeStyle = '#000000';
    chrome.lineWidth = pixel;
    chrome.stroke();
    chrome.setLineDash([]);
}
