import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { coalesceFrame } from './frameThrottle';

describe('frame coalescing', () => {
    let frames: (() => void)[];

    beforeEach(() => {
        frames = [];
        vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
            frames.push(cb);
            return frames.length;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            frames[id - 1] = () => {};
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    function runFrames() {
        const queued = frames;
        frames = [];
        for (const frame of queued) frame();
    }

    it('a burst of object values is applied once, with the last one', () => {
        const applied: { x: number; y: number }[] = [];
        const throttle = coalesceFrame((value: { x: number; y: number }) => applied.push(value), {
            x: 0,
            y: 0
        });

        throttle.push({ x: 1, y: 2 });
        throttle.push({ x: 3, y: 4 });
        expect(applied).toEqual([]);

        runFrames();

        expect(applied).toEqual([{ x: 3, y: 4 }]);
    });

    it('the next burst gets its own frame', () => {
        const applied: number[] = [];
        const throttle = coalesceFrame((value: number) => applied.push(value), 0);

        throttle.push(10);
        runFrames();
        throttle.push(20);
        runFrames();

        expect(applied).toEqual([10, 20]);
    });

    it('a submitted value is visible before the frame arrives', () => {
        const throttle = coalesceFrame((_value: number) => {}, 100);

        expect(throttle.pending()).toBe(100);
        throttle.push(110);
        expect(throttle.pending()).toBe(110);
    });

    it('flush applies the accumulated value immediately and cancels the frame', () => {
        const applied: number[] = [];
        const throttle = coalesceFrame((value: number) => applied.push(value), 0);

        throttle.push(10);
        throttle.push(20);
        throttle.flush();
        expect(applied).toEqual([20]);

        runFrames();
        expect(applied).toEqual([20]);
    });

    it('flush without a scheduled frame applies nothing', () => {
        const applied: number[] = [];
        const throttle = coalesceFrame((value: number) => applied.push(value), 0);

        throttle.flush();

        expect(applied).toEqual([]);
    });

    it('cancel clears the scheduled frame', () => {
        const applied: number[] = [];
        const throttle = coalesceFrame((value: number) => applied.push(value), 0);

        throttle.push(10);
        throttle.cancel();
        runFrames();

        expect(applied).toEqual([]);
    });
});
