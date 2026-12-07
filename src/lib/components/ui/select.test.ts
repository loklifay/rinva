import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './select.fixture.svelte';

describe('dropdown list', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        // jsdom lacks `scrollIntoView`, which the list calls for the option under the cursor.
        Element.prototype.scrollIntoView = vi.fn();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render(props: Record<string, unknown> = {}) {
        instance = mount(Fixture, { target, props: { value: 'en', ...props } });
        flushSync();
        return target.querySelector('button') as HTMLButtonElement;
    }

    function options(): HTMLElement[] {
        return Array.from(target.querySelectorAll('[role="option"]'));
    }

    function press(trigger: HTMLElement, key: string, init: KeyboardEventInit = {}) {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
        flushSync();
    }

    it('a closed list announces itself and shows the selected value', () => {
        const trigger = render();

        expect(trigger.getAttribute('role')).toBe('combobox');
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(trigger.getAttribute('aria-label')).toBe('Language');
        expect(trigger.textContent?.trim()).toBe('English');
        expect(options()).toHaveLength(0);
    });

    it('an open list marks up the options and the current one', () => {
        const trigger = render();
        trigger.click();
        flushSync();

        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(options().map((option) => option.getAttribute('aria-selected'))).toEqual([
            'false',
            'true',
            'false'
        ]);
        // The keyboard cursor lands on the selected option, not the first.
        expect(trigger.getAttribute('aria-activedescendant')).toBe(options()[1].id);
    });

    it('arrow down opens the list and moves through the options', () => {
        const trigger = render();

        press(trigger, 'ArrowDown');
        expect(trigger.getAttribute('aria-expanded')).toBe('true');

        press(trigger, 'ArrowDown');
        expect(trigger.getAttribute('aria-activedescendant')).toBe(options()[2].id);
    });

    it('list edges wrap around', () => {
        const trigger = render({ value: 'system' });

        press(trigger, 'ArrowUp');
        press(trigger, 'ArrowUp');

        expect(trigger.getAttribute('aria-activedescendant')).toBe(options()[2].id);
    });

    it('Enter selects the option under the cursor and closes the list', () => {
        const changes: string[] = [];
        const trigger = render({ onchange: (next: string) => changes.push(next) });

        press(trigger, 'ArrowDown');
        press(trigger, 'ArrowDown');
        press(trigger, 'Enter');

        expect(changes).toEqual(['ru']);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(trigger.textContent?.trim()).toBe('Russian');
    });

    it('Escape closes the list without changing the selection', () => {
        const changes: string[] = [];
        const trigger = render({ onchange: (next: string) => changes.push(next) });

        press(trigger, 'ArrowDown');
        press(trigger, 'ArrowDown');
        press(trigger, 'Escape');

        expect(changes).toEqual([]);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(trigger);
    });

    it('typing a letter moves to the option whose label starts with it', () => {
        const trigger = render();

        press(trigger, 'ArrowDown');
        press(trigger, 'r');

        expect(trigger.getAttribute('aria-activedescendant')).toBe(options()[2].id);
    });

    it('a letter typed on a closed list selects the matching option', () => {
        const changes: string[] = [];
        const trigger = render({ onchange: (next: string) => changes.push(next) });

        press(trigger, 'r');

        expect(changes).toEqual(['ru']);
    });

    it('shortcuts and unfinished IME input do not search the options', () => {
        const changes: string[] = [];
        const trigger = render({ onchange: (next: string) => changes.push(next) });

        press(trigger, 'r', { ctrlKey: true });
        press(trigger, 's', { altKey: true });
        press(trigger, 'r', { metaKey: true });
        press(trigger, 'r', { isComposing: true });

        expect(changes).toEqual([]);
        expect(trigger.textContent?.trim()).toBe('English');
    });

    it('a disabled option is skipped and cannot be selected', () => {
        const changes: string[] = [];
        const trigger = render({
            value: 'system',
            options: [
                { value: 'system', label: 'System' },
                { value: 'en', label: 'English', disabled: true },
                { value: 'ru', label: 'Russian' }
            ],
            onchange: (next: string) => changes.push(next)
        });

        press(trigger, 'ArrowDown');
        press(trigger, 'ArrowDown');
        expect(trigger.getAttribute('aria-activedescendant')).toBe(options()[2].id);

        options()[1].dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        flushSync();
        expect(changes).toEqual([]);
    });

    it('the line between sections is not an option and does not catch the keyboard cursor', () => {
        const trigger = render({
            value: 'system',
            options: [
                { value: 'system', label: 'System' },
                { value: 'en', label: 'English', sectionStart: true },
                { value: 'ru', label: 'Russian' }
            ]
        });

        press(trigger, 'ArrowDown');
        const list = target.querySelector('[role="listbox"]') as HTMLElement;
        expect(Array.from(list.children).map((item) => item.getAttribute('role'))).toEqual([
            'option',
            'none',
            'option',
            'option'
        ]);

        press(trigger, 'ArrowDown');
        expect(trigger.getAttribute('aria-activedescendant')).toBe(options()[1].id);
    });

    it('a click on an option selects it', () => {
        const changes: string[] = [];
        const trigger = render({ onchange: (next: string) => changes.push(next) });
        trigger.click();
        flushSync();

        options()[0].click();
        flushSync();

        expect(changes).toEqual(['system']);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    it('releasing a secondary button over an option leaves the selection alone', () => {
        const changes: string[] = [];
        const trigger = render({ onchange: (next: string) => changes.push(next) });
        trigger.click();
        flushSync();

        options()[0].dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 2 }));
        options()[0].dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 2 }));
        flushSync();

        expect(changes).toEqual([]);
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });

    it('pressing on the list keeps focus on the combobox', () => {
        const trigger = render();
        trigger.click();
        flushSync();
        trigger.focus();

        const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
        options()[2].dispatchEvent(press);

        expect(press.defaultPrevented).toBe(true);
    });
});
