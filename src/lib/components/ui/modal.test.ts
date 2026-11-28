import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import Fixture from './modal.fixture.svelte';
import LayerFixture from './modalLayer.fixture.svelte';
import { overlayStore } from '#lib/stores/overlay.svelte.js';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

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

describe('modal window', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render(props: Record<string, unknown> = {}) {
        instance = mount(Fixture, { target, props });
        flushSync();
    }

    function backdrop(): HTMLElement {
        return document.querySelector('.modal-backdrop') as HTMLElement;
    }

    function press(key: string) {
        backdrop().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        flushSync();
    }

    /** Press on `pressed`, release on the backdrop; the click goes to the backdrop. */
    function clickFrom(pressed: HTMLElement) {
        pressed.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        backdrop().click();
        flushSync();
    }

    it('announces itself as a dialog and takes its name from the title', () => {
        render();

        const dialog = backdrop();
        expect(dialog.getAttribute('role')).toBe('dialog');
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        const title = document.querySelector('.modal-title') as HTMLElement;
        expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
        expect(title.textContent).toBe('Settings');
    });

    it('the header icon precedes the title and is hidden from screen readers', () => {
        render({ icon: 'save', tone: 'warning' });

        const icon = document.querySelector('.modal-header .modal-icon') as HTMLElement;
        expect(icon.classList).toContain('tone-warning');
        expect(icon.nextElementSibling?.classList).toContain('modal-title');
        expect(icon.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
        expect(backdrop().getAttribute('aria-labelledby')).toBe(icon.nextElementSibling?.id);
    });

    it('without an icon the header carries only the title and the close button', () => {
        render();

        expect(document.querySelector('.modal-icon')).toBeNull();
    });

    it('a closed window is not rendered at all', () => {
        render({ open: false });

        expect(backdrop()).toBeNull();
    });

    it('Escape closes the window', () => {
        const onclose = vi.fn();
        render({ onclose });

        press('Escape');

        expect(onclose).toHaveBeenCalled();
    });

    it('a click outside the window closes it', () => {
        const onclose = vi.fn();
        render({ onclose });

        clickFrom(backdrop());

        expect(onclose).toHaveBeenCalled();
    });

    it('a press inside the window released outside it does not close the window', () => {
        const onclose = vi.fn();
        render({ onclose });

        clickFrom(document.querySelector('.modal') as HTMLElement);

        expect(onclose).not.toHaveBeenCalled();
    });

    it('a click outside a window with swatches goes through to them and does not close the window', () => {
        const onclose = vi.fn();
        const pickThrough = vi.fn();
        render({ onclose, pickThrough });

        clickFrom(backdrop());
        clickFrom(document.querySelector('.modal') as HTMLElement);

        expect(pickThrough).toHaveBeenCalledTimes(1);
        expect(onclose).not.toHaveBeenCalled();
        expect(backdrop().getAttribute('aria-modal')).toBe('true');
        press('Escape');
        expect(onclose).toHaveBeenCalled();
    });

    it('a click inside the window does not close it', () => {
        const onclose = vi.fn();
        render({ onclose });

        (document.querySelector('.modal') as HTMLElement).click();
        flushSync();

        expect(onclose).not.toHaveBeenCalled();
    });

    it('Escape first collapses the panel beside the window, then closes the window', () => {
        const onclose = vi.fn();
        render({ onclose, withAside: true, asideOpen: true });
        const aside = document.querySelector('.modal-aside') as HTMLElement;
        expect(aside.inert).toBe(false);

        press('Escape');
        expect(onclose).not.toHaveBeenCalled();
        expect(aside.inert).toBe(true);

        press('Escape');
        expect(onclose).toHaveBeenCalled();
    });

    it('a click on the panel beside the window does not close the window', () => {
        const onclose = vi.fn();
        render({ onclose, withAside: true, asideOpen: true });

        clickFrom(document.querySelector('.modal-aside-panel button') as HTMLElement);

        expect(onclose).not.toHaveBeenCalled();
    });

    it('collapsing a panel that holds focus keeps focus in the window', () => {
        render({ withAside: true, asideOpen: true });
        (document.querySelector('.modal-aside-panel button') as HTMLButtonElement).focus();

        press('Escape');

        expect(backdrop().contains(document.activeElement)).toBe(true);
        expect(document.querySelector('.modal-aside')?.contains(document.activeElement)).toBe(
            false
        );
    });

    it('while busy the window closes neither by key nor by an outside click', () => {
        const onclose = vi.fn();
        render({ busy: true, busyLabel: 'Scan in progress', onclose });

        press('Escape');
        clickFrom(backdrop());

        expect(onclose).not.toHaveBeenCalled();
        expect((document.querySelector('.modal-header button') as HTMLButtonElement).disabled).toBe(
            true
        );
    });

    it('the overlay captures input immediately but becomes visible only after half a second', () => {
        vi.useFakeTimers();
        try {
            render({ busy: true, busyLabel: 'Scan in progress' });

            const shield = document.querySelector('.modal-busy') as HTMLElement;
            expect(shield).not.toBeNull();
            expect(shield.classList.contains('revealed')).toBe(false);

            vi.advanceTimersByTime(500);
            flushSync();
            expect(shield.classList.contains('revealed')).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('without a known fraction the overlay shows a spinner instead of a progress bar', () => {
        render({ busy: true, busyLabel: 'Scan in progress' });

        expect(document.querySelector('.modal-busy-spinner')).not.toBeNull();
        expect(document.querySelector('[role="progressbar"]')).toBeNull();
    });

    it('a known fraction is shown as a progress bar with a declared value', () => {
        render({ busy: true, busyLabel: 'Scan in progress', busyProgress: 0.42 });

        const bar = document.querySelector('[role="progressbar"]') as HTMLElement;
        expect(bar.getAttribute('aria-valuenow')).toBe('42');
    });

    it('the overlay is announced aloud', () => {
        render({ busy: true, busyLabel: 'Scan in progress' });

        const status = document.querySelector('.modal-busy') as HTMLElement;
        expect(status.getAttribute('role')).toBe('status');
        expect(status.getAttribute('aria-live')).toBe('polite');
    });

    it('a layer opened on top does not move focus to the lower window close button', async () => {
        overlayStore.set('fixture', true);
        instance = mount(LayerFixture, { target });
        flushSync();
        await tick();

        const outside = document.createElement('button');
        document.body.append(outside);
        outside.focus();
        overlayStore.set('confirm', true);
        flushSync();
        await tick();

        expect(document.activeElement).toBe(outside);
        overlayStore.set('confirm', false);
        overlayStore.set('fixture', false);
    });

    it('the footer is rendered below the content', () => {
        render();

        expect((document.querySelector('.modal-footer') as HTMLElement).textContent).toContain(
            'Done'
        );
    });
});
