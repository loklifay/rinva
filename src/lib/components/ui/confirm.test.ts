import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import ConfirmHost from './ConfirmHost.svelte';
import { confirm, confirmStore, type ConfirmOptions } from '#lib/stores/confirm.svelte.js';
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

const QUESTION = {
    title: 'Delete?',
    message: 'Files will go to the recycle bin',
    confirmLabel: 'Delete'
};

describe('confirmation window', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        instance = mount(ConfirmHost, { target });
        flushSync();
    });

    afterEach(() => {
        while (confirmStore.current) confirmStore.settle(false);
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function footerButton(label: string): HTMLButtonElement {
        const button = Array.from(
            document.querySelectorAll<HTMLButtonElement>('.modal-footer button')
        ).find((candidate) => candidate.textContent?.trim() === label);
        if (!button) throw new Error(`button "${label}" is not in the window footer`);
        return button;
    }

    function ask(question: ConfirmOptions = QUESTION) {
        const answer = confirm(question);
        flushSync();
        return answer;
    }

    it('shows the question with a title, text and its own button', () => {
        void ask();

        expect(document.querySelector('.modal-title')?.textContent).toBe('Delete?');
        expect(document.querySelector('.confirm-message')?.textContent).toBe(
            'Files will go to the recycle bin'
        );
        expect(footerButton('Delete').classList).toContain('btn-danger');
    });

    it('the header carries a question icon coloured by its danger level', () => {
        void ask();
        expect(document.querySelector('.modal-icon')?.classList).toContain('tone-danger');
        confirmStore.settle(false);
        flushSync();

        void ask({ ...QUESTION, variant: 'primary', icon: 'delete' });
        expect(document.querySelector('.modal-icon')?.classList).toContain('tone-neutral');
    });

    it('the confirm button answers "yes" and closes the window', async () => {
        const answer = ask();

        footerButton('Delete').click();
        flushSync();

        await expect(answer).resolves.toBe(true);
        expect(document.querySelector('.modal-backdrop')).toBeNull();
    });

    it('cancel answers "no"', async () => {
        const answer = ask();

        footerButton('common.cancel').click();
        flushSync();

        await expect(answer).resolves.toBe(false);
    });

    it('Escape answers "no"', async () => {
        const answer = ask();

        document
            .querySelector('.modal-backdrop')
            ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        flushSync();

        await expect(answer).resolves.toBe(false);
    });

    it('while the window is open the viewer hotkeys are silent', async () => {
        const answer = ask();
        expect(overlayStore.anyOpen).toBe(true);

        footerButton('common.cancel').click();
        flushSync();
        await answer;

        expect(overlayStore.anyOpen).toBe(false);
    });

    it('focus lands on the confirm button instead of the close button', async () => {
        void ask();
        await tick();

        expect(document.activeElement).toBe(footerButton('Delete'));
    });

    it('questions are asked one after another', async () => {
        const first = ask();
        const second = ask({ ...QUESTION, title: 'Reset?', confirmLabel: 'Reset' });

        expect(document.querySelector('.modal-title')?.textContent).toBe('Delete?');
        footerButton('common.cancel').click();
        flushSync();
        await expect(first).resolves.toBe(false);

        expect(document.querySelector('.modal-title')?.textContent).toBe('Reset?');
        footerButton('Reset').click();
        flushSync();
        await expect(second).resolves.toBe(true);
    });
});
