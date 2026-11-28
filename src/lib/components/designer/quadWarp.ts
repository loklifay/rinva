import type { Point } from '#lib/types/designer.js';

/**
 * Draws an image into an arbitrary quadrilateral. Canvas `setTransform` is affine only, so the
 * image is cut into a triangle grid and each triangle is drawn with its own affine approximation.
 */

/** Projective map from the unit square to a quadrilateral; corners (0,0), (1,0), (1,1), (0,1). */
interface Homography {
    a: number;
    b: number;
    c: number;
    d: number;
    e: number;
    f: number;
    g: number;
    h: number;
}

/** `null` if the quadrilateral is degenerate. */
export function squareToQuad(quad: readonly Point[]): Homography | null {
    if (quad.length !== 4) return null;
    const [p0, p1, p2, p3] = quad;

    const dx1 = p1.x - p2.x;
    const dx2 = p3.x - p2.x;
    const dy1 = p1.y - p2.y;
    const dy2 = p3.y - p2.y;
    const sx = p0.x - p1.x + p2.x - p3.x;
    const sy = p0.y - p1.y + p2.y - p3.y;

    const den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(den) < 1e-9) return null;

    const g = (sx * dy2 - dx2 * sy) / den;
    const h = (dx1 * sy - sx * dy1) / den;

    return {
        a: p1.x - p0.x + g * p1.x,
        b: p3.x - p0.x + h * p3.x,
        c: p0.x,
        d: p1.y - p0.y + g * p1.y,
        e: p3.y - p0.y + h * p3.y,
        f: p0.y,
        g,
        h
    };
}

export function mapPoint(matrix: Homography, u: number, v: number): Point {
    const w = matrix.g * u + matrix.h * v + 1;
    return {
        x: (matrix.a * u + matrix.b * v + matrix.c) / w,
        y: (matrix.d * u + matrix.e * v + matrix.f) / w
    };
}

/** Inverse of [`mapPoint`]; `null` where the transform is degenerate. */
export function unmapPoint(matrix: Homography, point: Point): Point | null {
    const a11 = matrix.a - matrix.g * point.x;
    const a12 = matrix.b - matrix.h * point.x;
    const a21 = matrix.d - matrix.g * point.y;
    const a22 = matrix.e - matrix.h * point.y;
    const b1 = point.x - matrix.c;
    const b2 = point.y - matrix.f;
    const den = a11 * a22 - a12 * a21;
    if (Math.abs(den) < 1e-12) return null;
    return { x: (b1 * a22 - a12 * b2) / den, y: (a11 * b2 - b1 * a21) / den };
}

/** Only a convex quadrilateral avoids folding the image or sending part of it to infinity. */
export function isConvexQuad(quad: readonly Point[]): boolean {
    if (quad.length !== 4) return false;
    let sign = 0;
    for (let i = 0; i < 4; i++) {
        const a = quad[i];
        const b = quad[(i + 1) % 4];
        const c = quad[(i + 2) % 4];
        const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
        if (Math.abs(cross) < 1e-9) return false;
        if (sign === 0) sign = Math.sign(cross);
        else if (Math.sign(cross) !== sign) return false;
    }
    return true;
}

/** RGBA rows as returned by `getImageData`. */
export interface PixelBuffer {
    data: Uint8ClampedArray;
    width: number;
    height: number;
}

/**
 * Perspective crop of the source quadrilateral into an `outWidth × outHeight` rectangle, exact
 * per pixel since [`drawQuad`]'s grid would bend straight lines. `null` if degenerate.
 */
export function warpQuadToRect(
    source: PixelBuffer,
    quad: readonly Point[],
    outWidth: number,
    outHeight: number
): Uint8ClampedArray | null {
    const matrix = squareToQuad(quad);
    if (!matrix || outWidth < 1 || outHeight < 1) return null;

    const { data, width, height } = source;
    const out = new Uint8ClampedArray(outWidth * outHeight * 4);
    const step = 1 / outWidth;

    for (let row = 0; row < outHeight; row++) {
        const v = (row + 0.5) / outHeight;
        const u = step / 2;
        let numeratorX = matrix.a * u + matrix.b * v + matrix.c;
        let numeratorY = matrix.d * u + matrix.e * v + matrix.f;
        let denominator = matrix.g * u + matrix.h * v + 1;

        for (let column = 0; column < outWidth; column++) {
            const x = numeratorX / denominator;
            const y = numeratorY / denominator;
            numeratorX += matrix.a * step;
            numeratorY += matrix.d * step;
            denominator += matrix.g * step;
            if (!(x >= 0 && y >= 0 && x <= width && y <= height)) continue;

            const fx = Math.min(width - 1, Math.max(0, x - 0.5));
            const fy = Math.min(height - 1, Math.max(0, y - 0.5));
            const x0 = Math.floor(fx);
            const y0 = Math.floor(fy);
            const x1 = Math.min(width - 1, x0 + 1);
            const y1 = Math.min(height - 1, y0 + 1);
            const tx = fx - x0;
            const ty = fy - y0;

            const topLeft = (y0 * width + x0) * 4;
            const topRight = (y0 * width + x1) * 4;
            const bottomLeft = (y1 * width + x0) * 4;
            const bottomRight = (y1 * width + x1) * 4;
            const weightTopLeft = data[topLeft + 3] * (1 - tx) * (1 - ty);
            const weightTopRight = data[topRight + 3] * tx * (1 - ty);
            const weightBottomLeft = data[bottomLeft + 3] * (1 - tx) * ty;
            const weightBottomRight = data[bottomRight + 3] * tx * ty;
            const alpha = weightTopLeft + weightTopRight + weightBottomLeft + weightBottomRight;
            if (alpha <= 0) continue;

            const target = (row * outWidth + column) * 4;
            for (let channel = 0; channel < 3; channel++) {
                out[target + channel] =
                    (data[topLeft + channel] * weightTopLeft +
                        data[topRight + channel] * weightTopRight +
                        data[bottomLeft + channel] * weightBottomLeft +
                        data[bottomRight + channel] * weightBottomRight) /
                    alpha;
            }
            out[target + 3] = alpha;
        }
    }
    return out;
}

