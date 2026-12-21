import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initialFocus, trapTab } from './focusTrap';

describe('focus trap', () => {
    let scope: HTMLDivElement;

    beforeEach(() => {
        scope = document.createElement('div');
        scope.tabIndex = -1;
        document.body.append(scope);
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    function button(): HTMLButtonElement {
        const node = document.createElement('button');
        scope.append(node);
        return node;
    }

    function tab(shiftKey = false): KeyboardEvent {
        const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true });
        trapTab(event, scope, scope);
        return event;
    }

    it('Tab from the last element goes to the first', () => {
        const first = button();
        const last = button();
        last.focus();

        expect(tab().defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(first);
    });

    it('Shift+Tab from the first element goes to the last', () => {
        const first = button();
        const last = button();
        first.focus();

        expect(tab(true).defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(last);
    });

    it('inside the window Tab takes its default course', () => {
        const first = button();
        button();
        first.focus();

        expect(tab().defaultPrevented).toBe(false);
    });

    it('Tab from the last element wraps past an inert panel', () => {
        const first = button();
        const last = button();
        const panel = document.createElement('div');
        panel.setAttribute('inert', '');
        panel.append(document.createElement('button'));
        scope.append(panel);
        last.focus();

        expect(tab().defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(first);
    });

    it('Tab from the root enters at the first element and Shift+Tab at the last', () => {
        const first = button();
        button();
        const last = button();

        scope.focus();
        expect(tab().defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(first);

        scope.focus();
        expect(tab(true).defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(last);
    });

    it('wraps past elements Tab cannot reach', () => {
        const first = button();
        const last = button();
        button().tabIndex = -1;
        button().disabled = true;
        const hidden = button();
        hidden.checkVisibility = () => false;

        first.focus();
        expect(tab(true).defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(last);
        expect(tab().defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(first);
    });

    it('without elements focus stays on the fallback', () => {
        expect(tab().defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(scope);
    });

    it('on open prefers the marked element over the first one', () => {
        button();
        const marked = button();
        marked.dataset.autofocus = '';

        expect(initialFocus(scope)).toBe(marked);
    });
});
