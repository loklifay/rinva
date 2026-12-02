import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './tagInput.fixture.svelte';

describe('multi-value field', () => {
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
        return target.querySelector('input') as HTMLInputElement;
    }

    function tags(): string[] {
        return Array.from(target.querySelectorAll('.tag-text')).map(
            (node) => node.textContent ?? ''
        );
    }

    function type(input: HTMLInputElement, text: string) {
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
    }

    function press(input: HTMLInputElement, key: string) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        flushSync();
    }

    it('shows the given values as chips', () => {
        render();

        expect(tags()).toEqual(['sea', 'sunset']);
    });

    it('Enter adds the typed text and clears the field', () => {
        const input = render();

        type(input, 'forest');
        press(input, 'Enter');

        expect(tags()).toEqual(['sea', 'sunset', 'forest']);
        expect(input.value).toBe('');
    });

    it('a comma inside a pasted string separates values', () => {
        const input = render();

        type(input, 'forest, field,  ');
        press(input, 'Enter');

        expect(tags()).toEqual(['sea', 'sunset', 'forest', 'field']);
    });

    it('a repeat of an existing value is not added', () => {
        const input = render();

        type(input, 'sea');
        press(input, 'Enter');

        expect(tags()).toEqual(['sea', 'sunset']);
    });

    it('clicking the remove button removes its own value', () => {
        render();

        const remove = target.querySelectorAll('.tag-remove')[0] as HTMLButtonElement;
        remove.click();
        flushSync();

        expect(tags()).toEqual(['sunset']);
    });

    it('Backspace on an empty field removes the last value', () => {
        const input = render();

        press(input, 'Backspace');

        expect(tags()).toEqual(['sea']);
    });

    it('Backspace while typing leaves the values alone', () => {
        const input = render();

        type(input, 'fo');
        press(input, 'Backspace');

        expect(tags()).toEqual(['sea', 'sunset']);
    });

    it('losing focus adds the typed text so a click elsewhere does not discard it', () => {
        const input = render();

        type(input, 'forest');
        input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        flushSync();

        expect(tags()).toEqual(['sea', 'sunset', 'forest']);
    });

    it('chips are announced as a list and the remove button has an accessible name', () => {
        render({ label: 'Search keywords' });

        const list = target.querySelector('ul');
        const labelIds = (list?.getAttribute('aria-labelledby') ?? '').split(/\s+/);
        expect(labelIds.map((id) => document.getElementById(id)?.textContent)).toEqual([
            'Search keywords'
        ]);
        const remove = target.querySelectorAll('.tag-remove')[0];
        expect(remove.getAttribute('aria-label')).toBe('Search keywords: sea');
    });

    function suggestions(): string[] {
        return Array.from(target.querySelectorAll('[role="option"]')).map(
            (node) => node.textContent?.trim() ?? ''
        );
    }

    it('suggests dictionary words except the already selected ones', () => {
        const input = render({ suggestions: ['seaside', 'sea', 'forest', 'deepsea'] });

        type(input, 'sea');

        expect(suggestions()).toEqual(['seaside', 'deepsea']);
        expect(input.getAttribute('aria-expanded')).toBe('true');
    });

    it('an arrow key and Enter pick the suggestion instead of the typed fragment', () => {
        const input = render({ suggestions: ['woodland', 'woodsman'] });

        type(input, 'woo');
        press(input, 'ArrowDown');
        press(input, 'ArrowDown');
        expect(input.getAttribute('aria-activedescendant')).toMatch(/suggestion-1$/);
        press(input, 'Enter');

        expect(tags()).toEqual(['sea', 'sunset', 'woodsman']);
        expect(input.value).toBe('');
    });

    it('Escape hides the suggestions and does not propagate outward', () => {
        const input = render({ suggestions: ['woodland'] });
        const outer = vi.fn();
        document.addEventListener('keydown', outer);

        type(input, 'woo');
        press(input, 'Escape');
        document.removeEventListener('keydown', outer);

        expect(suggestions()).toEqual([]);
        expect(input.value).toBe('woo');
        expect(outer).not.toHaveBeenCalled();
    });

    it('a "partial" value differs from a common one and becomes common on click', () => {
        render({ partial: ['vacation'] });

        expect(target.querySelector('.tag.partial .tag-text')?.textContent).toBe('vacation');
        (target.querySelector('.tag-promote') as HTMLButtonElement).click();
        flushSync();

        expect(tags()).toEqual(['sea', 'sunset', 'vacation']);
        expect(target.querySelector('.tag.partial')).toBeNull();
    });

    it('a typed "partial" value becomes common', () => {
        const input = render({ partial: ['vacation'] });

        type(input, 'vacation');
        press(input, 'Enter');

        expect(tags()).toEqual(['sea', 'sunset', 'vacation']);
        expect(target.querySelector('.tag.partial')).toBeNull();
    });

    it('a disabled field allows neither typing nor removing', () => {
        const input = render({ disabled: true });

        expect(input.disabled).toBe(true);
        expect(
            Array.from(target.querySelectorAll('.tag-remove')).every(
                (node) => (node as HTMLButtonElement).disabled
            )
        ).toBe(true);
    });
});
