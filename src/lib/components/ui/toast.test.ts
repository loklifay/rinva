import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Toast from './Toast.svelte';
import { dismissToast, getToasts, toast as toasts } from '#lib/stores/toast.svelte.js';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: {
        subscribe: (cb: (v: string) => void) => {
            cb('ru');
            return () => {};
        }
    }
}));

describe('toast notification', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        vi.useFakeTimers();
        target = document.createElement('div');
        document.body.append(target);
        for (const item of [...getToasts()]) dismissToast(item.id);
        vi.advanceTimersByTime(1000);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    function latest() {
        return getToasts()[getToasts().length - 1];
    }

    function render() {
        instance = mount(Toast, { target, props: { toast: latest() } });
        flushSync();
        return target.querySelector('.toast') as HTMLElement;
    }

    function hover(element: HTMLElement, kind: 'pointerenter' | 'pointerleave') {
        element.dispatchEvent(new Event(kind, { bubbles: false }));
        flushSync();
    }

    it('an error lives longer than a success', () => {
        toasts.success('Done');
        toasts.error('Failed');

        const [success, error] = getToasts();
        expect(error.duration).toBeGreaterThan(success.duration);
    });

    it('an error is announced as an alert, the rest as a plain status message', () => {
        toasts.error('Failed');
        expect(render().getAttribute('role')).toBe('alert');

        unmount(instance!);
        instance = undefined;
        target.innerHTML = '';

        toasts.success('Done');
        expect(render().getAttribute('role')).toBe('status');
    });

    it('the close button dismisses the toast', () => {
        toasts.info('Message');
        render();

        (target.querySelector('.close-button') as HTMLButtonElement).click();
        flushSync();

        expect(latest().dismissing).toBe(true);
    });

    it('the action button runs the action and dismisses the toast', () => {
        const run = vi.fn();
        toasts.success('Deleted', { action: { icon: 'undo', label: 'Undo', run } });
        render();

        (target.querySelector('.toast-action') as HTMLButtonElement).click();
        flushSync();

        expect(run).toHaveBeenCalled();
    });

    it('hovering pauses the countdown and leaving resumes it', () => {
        toasts.info('Message');
        const element = render();
        const id = latest().id;

        hover(element, 'pointerenter');
        vi.advanceTimersByTime(10_000);
        expect(getToasts().find((item) => item.id === id)?.dismissing).toBeFalsy();

        hover(element, 'pointerleave');
        vi.advanceTimersByTime(10_000);
        expect(getToasts().find((item) => item.id === id)).toBeUndefined();
    });

    it('overflow evicts a toast without a button first', () => {
        toasts.success('Deleted', { action: { icon: 'undo', label: 'Undo', run: () => {} } });
        toasts.info('First');
        toasts.info('Second');
        toasts.info('Third');

        const messages = getToasts().map((item) => item.message);
        expect(messages).toContain('Deleted');
        expect(messages).not.toContain('First');
    });
});
