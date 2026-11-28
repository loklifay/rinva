import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import Fixture from './menuSelectModal.fixture.svelte';
import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';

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

describe('list in a modal window', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        contextMenuStore.close();
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function frame(): Promise<void> {
        return new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }

    async function render(onchange = vi.fn(), onclose = vi.fn()) {
        instance = mount(Fixture, { target, props: { onchange, onclose } });
        flushSync();
        await tick();
        return { onchange, onclose };
    }

    function toggle(): HTMLButtonElement {
        return document.querySelector('.menu-select') as HTMLButtonElement;
    }

    function menu(): HTMLElement | null {
        return document.querySelector('.context-menu');
    }

    /** The menu appears one frame later and focus moves to the first item one frame after that. */
    async function openList() {
        toggle().focus();
        toggle().click();
        await frame();
        flushSync();
        await frame();
        flushSync();
    }

    function press(element: Element, key: string) {
        element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        flushSync();
    }

    // Inside the dialog the menu would be clipped by its scroll area and caught by the focus trap.
    it('opens outside the window and the keyboard walks through its items', async () => {
        await render();

        await openList();

        const list = menu();
        expect(list).not.toBeNull();
        expect(list?.closest('.modal-backdrop')).toBeNull();
        expect(document.activeElement?.textContent).toContain('Normal');
        press(list as HTMLElement, 'ArrowDown');
        expect(document.activeElement?.textContent).toContain('Multiply');
    });

    it('a section is separated by a divider that the keyboard steps over', async () => {
        await render();
        await openList();

        const entries = Array.from((menu() as HTMLElement).children).map((entry) =>
            entry.getAttribute('role')
        );
        expect(entries).toEqual(['menuitemradio', 'separator', 'menuitemradio', 'menuitemradio']);
        press(menu() as HTMLElement, 'ArrowDown');
        expect(document.activeElement?.textContent).toContain('Multiply');
    });

    it('the choice is applied, the menu closes and focus returns to the list button', async () => {
        const { onchange, onclose } = await render();
        await openList();
        press(menu() as HTMLElement, 'ArrowDown');

        (document.activeElement as HTMLElement).click();
        flushSync();

        expect(onchange).toHaveBeenCalledWith('multiply');
        expect(menu()).toBeNull();
        expect(document.activeElement).toBe(toggle());
        expect(toggle().getAttribute('aria-label')).toBe('Blend mode: Multiply');
        expect(onclose).not.toHaveBeenCalled();
    });

    it('the list opens on the selected item, not the first one', async () => {
        await render();
        await openList();
        press(menu() as HTMLElement, 'ArrowDown');
        (document.activeElement as HTMLElement).click();
        flushSync();

        await openList();

        expect(document.activeElement?.textContent).toContain('Multiply');
    });

    it('Escape closes the menu first and the window only on the next press', async () => {
        const { onclose } = await render();
        await openList();

        press(document.activeElement as HTMLElement, 'Escape');

        expect(menu()).toBeNull();
        expect(onclose).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(toggle());

        press(toggle(), 'Escape');

        expect(onclose).toHaveBeenCalled();
    });

    // The menu sits outside the dialog, so Tab from an item would move focus behind the backdrop.
    it('Tab closes the menu and keeps focus in the window', async () => {
        await render();
        await openList();

        press(document.activeElement as HTMLElement, 'Tab');

        expect(menu()).toBeNull();
        expect(document.activeElement).toBe(toggle());
    });

    it('clicking the backdrop while the menu is open closes only the menu', async () => {
        const { onclose } = await render();
        await openList();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const backdrop = document.querySelector('.modal-backdrop') as HTMLElement;

        backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
        flushSync();

        expect(menu()).toBeNull();
        expect(onclose).not.toHaveBeenCalled();
    });
});