/** Cells per side; 512 triangles hide the curvature and render in milliseconds. */
const GRID = 16;

/** Triangle growth before clipping; antialiased clip edges do not sum to opaque, leaving seams. */
const OVERLAP = 0.6;

function expand(a: Point, b: Point, c: Point): Point[] {
    const cx = (a.x + b.x + c.x) / 3;
    const cy = (a.y + b.y + c.y) / 3;
    return [a, b, c].map((point) => {
        const dx = point.x - cx;
        const dy = point.y - cy;
        const length = Math.hypot(dx, dy) || 1;
        return { x: point.x + (dx / length) * OVERLAP, y: point.y + (dy / length) * OVERLAP };
    });
}

function drawTriangle(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    source: CanvasImageSource,
    src: Point[],
    dst: Point[]
): void {
    const [s0, s1, s2] = src;
    const [d0, d1, d2] = dst;

    const den = (s1.x - s0.x) * (s2.y - s0.y) - (s2.x - s0.x) * (s1.y - s0.y);
    if (Math.abs(den) < 1e-9) return;

    const a = ((d1.x - d0.x) * (s2.y - s0.y) - (d2.x - d0.x) * (s1.y - s0.y)) / den;
    const b = ((d2.x - d0.x) * (s1.x - s0.x) - (d1.x - d0.x) * (s2.x - s0.x)) / den;
    const c = ((d1.y - d0.y) * (s2.y - s0.y) - (d2.y - d0.y) * (s1.y - s0.y)) / den;
    const d = ((d2.y - d0.y) * (s1.x - s0.x) - (d1.y - d0.y) * (s2.x - s0.x)) / den;
    const e = d0.x - a * s0.x - b * s0.y;
    const f = d0.y - c * s0.x - d * s0.y;

    const clip = expand(d0, d1, d2);
    target.save();
    target.imageSmoothingEnabled = true;
    target.imageSmoothingQuality = 'high';
    target.beginPath();
    target.moveTo(clip[0].x, clip[0].y);
    target.lineTo(clip[1].x, clip[1].y);
    target.lineTo(clip[2].x, clip[2].y);
    target.closePath();
    target.clip();
    target.transform(a, c, b, d, e, f);
    target.drawImage(source, 0, 0);
    target.restore();
}

/** Draws the image into the quadrilateral; corners run clockwise from top left. */
export function drawQuad(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    source: CanvasImageSource,
    sourceWidth: number,
    sourceHeight: number,
    quad: readonly Point[]
): void {
    const matrix = squareToQuad(quad);
    if (!matrix || sourceWidth <= 0 || sourceHeight <= 0) return;

    const grid: Point[][] = [];
    for (let row = 0; row <= GRID; row++) {
        const line: Point[] = [];
        for (let column = 0; column <= GRID; column++) {
            line.push(mapPoint(matrix, column / GRID, row / GRID));
        }
        grid.push(line);
    }

    for (let row = 0; row < GRID; row++) {
        for (let column = 0; column < GRID; column++) {
            const u0 = (column / GRID) * sourceWidth;
            const u1 = ((column + 1) / GRID) * sourceWidth;
            const v0 = (row / GRID) * sourceHeight;
            const v1 = ((row + 1) / GRID) * sourceHeight;

            const sourceCorners = [
                { x: u0, y: v0 },
                { x: u1, y: v0 },
                { x: u1, y: v1 },
                { x: u0, y: v1 }
            ];
            const targetCorners = [
                grid[row][column],
                grid[row][column + 1],
                grid[row + 1][column + 1],
                grid[row + 1][column]
            ];

            drawTriangle(
                target,
                source,
                [sourceCorners[0], sourceCorners[1], sourceCorners[2]],
                [targetCorners[0], targetCorners[1], targetCorners[2]]
            );
            drawTriangle(
                target,
                source,
                [sourceCorners[0], sourceCorners[2], sourceCorners[3]],
                [targetCorners[0], targetCorners[2], targetCorners[3]]
            );
        }
    }
}
