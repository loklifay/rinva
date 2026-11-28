import { describe, it, expect } from 'vitest';
import { resolveSwipe, type SwipeGesture } from './swipeNavigation';

const VIEWPORT = { viewportWidth: 1000, viewportHeight: 800 };

/** A frame centered in the window, with 300 px empty on each side and 200 px above and below. */
const CENTERED = { left: 300, top: 200, width: 400, height: 400 };

function gesture(over: Partial<SwipeGesture> = {}): SwipeGesture {
    return {
        startX: 100,
        startY: 400,
        endX: 400,
        endY: 400,
        durationMs: 200,
        frame: CENTERED,
        panMoved: false,
        ...VIEWPORT,
        ...over
    };
}

describe('swipe navigation', () => {
    it('dragging right outside the frame goes to the previous image', () => {
        expect(resolveSwipe(gesture())).toBe('prev');
    });

    it('dragging left outside the frame goes to the next image', () => {
        expect(resolveSwipe(gesture({ startX: 900, endX: 600 }))).toBe('next');
    });

    it('a short drag does not count as a gesture', () => {
        expect(resolveSwipe(gesture({ startX: 100, endX: 150 }))).toBeNull();
    });

    it('a diagonal drag does not navigate', () => {
        expect(resolveSwipe(gesture({ endY: 700 }))).toBeNull();
    });

    it('a long drag is a drag, not a flick', () => {
        expect(resolveSwipe(gesture({ durationMs: 900 }))).toBeNull();
    });

    it('dragging on a frame with a shifted pan does not navigate', () => {
        expect(resolveSwipe(gesture({ startX: 400, endX: 650, panMoved: true }))).toBeNull();
    });

    it('dragging on a frame that has nowhere to move navigates', () => {
        expect(resolveSwipe(gesture({ startX: 400, endX: 650, panMoved: false }))).toBe('prev');
    });

    it('dragging outside the frame navigates even with a shifted pan', () => {
        expect(resolveSwipe(gesture({ panMoved: true }))).toBe('prev');
    });

    it('a narrow strip of empty space does not own the gesture', () => {
        const almostFullWidth = { left: 20, top: 200, width: 960, height: 400 };
        expect(
            resolveSwipe(gesture({ frame: almostFullWidth, startX: 5, panMoved: true }))
        ).toBeNull();
        expect(resolveSwipe(gesture({ frame: almostFullWidth, startX: 5, panMoved: false }))).toBe(
            'prev'
        );
    });

    it('the strip below the frame is measured against the window height', () => {
        const wideBand = { left: 300, top: 0, width: 400, height: 600 };
        expect(
            resolveSwipe(
                gesture({
                    frame: wideBand,
                    startX: 500,
                    startY: 700,
                    endX: 800,
                    endY: 700,
                    panMoved: true
                })
            )
        ).toBe('prev');
    });

    it('without a frame the gesture follows the general rule', () => {
        expect(resolveSwipe(gesture({ frame: null, panMoved: true }))).toBe('prev');
    });

    it('the drag threshold is relative to the window width', () => {
        expect(resolveSwipe(gesture({ endX: 170, viewportWidth: 2000 }))).toBeNull();
        expect(resolveSwipe(gesture({ endX: 300, viewportWidth: 2000 }))).toBe('prev');
    });

    it('reversed direction swaps both sides', () => {
        expect(resolveSwipe(gesture(), true)).toBe('next');
        expect(resolveSwipe(gesture({ startX: 900, endX: 600 }), true)).toBe('prev');
    });

    it('reversed direction does not turn a non-gesture into a gesture', () => {
        expect(resolveSwipe(gesture({ durationMs: 900 }), true)).toBeNull();
        expect(resolveSwipe(gesture({ startX: 400, endX: 650, panMoved: true }), true)).toBeNull();
    });
});
