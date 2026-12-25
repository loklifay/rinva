import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import {
    controlOwnsKey,
    focusedPanelElement,
    handleRenameKey,
    startsHandHold
} from './designerKeys';
import KeyContainment from './keyContainment.fixture.svelte';

describe('who owns a key press', () => {
    let root: HTMLDivElement;

    beforeEach(() => {
        root = document.createElement('div');
        document.body.append(root);
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}): boolean {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, ...init });
        target.dispatchEvent(event);
        return controlOwnsKey(event, root);
    }

    function element(tag: string, keys?: string): HTMLElement {
        const node = document.createElement(tag);
        if (keys) node.dataset.designerKeys = keys;
        root.append(node);
        return node;
    }

    it('arrow keys on a panel button belong to it, letters belong to the mode', () => {
        const button = element('button');

        expect(press(button, 'ArrowDown')).toBe(true);
        expect(press(button, 'b')).toBe(false);
    });

    it('claimed keys go to the element', () => {
        const swatch = element('button', 'Delete ContextMenu Shift+F10');

        expect(press(swatch, 'Delete')).toBe(true);
        expect(press(swatch, 'ContextMenu')).toBe(true);
        expect(press(swatch, 'F10', { shiftKey: true })).toBe(true);
        expect(press(swatch, 'F10')).toBe(false);
        expect(press(swatch, 'Backspace')).toBe(false);
    });

    it('a claim applies to descendants as well', () => {
        const row = element('div', 'F2');
        const child = document.createElement('span');
        row.append(child);

        expect(press(child, 'F2')).toBe(true);
    });

    it('Ctrl combinations stay with the mode', () => {
        const swatch = element('button', 'Delete');

        expect(press(swatch, 'Delete', { ctrlKey: true })).toBe(false);
    });

    it('Escape in an input field cancels the input and does not close the mode', () => {
        expect(press(element('input'), 'Escape')).toBe(true);
        expect(press(element('button'), 'Escape')).toBe(false);
    });

    it('on the canvas everything belongs to the mode', () => {
        const canvas = element('div', 'Delete');
        canvas.className = 'designer-canvas-container';

        expect(press(canvas, 'ArrowLeft')).toBe(false);
        expect(press(canvas, 'Delete')).toBe(false);
    });

    it('an element outside the mode takes nothing', () => {
        const outside = document.createElement('button');
        outside.dataset.designerKeys = 'Delete';
        document.body.append(outside);

        expect(press(outside, 'Delete')).toBe(false);
    });

    it('a modal dialog takes everything', () => {
        const dialog = document.createElement('div');
        dialog.setAttribute('aria-modal', 'true');
        const button = document.createElement('button');
        dialog.append(button);
        document.body.append(dialog);

        expect(press(button, 'Escape')).toBe(true);
        expect(press(button, 'z', { ctrlKey: true })).toBe(true);
    });
});

describe('focus on a panel element', () => {
    let root: HTMLDivElement;

    beforeEach(() => {
        root = document.createElement('div');
        document.body.append(root);
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('a panel button holds focus - Escape releases it and does not leave the mode', () => {
        const button = document.createElement('button');
        root.append(button);
        button.focus();

        expect(focusedPanelElement(root)).toBe(button);
    });

    it('focus on the canvas, outside the mode or nowhere - there is nothing to release', () => {
        const canvas = document.createElement('div');
        canvas.className = 'designer-canvas-container';
        const inner = document.createElement('button');
        canvas.append(inner);
        root.append(canvas);
        inner.focus();
        expect(focusedPanelElement(root)).toBeNull();

        const outside = document.createElement('button');
        document.body.append(outside);
        outside.focus();
        expect(focusedPanelElement(root)).toBeNull();

        outside.blur();
        expect(focusedPanelElement(root)).toBeNull();
    });
});

describe('rename field', () => {
    function press(key: string, init: KeyboardEventInit = {}) {
        const actions = { commit: vi.fn(), cancel: vi.fn() };
        const outside = vi.fn();
        const field = document.createElement('input');
        document.body.append(field);
        document.body.addEventListener('keydown', outside);
        field.addEventListener('keydown', (event) => handleRenameKey(event, actions));
        field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
        document.body.removeEventListener('keydown', outside);
        field.remove();
        expect(outside).not.toHaveBeenCalled();
        return {
            commit: actions.commit.mock.calls.length,
            cancel: actions.cancel.mock.calls.length
        };
    }

    it('Enter commits, Escape cancels, and no key leaves the field', () => {
        expect(press('Enter')).toEqual({ commit: 1, cancel: 0 });
        expect(press('Escape')).toEqual({ commit: 0, cancel: 1 });
        expect(press('b')).toEqual({ commit: 0, cancel: 0 });
    });

    it('keys of unfinished IME input neither commit nor cancel', () => {
        expect(press('Enter', { isComposing: true })).toEqual({ commit: 0, cancel: 0 });
        expect(press('Escape', { isComposing: true })).toEqual({ commit: 0, cancel: 0 });
    });
});

describe('space is the hand tool', () => {
    function space(init: KeyboardEventInit = {}): KeyboardEvent {
        return new KeyboardEvent('keydown', { key: ' ', code: 'Space', ...init });
    }

    it('with Ctrl and Alt space stays a shortcut', () => {
        expect(startsHandHold(space(), false)).toBe(true);
        expect(startsHandHold(space({ ctrlKey: true }), false)).toBe(false);
        expect(startsHandHold(space({ altKey: true }), false)).toBe(false);
    });

    // Releasing Alt closes a free-lasso polyline, so the hand tool must work while Alt is held.
    it('Alt held by a tool gesture does not cancel the hand tool', () => {
        expect(startsHandHold(space({ altKey: true }), true)).toBe(true);
        expect(startsHandHold(space({ altKey: true, ctrlKey: true }), true)).toBe(false);
    });
});

describe('mode root', () => {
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

    // Svelte dispatches `onkeydown` at the app root; stopping bubbling earlier breaks panel keys.
    it('a key press reaches the handler inside the mode but does not leak outside', () => {
        const onkey = vi.fn();
        const outside = vi.fn();
        instance = mount(KeyContainment, { target, props: { onkey } });
        flushSync();
        document.addEventListener('keydown', outside);

        const control = document.querySelector('.control') as HTMLElement;
        control.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        document.removeEventListener('keydown', outside);

        expect(onkey).toHaveBeenCalledWith('ArrowDown');
        expect(outside).not.toHaveBeenCalled();
    });
});
