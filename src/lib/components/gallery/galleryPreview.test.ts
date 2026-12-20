import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import GalleryPreview from './GalleryPreview.svelte';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import type { FileDates } from '#lib/services/tauri/index.js';
import type { ImageEntry } from '#lib/types/index.js';
import { formatDateTimeDisplay } from '#lib/utils.js';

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

const datesByPath = new Map<string, FileDates>();
/** Pending date writes; the test releases them. */
let dateWrites: { path: string; created: number | null; resolve: () => void }[] = [];
/** Date reads held by the test; `null` means dates answer immediately. */
let heldReads: (() => void)[] | null = null;
/** Image reads held by the test, `null` when images answer immediately. */
let heldImages: (() => void)[] | null = null;
/** File versions in the order they are read. */
let revisions: string[] = [];

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    loadImage: async () => {
        if (heldImages) await new Promise<void>((resolve) => heldImages?.push(resolve));
        return { data: 'data:image/png;base64,', width: 1, height: 1 };
    },
    destinationRevision: async () => revisions.shift() ?? null,
    getFileDates: async (path: string) => {
        if (heldReads) await new Promise<void>((resolve) => heldReads?.push(resolve));
        return datesByPath.get(path) ?? null;
    },
    setFileDates: (path: string, created: number | null) =>
        new Promise<void>((resolve) => dateWrites.push({ path, created, resolve }))
}));

/** Deletions held by the test until it resolves them. */
let deletions: ((deleted: boolean) => void)[] = [];
let deletedRevisions: (string | undefined)[] = [];

vi.mock('#lib/services/file-actions.js', async (original) => ({
    ...(await original<typeof import('#lib/services/file-actions.js')>()),
    deleteImageToTrashWithToast: (_path: string, expected?: string) =>
        new Promise<boolean>((resolve) => {
            deletedRevisions.push(expected);
            deletions.push(resolve);
        })
}));

function entry(path: string): ImageEntry {
    return {
        path,
        name: path.split('/').at(-1) ?? path,
        extension: 'jpg',
        size: 1,
        modified: 1,
        created: 1,
        isRaw: false,
        isArchive: false
    };
}

describe('file dates in the preview', () => {
    const bCreated = new Date(2023, 2, 1, 9).getTime() / 1000;
    const typed = new Date(2020, 4, 6, 10).getTime() / 1000;

    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        datesByPath.clear();
        dateWrites = [];
        heldReads = null;
        datesByPath.set('C:/photos/a.jpg', {
            created: new Date(2024, 0, 10, 12).getTime() / 1000,
            modified: new Date(2024, 1, 10, 12).getTime() / 1000
        });
        datesByPath.set('C:/photos/b.jpg', {
            created: bCreated,
            modified: new Date(2023, 3, 1, 9).getTime() / 1000
        });
        galleryStore.state.images = [entry('C:/photos/a.jpg'), entry('C:/photos/b.jpg')];
        galleryStore.state.currentIndex = 0;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
    });

    /** The preview navigates like the gallery: the file comes from its current frame. */
    async function render() {
        instance = mount(GalleryPreview, {
            target,
            props: {
                get image() {
                    return galleryStore.state.images[galleryStore.state.currentIndex];
                },
                onClose: () => {}
            }
        });
        flushSync();
        await settle();
    }

    async function settle() {
        await new Promise((resolve) => setTimeout(resolve, 0));
        flushSync();
    }

    async function goTo(index: number) {
        galleryStore.state.currentIndex = index;
        flushSync();
        await settle();
    }

    function dateButton(label: string): HTMLButtonElement | undefined {
        return [...target.querySelectorAll('button')].find((button) =>
            button.textContent?.includes(label)
        );
    }

    function shown(label: string): string | undefined {
        return dateButton(label)?.textContent?.replace(/\s+/g, ' ').trim();
    }

    function display(label: string, timestamp: number): string {
        const formatted = formatDateTimeDisplay(timestamp, 'ru');
        return `${label} ${formatted?.time} | ${formatted?.date}`;
    }

    function type(input: HTMLInputElement | null, value: string) {
        if (!input) throw new Error('no such field');
        input.value = value;
        input.dispatchEvent(new Event('input'));
        flushSync();
    }

    function saveCreated() {
        dateButton('details.created')?.click();
        flushSync();
        const date = target.querySelector<HTMLInputElement>('input[type="date"]');
        type(date, '2020-05-06');
        type(target.querySelector('input[type="time"]'), '10:00');
        date?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        flushSync();
    }

    async function finishWrites() {
        dateWrites.forEach((write) => write.resolve());
        await settle();
    }

    function written() {
        return dateWrites.map(({ path, created }) => ({ path, created }));
    }

    it('a write that finishes after moving to another file does not change its dates', async () => {
        await render();
        saveCreated();

        await goTo(1);
        await finishWrites();

        expect(written()).toEqual([{ path: 'C:/photos/a.jpg', created: typed }]);
        expect(shown('details.created')).toBe(display('details.created', bCreated));
    });

    it('the frame is shown without dates and late dates of the previous file do not appear', async () => {
        heldReads = [];
        await render();

        expect(target.querySelector('img')).not.toBeNull();
        expect(dateButton('details.created')).toBeUndefined();

        await goTo(1);
        const [first, second] = heldReads;
        first();
        await settle();
        expect(dateButton('details.created')).toBeUndefined();

        second();
        await settle();
        expect(shown('details.created')).toBe(display('details.created', bCreated));
    });

    it('a write does not show the previous file date on a file without dates', async () => {
        datesByPath.delete('C:/photos/b.jpg');
        await render();
        saveCreated();

        await goTo(1);
        await finishWrites();

        expect(dateButton('details.created')).toBeUndefined();
        expect(dateButton('details.modified')).toBeUndefined();
    });
});

