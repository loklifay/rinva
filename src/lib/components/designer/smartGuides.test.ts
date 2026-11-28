import { describe, it, expect } from 'vitest';
import type { PixelRect } from '#lib/types/designer.js';
import { snapMove, snapPoint, type SnapScene } from './smartGuides';

const REACH = 8;

function scene(boxes: PixelRect[], guides: SnapScene['guides'] = []): SnapScene {
    return { boxes, width: 400, height: 300, guides };
}

function box(x: number, y: number, width: number, height: number): PixelRect {
    return { x, y, width, height };
}

describe('snapping to edges and centers', () => {
    const neighbour = box(300, 40, 50, 50);

    it('the left edge snaps to the neighbor left edge and draws a line through both', () => {
        const snapped = snapMove(box(20, 120, 20, 20), { x: 276, y: 0 }, scene([neighbour]), REACH);

        expect(snapped.offset).toEqual({ x: 280, y: 0 });
        expect(snapped.lines).toEqual([{ axis: 'x', position: 300, from: 40, to: 140 }]);
        expect(snapped.gaps).toEqual([{ axis: 'y', from: 90, to: 120, at: 310 }]);
    });

    it('beyond the threshold it stays under the cursor and draws no lines', () => {
        const snapped = snapMove(box(20, 120, 20, 20), { x: 150, y: 0 }, scene([neighbour]), REACH);

        expect(snapped.offset).toEqual({ x: 150, y: 0 });
        expect(snapped.lines).toEqual([]);
    });

    it('the center is pulled to the canvas center on both axes', () => {
        const snapped = snapMove(box(0, 0, 40, 20), { x: 183, y: 136 }, scene([]), REACH);

        expect(snapped.offset).toEqual({ x: 180, y: 140 });
        expect(snapped.lines).toEqual([
            { axis: 'x', position: 200, from: 0, to: 300 },
            { axis: 'y', position: 150, from: 0, to: 400 }
        ]);
    });

    it('whole content snaps to whole pixels and sees a line within half a pixel', () => {
        const odd = { ...scene([]), width: 401 };
        const snapped = snapMove(box(0, 10, 40, 20), { x: 178.3, y: 30.6 }, odd, REACH, {
            whole: true,
            gaps: false
        });

        expect(snapped.offset).toEqual({ x: 181, y: 31 });
        expect(snapped.lines).toEqual([{ axis: 'x', position: 200.5, from: 0, to: 300 }]);
    });

    it('a manual guide attracts but gets no line of its own: it is already visible', () => {
        const guides = [{ orientation: 'vertical' as const, position: 123 }];
        const snapped = snapMove(box(0, 10, 10, 10), { x: 116, y: 0 }, scene([], guides), REACH, {
            gaps: false
        });

        expect(snapped.offset.x).toBe(118);
        expect(snapped.lines).toEqual([]);
    });
});

describe('gaps', () => {
    const first = box(0, 100, 20, 40);
    const second = box(60, 100, 20, 40);

    it('snaps to a gap equal to the neighboring pair and labels both', () => {
        const snapped = snapMove(
            box(0, 110, 20, 20),
            { x: 117, y: 0 },
            scene([first, second]),
            REACH,
            {
                axes: { x: true, y: false }
            }
        );

        expect(snapped.offset.x).toBe(120);
        expect(snapped.gaps).toEqual([
            { axis: 'x', from: 80, to: 120, at: 120 },
            { axis: 'x', from: 20, to: 60, at: 120 }
        ]);
    });

    it('snaps to the middle between neighbors', () => {
        const wide = scene([first, box(110, 100, 20, 40)]);
        const snapped = snapMove(box(0, 110, 30, 20), { x: 47, y: 0 }, wide, REACH, {
            axes: { x: true, y: false }
        });

        expect(snapped.offset.x).toBe(50);
        expect(snapped.gaps).toEqual([
            { axis: 'x', from: 20, to: 50, at: 120 },
            { axis: 'x', from: 80, to: 110, at: 120 }
        ]);
    });

    it('a neighbor that does not overlap across the axis is excluded from distances', () => {
        const snapped = snapMove(box(0, 200, 20, 20), { x: 140, y: 0 }, scene([first]), REACH, {
            axes: { x: true, y: false }
        });

        expect(snapped.gaps).toEqual([]);
    });
});

describe('frame handle', () => {
    it('snaps only along the axis in which it moves the side', () => {
        const snapped = snapPoint({ x: 197, y: 147 }, scene([]), REACH, { x: true, y: false });

        expect(snapped.point).toEqual({ x: 200, y: 147 });
        expect(snapped.lines).toEqual([{ axis: 'x', position: 200, from: 0, to: 300 }]);
    });
});
