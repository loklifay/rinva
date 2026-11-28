import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createAutoHide } from './autoHideControls';

describe('controls auto-hide', () => {
    let clock: number;

    beforeEach(() => {
        vi.useFakeTimers();
        clock = 0;
        // The re-arm threshold reads `performance.now`, which fake timers do not advance.
        vi.spyOn(performance, 'now').mockImplementation(() => clock);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    function advance(ms: number) {
        clock += ms;
        vi.advanceTimersByTime(ms);
    }

    function build(overrides?: Partial<Parameters<typeof createAutoHide>[0]>) {
        const calls = { show: 0, hide: 0 };
        const auto = createAutoHide({
            hideDelayMs: 2000,
            show: () => calls.show++,
            hide: () => calls.hide++,
            ...overrides
        });
        return { auto, calls };
    }

    it('shows immediately and hides after the idle delay', () => {
        const { auto, calls } = build();

        auto.arm(true);
        expect(calls.show).toBe(1);
        expect(calls.hide).toBe(0);

        advance(1999);
        expect(calls.hide).toBe(0);
        advance(1);
        expect(calls.hide).toBe(1);
    });

    it('frequent re-arms within 250 ms leave the timer alone', () => {
        const { auto, calls } = build();

        advance(1000);
        auto.arm();
        advance(100);
        auto.arm(); // within the threshold: shows, keeps the timer
        expect(calls.show).toBe(2);

        advance(900);
        expect(calls.hide).toBe(0);
        advance(1000);
        expect(calls.hide).toBe(1);
    });

    it('force re-arms the timer, bypassing the threshold', () => {
        const { auto, calls } = build();

        advance(1000);
        auto.arm();
        advance(50);
        auto.arm(true);

        advance(1950); // 2000 ms after the first arm, 1950 ms after the second
        expect(calls.hide).toBe(0);
        advance(50);
        expect(calls.hide).toBe(1);
    });

    it('does not hide while canHide returns false', () => {
        const { auto, calls } = build({ canHide: () => false });

        auto.arm(true);
        advance(2000);

        expect(calls.hide).toBe(0);
    });

    it('cancel clears the scheduled hide', () => {
        const { auto, calls } = build();

        auto.arm(true);
        auto.cancel();
        advance(2000);

        expect(calls.hide).toBe(0);
    });
});
