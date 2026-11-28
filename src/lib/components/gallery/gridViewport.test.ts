import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { anchoredScrollTop, createDimensionFlush } from './gridViewport';

describe('accumulator of arrived dimensions', () => {
    let clock: number;
    let flushes: number;

    beforeEach(() => {
        vi.useFakeTimers();
        clock = 0;
        flushes = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function build(count: number) {
        return createDimensionFlush({
            count: () => count,
            flush: () => flushes++,
            now: () => clock
        });
    }

    function advance(ms: number) {
        clock += ms;
        vi.advanceTimersByTime(ms);
    }

    it('a single late arrival is applied after the quiet window', () => {
        const flush = build(100);

        flush.schedule();
        advance(99);
        expect(flushes).toBe(0);

        advance(1);
        expect(flushes).toBe(1);
    });

    it('a dense stream defers applying until it goes quiet', () => {
        const flush = build(100);

        for (let i = 0; i < 5; i++) {
            flush.schedule();
            advance(50);
        }
        expect(flushes).toBe(0);

        advance(100);
        expect(flushes).toBe(1);
    });

    it('the wait ceiling applies the accumulated value mid-stream', () => {
        const flush = build(100);

        for (let i = 0; i < 8; i++) {
            flush.schedule();
            advance(50);
        }
        expect(flushes).toBe(0);

        // The ninth call lands 400 ms after the first, which is the maximum wait.
        flush.schedule();

        expect(flushes).toBe(1);
    });

    it('on a large folder both windows are three times wider', () => {
        const flush = build(6000);

        flush.schedule();
        advance(299);
        expect(flushes).toBe(0);

        advance(1);
        expect(flushes).toBe(1);
    });

    it('cancel removes the scheduled apply', () => {
        const flush = build(100);

        flush.schedule();
        flush.cancel();
        advance(1000);

        expect(flushes).toBe(0);
    });
});

describe('scroll correction by anchor', () => {
    it('the anchor stays at the same screen position', () => {
        expect(anchoredScrollTop(1200, 40)).toBe(1160);
    });

    it('the correction never pushes the scroll position negative', () => {
        expect(anchoredScrollTop(10, 40)).toBe(0);
    });
});
