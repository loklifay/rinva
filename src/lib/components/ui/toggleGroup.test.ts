import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { insertByDomOrder, nextEnabledIndex } from './toggleGroup';
import Fixture from './toggleGroup.fixture.svelte';

// The selected option backing is remeasured by ResizeObserver, which jsdom lacks.
vi.hoisted(() => {
    class InertObserver {
        observe() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
});

const ALL_ENABLED = [true, true, true];

describe('option navigation', () => {
    it('arrow keys move to the neighbouring option', () => {
        expect(nextEnabledIndex('ArrowRight', 0, ALL_ENABLED)).toBe(1);
        expect(nextEnabledIndex('ArrowDown', 0, ALL_ENABLED)).toBe(1);
        expect(nextEnabledIndex('ArrowLeft', 1, ALL_ENABLED)).toBe(0);
        expect(nextEnabledIndex('ArrowUp', 1, ALL_ENABLED)).toBe(0);
    });

    it('group edges wrap around', () => {
        expect(nextEnabledIndex('ArrowRight', 2, ALL_ENABLED)).toBe(0);
        expect(nextEnabledIndex('ArrowLeft', 0, ALL_ENABLED)).toBe(2);
    });

    it('Home and End jump to the edges', () => {
        expect(nextEnabledIndex('Home', 1, ALL_ENABLED)).toBe(0);
        expect(nextEnabledIndex('End', 1, ALL_ENABLED)).toBe(2);
    });

    it('disabled options are skipped', () => {
        expect(nextEnabledIndex('ArrowRight', 0, [true, false, true])).toBe(2);
        expect(nextEnabledIndex('End', 0, [true, true, false])).toBe(1);
    });

    // Focus sits on an option that was disabled after Tab had already reached it.
    it('from a disabled option leads to the first available one', () => {
        expect(nextEnabledIndex('ArrowRight', 1, [true, false, true])).toBe(2);
    });

    it('leads nowhere without any available option', () => {
        expect(nextEnabledIndex('ArrowRight', 0, [false, false])).toBeNull();
    });

    it('a non-navigation key is ignored by the group', () => {
        expect(nextEnabledIndex('a', 0, ALL_ENABLED)).toBeNull();
        expect(nextEnabledIndex('Enter', 0, ALL_ENABLED)).toBeNull();
    });
});

describe('option order', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    function makeButtons(): HTMLButtonElement[] {
        const group = document.createElement('div');
        const items = [0, 1, 2].map(() => document.createElement('button'));
        group.append(...items);
        document.body.append(group);
        return items;
    }

    it('an option takes its markup position rather than going to the end', () => {
        const [first, second, third] = makeButtons();

        let list = insertByDomOrder([], { el: first, value: 'a' });
        list = insertByDomOrder(list, { el: third, value: 'c' });
        list = insertByDomOrder(list, { el: second, value: 'b' });

        expect(list.map((entry) => entry.value)).toEqual(['a', 'b', 'c']);
    });

    it('the source list is not mutated', () => {
        const [first, second] = makeButtons();
        const list = [{ el: first, value: 'a' }];

        insertByDomOrder(list, { el: second, value: 'b' });

        expect(list).toHaveLength(1);
    });
});

describe('option group', () => {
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
        instance = mount(Fixture, { target, props: { value: 'second', ...props } });
        flushSync();
        return Array.from(target.querySelectorAll('button'));
    }

    it('marks up the group and the selected option', () => {
        const items = render();

        expect(target.querySelector('[role="radiogroup"]')?.getAttribute('aria-label')).toBe(
            'Test group'
        );
        expect(items.map((b) => b.getAttribute('role'))).toEqual(['radio', 'radio', 'radio']);
        expect(items.map((b) => b.getAttribute('aria-checked'))).toEqual([
            'false',
            'true',
            'false'
        ]);
    });

    it('a prominent toggle carries the backing under text labels too', () => {
        render({ prominent: true });
        const group = target.querySelector('[role="radiogroup"]') as HTMLElement;

        expect(group.classList).toContain('prominent');
        expect(group.querySelector('.toggle-indicator')).not.toBeNull();
    });

    it('Tab enters the group once, on the selected option', () => {
        const items = render();

        expect(items.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    });

    it('without a selected option the first one admits Tab', () => {
        const items = render({ value: 'missing' });

        expect(items.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    });

    it('a click selects the option', () => {
        const items = render();
        items[2].click();
        flushSync();

        expect(items.map((b) => b.getAttribute('aria-checked'))).toEqual([
            'false',
            'false',
            'true'
        ]);
        expect(items.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    });

    it('an arrow key moves focus and changes the selection', () => {
        const items = render();
        items[1].focus();

        items[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        flushSync();

        expect(document.activeElement).toBe(items[2]);
        expect(items[2].getAttribute('aria-checked')).toBe('true');
    });

    it('a group of text labels has no selected-option backing', () => {
        render();

        expect(target.querySelector('.toggle-indicator')).toBeNull();
    });

    it('with textIndicator the backing is also placed under a label', () => {
        render({ textIndicator: true });

        expect(target.querySelector('.toggle-indicator')).not.toBeNull();
    });

    it('disabled options are skipped during navigation', () => {
        const items = render({ disabled: ['third'] });
        items[1].focus();

        items[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        flushSync();

        expect(document.activeElement).toBe(items[0]);
    });

    function hideOption(option: string): HTMLButtonElement[] {
        (instance as { hide(value: string): void } | undefined)?.hide(option);
        flushSync();
        return Array.from(target.querySelectorAll('button'));
    }

    it('a removed option does not take the fallback Tab stop', () => {
        render({ value: 'missing' });

        const rest = hideOption('first');

        expect(rest.map((b) => b.tabIndex)).toEqual([0, -1]);
    });

    it('an arrow key does not move focus to a removed option', () => {
        render();

        const rest = hideOption('first');
        rest[0].focus();
        rest[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        flushSync();

        expect(document.activeElement).toBe(rest[1]);
    });
});
