import { describe, it, expect } from 'vitest';
import { isConvexQuad, mapPoint, squareToQuad, warpQuadToRect } from './quadWarp';
import type { Point } from '#lib/types/designer.js';

const SQUARE: Point[] = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 50 },
    { x: 0, y: 50 }
];

function corners(quad: Point[]): Point[] {
    const matrix = squareToQuad(quad);
    if (!matrix) throw new Error('degenerate quadrilateral');
    return [
        mapPoint(matrix, 0, 0),
        mapPoint(matrix, 1, 0),
        mapPoint(matrix, 1, 1),
        mapPoint(matrix, 0, 1)
    ];
}

function close(actual: Point, expected: Point): void {
    expect(actual.x).toBeCloseTo(expected.x, 6);
    expect(actual.y).toBeCloseTo(expected.y, 6);
}

describe('projective transform of a square', () => {
    it('the corners of the unit square land on the corners of the quadrilateral', () => {
        for (const [actual, expected] of corners(SQUARE).map(
            (point, index) => [point, SQUARE[index]] as const
        )) {
            close(actual, expected);
        }
    });

    it('also works on a trapezoid, since a perspective is four points as well', () => {
        const trapezoid: Point[] = [
            { x: 20, y: 0 },
            { x: 80, y: 0 },
            { x: 100, y: 50 },
            { x: 0, y: 50 }
        ];
        for (const [actual, expected] of corners(trapezoid).map(
            (point, index) => [point, trapezoid[index]] as const
        )) {
            close(actual, expected);
        }
    });

    // Center shift toward the narrow side distinguishes a projective transform from a bilinear one.
    it('the trapezoid center is shifted toward the narrow side', () => {
        const matrix = squareToQuad([
            { x: 20, y: 0 },
            { x: 80, y: 0 },
            { x: 100, y: 50 },
            { x: 0, y: 50 }
        ]);
        if (!matrix) throw new Error('degenerate quadrilateral');

        const center = mapPoint(matrix, 0.5, 0.5);
        expect(center.x).toBeCloseTo(50, 6);
        expect(center.y).toBeLessThan(25);
    });

    it('the center of a rectangle stays the center', () => {
        const matrix = squareToQuad(SQUARE);
        if (!matrix) throw new Error('degenerate quadrilateral');
        close(mapPoint(matrix, 0.5, 0.5), { x: 50, y: 25 });
    });

    it('convexity distinguishes a valid frame from an inverted one', () => {
        expect(isConvexQuad(SQUARE)).toBe(true);
        expect(
            isConvexQuad([
                { x: 0, y: 0 },
                { x: 100, y: 50 },
                { x: 100, y: 0 },
                { x: 0, y: 50 }
            ])
        ).toBe(false);
    });

    it('a degenerate quadrilateral has no transform', () => {
        expect(
            squareToQuad([
                { x: 0, y: 0 },
                { x: 0, y: 0 },
                { x: 0, y: 0 },
                { x: 0, y: 0 }
            ])
        ).toBeNull();
    });
});

/** Pixels encode their coordinates (red column, green row); bilinear sampling is exact on it. */
function coordinateImage(width: number, height: number) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            data.set([x, y, 0, 255], (y * width + x) * 4);
        }
    }
    return { data, width, height };
}

describe('per-pixel perspective crop', () => {
    const TRAPEZOID: Point[] = [
        { x: 60, y: 10 },
        { x: 140, y: 10 },
        { x: 190, y: 90 },
        { x: 10, y: 90 }
    ];

    it('a full-frame rectangle returns the image as is', () => {
        const source = coordinateImage(100, 50);
        expect(warpQuadToRect(source, SQUARE, 100, 50)).toEqual(source.data);
    });

    it('each pixel is taken from the point where the homography maps its center', () => {
        const width = 120;
        const height = 60;
        const output = warpQuadToRect(coordinateImage(200, 100), TRAPEZOID, width, height);
        const matrix = squareToQuad(TRAPEZOID);
        if (!output || !matrix) throw new Error('degenerate quadrilateral');

        for (const [column, row] of [
            [0, 0],
            [width - 1, 0],
            [width - 1, height - 1],
            [0, height - 1],
            [37, 21],
            [90, 44]
        ]) {
            const expected = mapPoint(matrix, (column + 0.5) / width, (row + 0.5) / height);
            const offset = (row * width + column) * 4;
            expect(Math.abs(output[offset] - (expected.x - 0.5))).toBeLessThanOrEqual(0.5);
            expect(Math.abs(output[offset + 1] - (expected.y - 0.5))).toBeLessThanOrEqual(0.5);
            expect(output[offset + 3]).toBe(255);
        }
    });

    it('the frame corners come from the quadrilateral corners', () => {
        const output = warpQuadToRect(coordinateImage(200, 100), TRAPEZOID, 120, 60);
        if (!output) throw new Error('degenerate quadrilateral');
        const pixel = (column: number, row: number) => {
            const offset = (row * 120 + column) * 4;
            return { x: output[offset], y: output[offset + 1] };
        };

        for (const [actual, corner] of [
            [pixel(0, 0), TRAPEZOID[0]],
            [pixel(119, 0), TRAPEZOID[1]],
            [pixel(119, 59), TRAPEZOID[2]],
            [pixel(0, 59), TRAPEZOID[3]]
        ] as const) {
            expect(Math.abs(actual.x - corner.x)).toBeLessThanOrEqual(2);
            expect(Math.abs(actual.y - corner.y)).toBeLessThanOrEqual(2);
        }
    });

    it('a corner moved outside the document leaves transparency', () => {
        const output = warpQuadToRect(
            coordinateImage(100, 50),
            [
                { x: -40, y: -20 },
                { x: 100, y: 0 },
                { x: 100, y: 50 },
                { x: 0, y: 50 }
            ],
            100,
            50
        );
        if (!output) throw new Error('degenerate quadrilateral');
        expect(output[3]).toBe(0);
        expect(output[(49 * 100 + 99) * 4 + 3]).toBe(255);
    });
});
