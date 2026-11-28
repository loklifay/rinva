import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    toast,
    getToasts,
    dismissToast,
    pauseToast,
    resumeToast,
    runToastAction
} from './toast.svelte';

/** Exit animation time before a toast is removed from the list. */
const DISMISS_MS = 300;

function clearAll() {
    for (const t of [...getToasts()]) dismissToast(t.id);
    vi.advanceTimersByTime(DISMISS_MS);
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    clearAll();
    vi.useRealTimers();
});

describe('toast duration', () => {
    it('a success lives shorter than an error', () => {
        toast.success('ok');
        toast.error('boom');

        vi.advanceTimersByTime(2500 + DISMISS_MS);
        expect(getToasts().map((t) => t.message)).toEqual(['boom']);

        vi.advanceTimersByTime(6000 - 2500 + DISMISS_MS);
        expect(getToasts()).toEqual([]);
    });

    it('a toast with an action lives longer than a plain success', () => {
        toast.success('plain');
        toast.success('deleted', {
            action: { icon: 'undo', label: 'Undo', run: () => {} }
        });

        const [plain, withAction] = getToasts();
        expect(plain.duration).toBe(2500);
        expect(withAction.duration).toBe(8000);
    });

    it('an explicit duration takes precedence over the default', () => {
        toast.info('hi', { duration: 100 });
        expect(getToasts()[0].duration).toBe(100);
    });
});

describe('countdown pause', () => {
    it('a paused toast does not disappear and counts down the remainder after resuming', () => {
        const id = toast.success('ok');

        vi.advanceTimersByTime(1000);
        pauseToast(id);
        vi.advanceTimersByTime(10_000);
        expect(getToasts()).toHaveLength(1);

        resumeToast(id);
        vi.advanceTimersByTime(1500 + DISMISS_MS);
        expect(getToasts()).toEqual([]);
    });
});

describe('eviction on overflow', () => {
    it('a toast with an action outlives toasts without one', () => {
        toast.info('a');
        toast.success('b', { action: { icon: 'undo', label: 'Undo', run: () => {} } });
        toast.info('c');
        toast.info('d');

        expect(getToasts().map((t) => t.message)).toEqual(['b', 'c', 'd']);
    });

    it('a warning outlives a later info toast', () => {
        toast.success('a', { action: { icon: 'undo', label: 'Undo', run: () => {} } });
        toast.warning('b');
        toast.info('c');
        toast.error('d');

        expect(getToasts().map((t) => t.message)).toEqual(['a', 'b', 'd']);
    });

    it('a toast that is already disappearing goes first', () => {
        toast.info('a');
        toast.warning('b');
        dismissToast(toast.warning('c'));
        toast.error('d');

        expect(getToasts().map((t) => t.message)).toEqual(['a', 'b', 'd']);
    });
});

describe('toast action', () => {
    it('runs once and dismisses the toast', async () => {
        const run = vi.fn();
        const id = toast.success('deleted', { action: { icon: 'undo', label: 'Undo', run } });

        await runToastAction(id);
        expect(run).toHaveBeenCalledTimes(1);

        await runToastAction(id);
        expect(run).toHaveBeenCalledTimes(1);
    });
});