describe('deleting from the preview', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    const onClose = vi.fn();

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        deletions = [];
        deletedRevisions = [];
        revisions = [];
        heldImages = null;
        onClose.mockClear();
        galleryStore.state.images = [entry('C:/photos/a.jpg'), entry('C:/photos/b.jpg')];
        galleryStore.state.currentIndex = 0;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
    });

    function render() {
        instance = mount(GalleryPreview, {
            target,
            props: {
                get image() {
                    return galleryStore.state.images[galleryStore.state.currentIndex];
                },
                onClose
            }
        });
        flushSync();
    }

    async function settle() {
        await new Promise((resolve) => setTimeout(resolve, 0));
        flushSync();
    }

    async function finishDeletion() {
        await settle();
        deletions.forEach((resolve) => resolve(true));
        await settle();
    }

    function clickDelete() {
        target.querySelector<HTMLButtonElement>('.preview-delete-btn')?.click();
    }

    it('closes the preview of the deleted file', async () => {
        render();
        clickDelete();

        await finishDeletion();

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('deletes only the version whose image is shown', async () => {
        revisions = ['1', '2'];
        render();
        await settle();
        heldImages = [];
        galleryStore.state.images = [
            { ...entry('C:/photos/a.jpg'), size: 2 },
            entry('C:/photos/b.jpg')
        ];
        flushSync();
        await settle();

        clickDelete();
        await settle();
        heldImages.forEach((show) => show());
        await settle();
        clickDelete();
        await settle();

        expect(deletedRevisions).toEqual(['1', '2']);
    });

    it('a read-only page has no delete button and no date editor', async () => {
        datesByPath.set('C:/photos/a.jpg', { created: 1, modified: 1 });
        galleryStore.state.source = 'archive';
        render();
        await settle();

        expect(target.querySelector('.preview-delete-btn')).toBeNull();
        const dates = [...target.querySelectorAll<HTMLButtonElement>('.file-date-row button')];
        expect(dates.map((button) => button.disabled)).toEqual([true, true]);
        galleryStore.state.source = 'folder';
    });

    it('a deletion that ends after moving to another file leaves its preview open', async () => {
        render();
        clickDelete();

        galleryStore.state.currentIndex = 1;
        flushSync();
        await finishDeletion();

        expect(onClose).not.toHaveBeenCalled();
    });

    it('a deletion that ends after its preview closed does not close the next one', async () => {
        render();
        clickDelete();
        if (instance) unmount(instance);
        instance = undefined;

        await finishDeletion();

        expect(onClose).not.toHaveBeenCalled();
    });
});
