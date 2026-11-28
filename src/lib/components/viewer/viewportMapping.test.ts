import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    displayedRect,
    displayedToSource,
    imageToScreen,
    screenToImage,
    screenToImagePixel,
    type ImageTransform,
    type ViewportGeometry
} from './viewportMapping';

const BASE: ViewportGeometry = {
    imageWidth: 1600,
    imageHeight: 600,
    containerWidth: 800,
    containerHeight: 600,
    containerLeft: 100,
    containerTop: 50,
    fitMode: 'contain',
    zoom: 1,
    panX: 0,
    panY: 0
};

const NO_TRANSFORM: ImageTransform = {
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false
};

describe('displayedRect', () => {
    it('contain fits the frame and centers it in the container', () => {
        expect(displayedRect(BASE)).toEqual({ left: 100, top: 200, width: 800, height: 300 });
    });

    it('width stretches the frame beyond the container vertically', () => {
        const rect = displayedRect({ ...BASE, fitMode: 'width', imageHeight: 3200 });
        expect(rect).toEqual({ left: 100, top: -450, width: 800, height: 1600 });
    });

    it('actual keeps one image pixel per screen pixel', () => {
        const rect = displayedRect({ ...BASE, fitMode: 'actual' });
        expect(rect).toEqual({ left: -300, top: 50, width: 1600, height: 600 });
    });

    it('zoom and pan move the frame from the center', () => {
        const rect = displayedRect({ ...BASE, zoom: 2, panX: 40, panY: -10 });
        expect(rect).toEqual({ left: -260, top: 40, width: 1600, height: 600 });
    });

    it('an empty frame or container yields no rectangle', () => {
        expect(displayedRect({ ...BASE, imageWidth: 0 })).toBeNull();
        expect(displayedRect({ ...BASE, containerHeight: 0 })).toBeNull();
    });
});

describe('screenToImagePixel', () => {
    it('the container center is the frame center', () => {
        expect(screenToImagePixel(BASE, 500, 350)).toEqual({ x: 800, y: 300 });
    });

    it('the frame corners map to the edge pixels', () => {
        expect(screenToImagePixel(BASE, 100, 200)).toEqual({ x: 0, y: 0 });
        expect(screenToImagePixel(BASE, 899.9, 499.9)).toEqual({ x: 1599, y: 599 });
    });

    it('outside the frame is null, not an edge pixel', () => {
        expect(screenToImagePixel(BASE, 100, 100)).toBeNull();
        expect(screenToImagePixel(BASE, 900, 350)).toBeNull();
    });

    it('the fit mode changes the hit for the same cursor', () => {
        const wide = { ...BASE, fitMode: 'width' as const, imageHeight: 3200 };
        expect(screenToImagePixel(BASE, 500, 260)).toEqual({ x: 800, y: 120 });
        expect(screenToImagePixel(wide, 500, 260)).toEqual({ x: 800, y: 1420 });
    });

    it('zoom and pan are taken into account', () => {
        const zoomed = { ...BASE, zoom: 2, panX: 100 };
        expect(screenToImagePixel(zoomed, 500, 350)).toEqual({ x: 700, y: 300 });
    });
});

describe('imageToScreen', () => {
    it('is the inverse of screenToImage', () => {
        const geometry = { ...BASE, zoom: 1.5, panX: 25, panY: -40 };
        const screen = imageToScreen(geometry, 400, 150);
        expect(screen).not.toBeNull();
        expect(screenToImage(geometry, screen!.x, screen!.y)).toEqual({ x: 400, y: 150 });
    });
});

describe('displayedToSource', () => {
    // A 4x2 file shown as 2x4 after a quarter turn. Expectations follow `image::imageops`, which
    // the backend rotates with: rotate90 puts src(x,y) at dst(h-1-y, x).
    it('without transforms the coordinate is unchanged', () => {
        expect(displayedToSource(NO_TRANSFORM, 4, 2, { x: 3, y: 1 })).toEqual({ x: 3, y: 1 });
    });

    it('a 90 degree rotation returns the original pixel', () => {
        const rotated = { ...NO_TRANSFORM, rotation: 90 };
        expect(displayedToSource(rotated, 2, 4, { x: 1, y: 0 })).toEqual({ x: 0, y: 0 });
        expect(displayedToSource(rotated, 2, 4, { x: 0, y: 3 })).toEqual({ x: 3, y: 1 });
    });

    it('a 180 degree rotation', () => {
        const rotated = { ...NO_TRANSFORM, rotation: 180 };
        expect(displayedToSource(rotated, 4, 2, { x: 3, y: 1 })).toEqual({ x: 0, y: 0 });
    });

    it('a 270 degree rotation', () => {
        const rotated = { ...NO_TRANSFORM, rotation: 270 };
        expect(displayedToSource(rotated, 2, 4, { x: 0, y: 3 })).toEqual({ x: 0, y: 0 });
        expect(displayedToSource(rotated, 2, 4, { x: 1, y: 0 })).toEqual({ x: 3, y: 1 });
    });

    it('flips', () => {
        expect(
            displayedToSource({ ...NO_TRANSFORM, flipHorizontal: true }, 4, 2, { x: 3, y: 0 })
        ).toEqual({ x: 0, y: 0 });
        expect(
            displayedToSource({ ...NO_TRANSFORM, flipVertical: true }, 4, 2, { x: 0, y: 1 })
        ).toEqual({ x: 0, y: 0 });
    });

    it('a rotation combined with a flip is undone in reverse order', () => {
        const transform = { rotation: 90, flipHorizontal: true, flipVertical: false };
        expect(displayedToSource(transform, 2, 4, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
        expect(displayedToSource(transform, 2, 4, { x: 1, y: 3 })).toEqual({ x: 3, y: 1 });
    });

    // A backend test builds the table with the same `apply_view_transform` that prepares the shown
    // frame; each cell holds the source pixel index `y * width + x`.
    it('every cell of the displayed frame maps back to the pixel the backend placed there', () => {
        const raw = readFileSync(
            resolve(
                process.cwd(),
                'src-tauri/tests/snapshots/view_transform__view_transform_table.snap'
            ),
            'utf-8'
        );
        const table = JSON.parse(
            raw
                .split(/^---\r?$/m)
                .slice(2)
                .join('---')
        ) as {
            sourceWidth: number;
            cases: (ImageTransform & { rows: number[][] })[];
        };
        expect(table.cases).toHaveLength(16);

        for (const { rows, ...transform } of table.cases) {
            const width = rows[0].length;
            rows.forEach((row, y) =>
                row.forEach((index, x) => {
                    const source = displayedToSource(transform, width, rows.length, { x, y });
                    expect(source.y * table.sourceWidth + source.x, JSON.stringify(transform)).toBe(
                        index
                    );
                })
            );
        }
    });

    it('an angle outside the grid is reduced to a quarter turn', () => {
        expect(displayedToSource({ ...NO_TRANSFORM, rotation: -90 }, 2, 4, { x: 0, y: 3 })).toEqual(
            displayedToSource({ ...NO_TRANSFORM, rotation: 270 }, 2, 4, { x: 0, y: 3 })
        );
    });
});
