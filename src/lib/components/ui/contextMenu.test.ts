import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ContextMenuList from './ContextMenuList.svelte';
import UnifiedContextMenu from './UnifiedContextMenu.svelte';
import { contextMenuStore, type ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';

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

describe('context menu', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let opened: string[];

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        opened = [];
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function entries(): ContextMenuEntry[] {
        return [
            { id: 'open', label: 'Open', action: () => opened.push('open') },
            { id: 'rename', label: 'Rename', action: () => opened.push('rename') },
            { type: 'divider' },
            { id: 'locked', label: 'Unavailable', disabled: true, action: () => opened.push('no') },
            {
                id: 'sort',
                label: 'Sort',
                submenu: [{ id: 'by-name', label: 'By name', action: () => opened.push('name') }]
            },
            { id: 'mode', label: 'Mosaic', checked: true, action: () => opened.push('mode') },
            {
                id: 'size',
                label: 'Large',
                checked: false,
                radio: true,
                action: () => opened.push('size')
            },
            { id: 'delete', label: 'Delete', danger: true, action: () => opened.push('delete') }
        ];
    }

    function render(props: Record<string, unknown> = {}) {
        instance = mount(ContextMenuList, {
            target,
            props: {
                entries: entries(),
                label: 'File menu',
                onclose: () => {},
                ...props
            }
        });
        flushSync();
    }

    function items(): HTMLButtonElement[] {
        return Array.from(document.querySelectorAll('.context-menu .menu-item'));
    }

    function navigable(): HTMLButtonElement[] {
        return items().filter((item) => !item.disabled);
    }

    function menu(): HTMLElement {
        return document.querySelector('.context-menu') as HTMLElement;
    }

    function press(key: string) {
        menu().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        flushSync();
    }

    it('the list is announced as a menu and has a name', () => {
        render();

        expect(menu().getAttribute('role')).toBe('menu');
        expect(menu().getAttribute('aria-label')).toBe('File menu');
    });

    it('a stateful item is announced as a checkbox, a choice option as a radio, a plain item has no state', () => {
        render();

        const plain = items().find((item) => item.textContent?.includes('Open'));
        const checkbox = items().find((item) => item.textContent?.includes('Mosaic'));
        const radio = items().find((item) => item.textContent?.includes('Large'));
        expect(plain?.getAttribute('role')).toBe('menuitem');
        expect(checkbox?.getAttribute('role')).toBe('menuitemcheckbox');
        expect(checkbox?.getAttribute('aria-checked')).toBe('true');
        expect(radio?.getAttribute('role')).toBe('menuitemradio');
        expect(radio?.getAttribute('aria-checked')).toBe('false');
    });

    it('opens on the first item even when a checked checkbox exists below', async () => {
        render();
        await new Promise((resolve) => requestAnimationFrame(resolve));

        expect(document.activeElement).toBe(navigable()[0]);
    });

    it('an item with a submenu announces its presence and collapsed state', () => {
        render();

        const withSubmenu = items().find((item) => item.textContent?.includes('Sort'));
        expect(withSubmenu?.getAttribute('aria-haspopup')).toBe('menu');
        expect(withSubmenu?.getAttribute('aria-expanded')).toBe('false');
    });

    it('clicking an item runs its action and closes the menu', () => {
        const onclose = vi.fn();
        render({ onclose });

        items()[0].click();
        flushSync();

        expect(opened).toEqual(['open']);
        expect(onclose).toHaveBeenCalled();
    });

    it('a disabled item does not fire', () => {
        render();

        const locked = items().find((item) => item.textContent?.includes('Unavailable'));
        expect(locked?.disabled).toBe(true);
        locked?.click();
        flushSync();

        expect(opened).toEqual([]);
    });

    it('a separator does not count as an item', () => {
        render();

        expect(document.querySelectorAll('.menu-divider')).toHaveLength(1);
        expect(items()).toHaveLength(7);
    });

    it('arrow down moves through items, skipping the separator and disabled ones', () => {
        render({ autofocus: false });

        press('ArrowDown');
        expect(document.activeElement).toBe(navigable()[0]);

        press('ArrowDown');
        expect(document.activeElement).toBe(navigable()[1]);
        expect((document.activeElement as HTMLElement).textContent).toContain('Rename');

        press('ArrowDown');
        expect((document.activeElement as HTMLElement).textContent).toContain('Sort');
    });

    it('list edges wrap around', () => {
        render({ autofocus: false });

        press('ArrowUp');

        const last = navigable()[navigable().length - 1];
        expect(document.activeElement).toBe(last);
    });

    it('Escape closes the menu', () => {
        const onclose = vi.fn();
        render({ onclose });

        press('Escape');

        expect(onclose).toHaveBeenCalled();
    });

    it('arrow right on an item with a submenu opens it', () => {
        render({ autofocus: false });

        // Open, Rename, Sort: the separator and the disabled item are skipped.
        for (let i = 0; i < 3; i++) press('ArrowDown');
        press('ArrowRight');

        expect(document.querySelectorAll('.context-menu')).toHaveLength(2);
    });

    it('clicking an item whose submenu hover already opened does not close it', () => {
        render({ autofocus: false });
        const withSubmenu = items().find((item) => item.textContent?.includes('Sort'));

        withSubmenu?.dispatchEvent(new MouseEvent('mouseenter'));
        flushSync();
        withSubmenu?.click();
        flushSync();

        expect(document.querySelectorAll('.context-menu')).toHaveLength(2);
    });

    /** jsdom does no layout, so the harness sets the height; the menu is placed a frame later. */
    async function placedTop(opener: { top: number; bottom: number }): Promise<string> {
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200);
        render({ x: 10, y: opener.bottom, opener });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushSync();
        vi.restoreAllMocks();
        return menu().style.top;
    }

    it('sits below the button that opened it when there is room below', async () => {
        expect(await placedTop({ top: 40, bottom: 80 })).toBe('80px');
    });

    it('near the bottom edge sits above the button instead of overlapping it', async () => {
        const bottom = window.innerHeight - 10;
        expect(await placedTop({ top: bottom - 40, bottom })).toBe(`${bottom - 40 - 200}px`);
    });
});

