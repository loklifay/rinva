import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDelayedReveal, REVEAL_DELAY_MS } from './delayedReveal.svelte';

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('delayed indicator reveal', () => {
    it('a fast operation does not show the indicator', () => {
        const reveal = createDelayedReveal();

        reveal.set(true);
        vi.advanceTimersByTime(REVEAL_DELAY_MS - 1);
        reveal.set(false);
        vi.advanceTimersByTime(REVEAL_DELAY_MS);

        expect(reveal.visible).toBe(false);
    });

    it('a long operation shows the indicator after the delay', () => {
        const reveal = createDelayedReveal();

        reveal.set(true);
        expect(reveal.visible).toBe(false);

        vi.advanceTimersByTime(REVEAL_DELAY_MS);
        expect(reveal.visible).toBe(true);
    });

    it('the end of the operation hides the indicator immediately', () => {
        const reveal = createDelayedReveal();
        reveal.set(true);
        vi.advanceTimersByTime(REVEAL_DELAY_MS);

        reveal.set(false);

        expect(reveal.visible).toBe(false);
    });

    it('a repeated "running" signal does not restart the countdown', () => {
        const reveal = createDelayedReveal();

        reveal.set(true);
        vi.advanceTimersByTime(REVEAL_DELAY_MS - 100);
        reveal.set(true);
        vi.advanceTimersByTime(100);

        expect(reveal.visible).toBe(true);
    });

    it('the delayed reveal does not fire after cleanup', () => {
        const reveal = createDelayedReveal();

        reveal.set(true);
        reveal.dispose();
        vi.advanceTimersByTime(REVEAL_DELAY_MS);

        expect(reveal.visible).toBe(false);
    });
});
