import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FileTransferHost from './FileTransferHost.svelte';
import { askConflict, conflictStore, type ConflictQuestion } from '#lib/stores/conflict.svelte.js';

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

vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: (path: string) => path,
    invoke: (command: string) => {
        if (command === 'entries_for_paths') return Promise.resolve([]);
        return Promise.reject(new Error(`${command} is not needed in these tests`));
    }
}));

const QUESTION: ConflictQuestion = {
    source: 'C:\\src\\photo.jpg',
    target: 'D:\\dst\\photo.jpg',
    operation: 'copy',
    suggestedName: 'photo (2).jpg',
    batch: true
};

describe('name conflict window', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        instance = mount(FileTransferHost, { target });
        flushSync();
    });

    afterEach(() => {
        while (conflictStore.current) conflictStore.settle({ action: 'cancel' });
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

    function ask(question = QUESTION) {
        const answer = askConflict(question);
        flushSync();
        return answer;
    }

    function nameField(): HTMLInputElement {
        return document.querySelector('.rename-field input') as HTMLInputElement;
    }

    it('the name field is prefilled with a free name and "Rename" returns it', async () => {
        const answer = ask();

        expect(nameField().value).toBe('photo (2).jpg');
        footerButton('fileTransfer.rename').click();
        flushSync();

        await expect(answer).resolves.toEqual({
            action: 'rename',
            newName: 'photo (2).jpg',
            applyToAll: false
        });
    });

    it.each(['PHOTO.jpg', 'sub\\new.jpg', 'sub/new.jpg'])(
        'a taken name or a path in the field disables renaming: %s',
        (name) => {
            void ask();

            nameField().value = name;
            nameField().dispatchEvent(new Event('input', { bubbles: true }));
            flushSync();

            expect(footerButton('fileTransfer.rename').disabled).toBe(true);
        }
    );

    it.each([
        { name: 'a folder', reason: { folder: true }, message: 'fileTransfer.folderMessage' },
        {
            name: 'a file still to be processed',
            reason: { unprocessed: true },
            message: 'fileTransfer.unprocessedMessage'
        }
    ] as const)('$name in the way offers no "Replace"', ({ reason, message }) => {
        void ask({ ...QUESTION, ...reason });

        const buttons = Array.from(
            document.querySelectorAll<HTMLButtonElement>('.modal-footer button')
        );
        expect(buttons.map((button) => button.textContent?.trim())).toEqual([
            'fileTransfer.rename',
            'fileTransfer.skip'
        ]);
        expect(document.querySelector('.conflict-message')?.textContent?.trim()).toBe(message);
    });

    it('"Apply to all" is sent together with the answer', async () => {
        const answer = ask();

        (document.querySelector('.switch-row input') as HTMLInputElement).click();
        flushSync();
        footerButton('fileTransfer.replace').click();
        flushSync();

        await expect(answer).resolves.toEqual({ action: 'replace', applyToAll: true });
    });

    it('there is no "Apply to all" checkbox when the conflict is the last one', () => {
        void ask({ ...QUESTION, batch: false });

        expect(document.querySelector('.switch-row')).toBeNull();
    });

    it('answer row: "Replace" at the left edge, "Skip" is the primary button', () => {
        void ask();

        const buttons = Array.from(
            document.querySelectorAll<HTMLButtonElement>('.modal-footer button')
        );
        expect(buttons.map((button) => button.textContent?.trim())).toEqual([
            'fileTransfer.replace',
            'fileTransfer.rename',
            'fileTransfer.skip'
        ]);
        expect(footerButton('fileTransfer.replace').classList).toContain('btn-danger-ghost');
        expect(footerButton('fileTransfer.replace').classList).toContain('footer-start');
        expect(footerButton('fileTransfer.skip').classList).toContain('btn-primary');
        expect(document.querySelector('.modal-icon')?.classList).toContain('tone-warning');
    });

    it('a sidecar that would be shared offers no "Replace" and no replacement hint', () => {
        void ask({ ...QUESTION, target: 'D:\\dst\\photo.png', sharedSidecar: 'photo.xmp' });

        const buttons = Array.from(
            document.querySelectorAll<HTMLButtonElement>('.modal-footer button')
        );
        expect(buttons.map((button) => button.textContent?.trim())).toEqual([
            'fileTransfer.rename',
            'fileTransfer.skip'
        ]);
        expect(document.querySelector('.replace-hint')).toBeNull();
        expect(document.querySelector('.conflict-message')?.textContent?.trim()).toBe(
            'fileTransfer.sidecarSharedMessage'
        );
    });

    it('Escape aborts the batch', async () => {
        const answer = ask();

        document
            .querySelector('.modal-backdrop')
            ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        flushSync();

        await expect(answer).resolves.toEqual({ action: 'cancel' });
    });
});