describe('pressing outside an open menu', () => {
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

    async function openMenu() {
        instance = mount(UnifiedContextMenu, { target });
        contextMenuStore.open(10, 10, [{ id: 'one', label: 'Item', action: () => {} }], 'test');
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushSync();
        // The outside-click listener is installed on the tick after opening.
        await new Promise((resolve) => setTimeout(resolve, 0));
    }

    // `pointerdown`, not `mousedown`: the designer canvas starts strokes on it.
    it('the left button closes the menu and does not reach what is under it', async () => {
        await openMenu();
        const canvas = document.createElement('div');
        document.body.append(canvas);
        const reached = vi.fn();
        canvas.addEventListener('pointerdown', reached);

        canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        flushSync();

        expect(reached).not.toHaveBeenCalled();
        expect(contextMenuStore.state.visible).toBe(false);
    });

    it('the right button passes through because it opens the menu at a new place', async () => {
        await openMenu();
        const canvas = document.createElement('div');
        document.body.append(canvas);
        const reached = vi.fn();
        canvas.addEventListener('pointerdown', reached);

        canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }));

        expect(reached).toHaveBeenCalled();
    });

    it('scrolling the menu itself does not close it, scrolling the page does', async () => {
        await openMenu();

        document.querySelector('.context-menu')?.dispatchEvent(new Event('scroll'));
        flushSync();
        expect(contextMenuStore.state.visible).toBe(true);

        document.body.dispatchEvent(new Event('scroll'));
        flushSync();
        expect(contextMenuStore.state.visible).toBe(false);
    });
});
