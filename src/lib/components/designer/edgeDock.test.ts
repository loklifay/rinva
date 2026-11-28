import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EdgeDock } from './edgeDock.svelte';

describe('designer edge panel', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('hides after a delay once the pointer leaves, and movement outside the panel does not extend it', () => {
        const dock = new EdgeDock();

        dock.leave(500);
        vi.advanceTimersByTime(300);
        dock.leave(500);
        vi.advanceTimersByTime(200);

        expect(dock.hidden).toBe(true);
    });

    it('returning to the panel before the deadline cancels hiding', () => {
        const dock = new EdgeDock();

        dock.leave(500);
        vi.advanceTimersByTime(400);
        dock.reveal();
        vi.advanceTimersByTime(500);

        expect(dock.hidden).toBe(false);
    });

    it('a new delay applies from the next time the pointer leaves', () => {
        const dock = new EdgeDock();

        dock.leave(500);
        dock.leave(2000);
        vi.advanceTimersByTime(500);
        expect(dock.hidden).toBe(true);

        dock.reveal();
        dock.leave(2000);
        vi.advanceTimersByTime(500);
        expect(dock.hidden).toBe(false);
    });

    it('a forced show opens a hidden panel', () => {
        const dock = new EdgeDock();
        dock.leave(100);
        vi.advanceTimersByTime(100);

        dock.reveal();

        expect(dock.hidden).toBe(false);
    });
});
