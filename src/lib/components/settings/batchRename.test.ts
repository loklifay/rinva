import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { batchRename } from '#lib/services/tauri/index.js';
import BatchRenameModal from './BatchRenameModal.svelte';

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

vi.mock('#lib/services/tauri/index.js', () => ({
    batchRename: vi.fn(() => Promise.resolve([])),
    moveFile: vi.fn()
}));

describe('rename template tags', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        instance = mount(BatchRenameModal, {
            target,
            props: { open: true, selectedPaths: ['D:\\Photos\\a.jpg'] }
        });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function patternField(): HTMLInputElement {
        const field = document.querySelector<HTMLInputElement>('#rename-pattern');
        if (!field) throw new Error('template field not found');
        return field;
    }

    function chip(tag: string): HTMLButtonElement {
        const found = Array.from(document.querySelectorAll<HTMLButtonElement>('.tag-chip')).find(
            (button) => button.textContent === tag
        );
        if (!found) throw new Error(`tag ${tag} not found`);
        return found;
    }

    async function nextFrame() {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushSync();
    }

    it('inserts the tag in place of the selection and puts the cursor after it', async () => {
        const field = patternField();
        field.setSelectionRange(6, 6);

        chip('{date}').click();
        flushSync();
        await nextFrame();

        expect(field.value).toBe('{name}{date}_{num}.{ext}');
        expect([field.selectionStart, field.selectionEnd]).toEqual([12, 12]);
        expect(document.activeElement).toBe(field);
    });

    it('replaces the selected part of the template', () => {
        const field = patternField();
        field.setSelectionRange(7, 12);

        chip('{date}').click();
        flushSync();

        expect(field.value).toBe('{name}_{date}.{ext}');
    });
});

describe('rename template expansion', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    it('keeps replacement patterns and tags that are part of the file name', () => {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(BatchRenameModal, {
            target,
            props: {
                open: true,
                selectedPaths: ['D:\\Photos\\price$&.jpg', 'D:\\Photos\\{num}{ext}.jpg']
            }
        });
        flushSync();

        const renamed = Array.from(document.querySelectorAll('.preview-new')).map(
            (item) => item.textContent
        );
        expect(renamed).toEqual(['price$&_001.jpg', '{num}{ext}_002.jpg']);
    });
});

describe('undoing a batch rename', () => {
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        vi.mocked(batchRename).mockReset();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    const SWAPPED = [
        {
            old_path: 'D:\\Photos\\1.jpg',
            new_path: 'D:\\Photos\\2.jpg',
            success: true,
            error: null,
            revision: 'renamed:1'
        },
        {
            old_path: 'D:\\Photos\\2.jpg',
            new_path: 'D:\\Photos\\1.jpg',
            success: true,
            error: null,
            revision: 'renamed:2'
        }
    ];

    function button(label: string): HTMLButtonElement | undefined {
        return Array.from(document.querySelectorAll('button')).find((found) =>
            found.textContent?.includes(label)
        );
    }

    async function renameSwapped() {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(BatchRenameModal, {
            target,
            props: { open: true, selectedPaths: ['D:\\Photos\\1.jpg', 'D:\\Photos\\2.jpg'] }
        });
        flushSync();
        vi.mocked(batchRename).mockResolvedValueOnce(SWAPPED);
        button('batch.rename')?.click();
        await vi.waitFor(() => expect(button('batch.undoRename')).toBeDefined());
    }

    it('restores swapped names in one batch, each only as the version the rename produced', async () => {
        await renameSwapped();
        vi.mocked(batchRename).mockResolvedValueOnce(SWAPPED);

        button('batch.undoRename')?.click();

        await vi.waitFor(() => expect(button('batch.undoRename')).toBeUndefined());
        expect(vi.mocked(batchRename).mock.calls[1]).toEqual([
            [
                { path: 'D:\\Photos\\2.jpg', new_name: '1.jpg', expected: 'renamed:1' },
                { path: 'D:\\Photos\\1.jpg', new_name: '2.jpg', expected: 'renamed:2' }
            ]
        ]);
    });

    it('keeps the undo available when it fails', async () => {
        await renameSwapped();
        vi.mocked(batchRename).mockResolvedValueOnce(
            SWAPPED.map((result) => ({ ...result, success: false, error: 'busy' }))
        );

        button('batch.undoRename')?.click();

        await vi.waitFor(() => expect(batchRename).toHaveBeenCalledTimes(2));
        flushSync();
        expect(button('batch.undoRename')).toBeDefined();
    });
});
