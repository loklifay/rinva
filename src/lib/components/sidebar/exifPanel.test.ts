import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ExifPanel from './ExifPanel.svelte';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { historyStore } from '#lib/stores/history.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import type { FileRename } from '#lib/services/file-transfer.svelte.js';
import type { FileDates } from '#lib/services/tauri/index.js';
import type { BasicExifInfo, ExifData, ExifWriteData, ImageEntry } from '#lib/types/index.js';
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

const exifByPath = new Map<string, ExifData>();
const exifWrites: { path: string; data: ExifWriteData }[] = [];
let pendingExif: { path: string; resolve: () => void }[] = [];
let holdExif = false;

const basicByPath = new Map<string, BasicExifInfo>();
const basicReads: string[] = [];
/** Reads of the panel's own sections that the test releases itself. */
const heldBasicReads = new Map<string, Promise<void>>();

const datesByPath = new Map<string, FileDates>();
/** Pending date writes; the test releases them. */
let dateWrites: { path: string; created: number | null; resolve: () => void }[] = [];

vi.mock('#lib/services/tauri/index.js', async (original) => {
    const real = await original<typeof import('#lib/services/tauri/index.js')>();
    return {
        ...real,
        getBasicExif: async (path: string) => {
            basicReads.push(path);
            await heldBasicReads.get(path);
            return basicByPath.get(path) ?? null;
        },
        getFileDates: async (path: string) => datesByPath.get(path) ?? null,
        setFileDates: (path: string, created: number | null) =>
            new Promise<void>((resolve) => dateWrites.push({ path, created, resolve })),
        getColorProfile: async () => null,
        getMetadata: async () => real.emptyMetadata(),
        getExif: (path: string) =>
            new Promise<ExifData>((resolve) => {
                const answer = () => resolve(exifByPath.get(path) ?? ({} as ExifData));
                if (holdExif) pendingExif.push({ path, resolve: answer });
                else answer();
            }),
        setExif: async (path: string, data: ExifWriteData) => {
            exifWrites.push({ path, data });
        }
    };
});

const renameCalls: { path: string; name: string }[] = [];
/** Result of the next rename. Without one the rename waits on the name-conflict question. */
let renamed: FileRename | null = null;
vi.mock('#lib/services/file-transfer.svelte.js', async (original) => ({
    ...(await original<typeof import('#lib/services/file-transfer.svelte.js')>()),
    renameResolvingConflict: (path: string, name: string) => {
        renameCalls.push({ path, name });
        return renamed ? Promise.resolve(renamed) : new Promise(() => {});
    }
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

describe('EXIF editor', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        exifByPath.clear();
        exifWrites.length = 0;
        renameCalls.length = 0;
        renamed = null;
        historyStore.clear();
        pendingExif = [];
        holdExif = false;
        basicByPath.clear();
        basicReads.length = 0;
        heldBasicReads.clear();
        datesByPath.clear();
        dateWrites = [];
        exifByPath.set('C:/photos/a.jpg', {
            dateTaken: '2024:01:15 10:30:45',
            gps: { latitude: 10, longitude: 20 }
        } as ExifData);
        exifByPath.set('C:/photos/b.jpg', {} as ExifData);
        galleryStore.state.images = [entry('C:/photos/a.jpg'), entry('C:/photos/b.jpg')];
        galleryStore.state.currentIndex = 0;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
    });

    async function render() {
        instance = mount(ExifPanel, { target, props: {} });
        flushSync();
        await settle();
    }

    async function settle() {
        await new Promise((resolve) => setTimeout(resolve, 0));
        flushSync();
    }

    function toggle() {
        (target.querySelector('.exif-toggle-btn') as HTMLButtonElement).click();
        flushSync();
    }

    function goTo(index: number) {
        galleryStore.state.currentIndex = index;
        flushSync();
    }

    function latitude(): string | undefined {
        return target.querySelector<HTMLInputElement>('.exif-gps-row input')?.value;
    }

    function dateTaken(): HTMLInputElement | null {
        return target.querySelector<HTMLInputElement>('.exif-fields input[type="datetime-local"]');
    }

    function type(input: HTMLInputElement | null, value: string) {
        if (!input) throw new Error('field not found');
        input.value = value;
        input.dispatchEvent(new Event('input'));
        flushSync();
    }

    async function save() {
        (target.querySelector('.exif-fields .exif-save-btn') as HTMLButtonElement).click();
        await settle();
    }

    it('a panel opened by a rename request shows the name field and takes the request once', () => {
        const onRenameTaken = vi.fn();
        instance = mount(ExifPanel, {
            target,
            props: { renameRequest: 'C:/photos/a.jpg', onRenameTaken }
        });
        flushSync();

        expect(target.querySelector<HTMLInputElement>('.filename-input')?.value).toBe('a.jpg');
        expect(onRenameTaken).toHaveBeenCalledTimes(1);
    });

    it('a rename request for another file is dropped', () => {
        instance = mount(ExifPanel, { target, props: { renameRequest: 'C:/photos/b.jpg' } });
        flushSync();

        expect(target.querySelector('.filename-input')).toBeNull();
    });

    it("switching frames closes the editor holding the previous file's fields", async () => {
        await render();
        toggle();
        await settle();
        expect(latitude()).toBe('10');

        goTo(1);

        expect(target.querySelector('.exif-fields')).toBeNull();
        toggle();
        await settle();
        expect(latitude()).toBe('');
    });

    it("a read that arrives after a frame switch does not open the editor with another file's fields", async () => {
        await render();
        holdExif = true;
        toggle();

        goTo(1);
        pendingExif.forEach((pending) => pending.resolve());
        await settle();

        expect(target.querySelector('.exif-fields')).toBeNull();
        expect(exifWrites).toEqual([]);
    });

    it('the fields stay locked until the file has been read, so the reply cannot erase input', async () => {
        await render();
        holdExif = true;
        toggle();

        expect(dateTaken()?.disabled).toBe(true);
        expect(
            target.querySelector<HTMLButtonElement>('.exif-fields .exif-save-btn')?.disabled
        ).toBe(true);

        pendingExif.forEach((pending) => pending.resolve());
        await settle();

        expect(dateTaken()?.disabled).toBe(false);
        expect(latitude()).toBe('10');
    });

    it('the fields stay locked while a write and its reread replace them', async () => {
        await render();
        toggle();
        await settle();
        type(target.querySelector('.exif-gps-row input'), '11');

        holdExif = true;
        await save();

        expect(dateTaken()?.disabled).toBe(true);
        pendingExif.forEach((pending) => pending.resolve());
        await settle();
        expect(dateTaken()?.disabled).toBe(false);
    });

    it('editing coordinates does not rewrite the capture date', async () => {
        await render();
        toggle();
        await settle();

        type(target.querySelector('.exif-gps-row input'), '11');
        await save();

        expect(exifWrites).toEqual([
            {
                path: 'C:/photos/a.jpg',
                data: { gps: { op: 'set', value: { latitude: 11, longitude: 20 } } }
            }
        ]);
    });

    it('emptying the coordinates removes them', async () => {
        await render();
        toggle();
        await settle();

        const [latitudeInput, longitudeInput] =
            target.querySelectorAll<HTMLInputElement>('.exif-gps-row input');
        type(latitudeInput, '');
        type(longitudeInput, '');
        await save();

        expect(exifWrites).toEqual([{ path: 'C:/photos/a.jpg', data: { gps: { op: 'remove' } } }]);
    });

    it('emptying the date removes it', async () => {
        await render();
        toggle();
        await settle();

        type(dateTaken(), '');
        await save();

        expect(exifWrites).toEqual([
            { path: 'C:/photos/a.jpg', data: { dateTaken: { op: 'remove' } } }
        ]);
    });

    it('editing the date keeps the seconds', async () => {
        await render();
        toggle();
        await settle();
        expect(dateTaken()?.value).toBe('2024-01-15T10:30:45');

        type(dateTaken(), '2024-01-16T10:30:45');
        await save();

        expect(exifWrites).toEqual([
            {
                path: 'C:/photos/a.jpg',
                data: { dateTaken: { op: 'set', value: '2024:01:16 10:30:45' } }
            }
        ]);
    });

    it('losing focus does not repeat a rename in progress', async () => {
        await render();
        (target.querySelector('.filename-editable') as HTMLButtonElement).click();
        flushSync();
        const input = target.querySelector<HTMLInputElement>('.filename-input');
        type(input, 'c.jpg');

        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        input?.dispatchEvent(new FocusEvent('blur'));
        await settle();

        expect(renameCalls).toEqual([{ path: 'C:/photos/a.jpg', name: 'c.jpg' }]);
    });

    async function renameTo(name: string) {
        await render();
        (target.querySelector('.filename-editable') as HTMLButtonElement).click();
        flushSync();
        const input = target.querySelector<HTMLInputElement>('.filename-input');
        type(input, name);
        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await settle();
    }

    it.each(['sub\\c.jpg', 'sub/c.jpg'])('a path is refused as a name: %s', async (name) => {
        await renameTo(name);

        expect(renameCalls).toEqual([]);
        expect(target.textContent).toContain('errors.file.nameInvalid');
    });

    it('undo and redo of a rename in another folder leave the selected file shown', async () => {
        const steps: string[] = [];
        renamed = {
            path: 'C:/photos/c.jpg',
            replaced: false,
            undo: async () => void steps.push('undo'),
            redo: async () => void steps.push('redo')
        };
        const load = vi.spyOn(imageStore, 'load').mockResolvedValue(undefined);
        await renameTo('c.jpg');
        expect(galleryStore.currentImage?.path).toBe('C:/photos/c.jpg');

        galleryStore.state.images = [entry('D:/other/z.jpg')];
        flushSync();
        load.mockClear();
        await historyStore.undo();
        await historyStore.redo();

        expect(steps).toEqual(['undo', 'redo']);
        expect(galleryStore.currentImage?.path).toBe('D:/other/z.jpg');
        expect(load).not.toHaveBeenCalled();
        load.mockRestore();
    });

    describe('sections read from the file', () => {
        const place = { gps: { latitude: 10, longitude: 20 } } as BasicExifInfo;

        async function afterPause(ms = 200) {
            await new Promise((resolve) => setTimeout(resolve, ms));
            flushSync();
        }

        it('the coordinates of the previous file are not offered for the next one', async () => {
            basicByPath.set('C:/photos/a.jpg', place);
            await render();
            await afterPause();
            expect(target.querySelector('.map-link')).not.toBeNull();

            goTo(1);
            expect(target.querySelector('.map-link')).toBeNull();
            await afterPause();
            expect(target.querySelector('.map-link')).toBeNull();
        });

        it('a reply that arrives after a frame switch is dropped', async () => {
            let release = () => {};
            heldBasicReads.set('C:/photos/a.jpg', new Promise((resolve) => (release = resolve)));
            basicByPath.set('C:/photos/a.jpg', place);
            await render();
            await afterPause();

            goTo(1);
            release();
            await settle();

            expect(target.querySelector('.map-link')).toBeNull();
        });

        it('a caption draft survives a slow reread and a file added to the folder', async () => {
            await render();
            await afterPause();
            (target.querySelector('.metadata-toggle') as HTMLButtonElement).click();
            flushSync();
            const title = () => target.querySelector<HTMLInputElement>('.metadata-fields input');
            type(title(), 'Draft');

            galleryStore.state.images = [...galleryStore.state.images, entry('C:/photos/c.jpg')];
            flushSync();
            await afterPause();
            expect(basicReads).toEqual(['C:/photos/a.jpg']);

            heldBasicReads.set('C:/photos/a.jpg', new Promise(() => {}));
            galleryStore.state.images = [
                { ...entry('C:/photos/a.jpg'), size: 2 },
                ...galleryStore.state.images.slice(1)
            ];
            flushSync();
            await afterPause(400);

            expect(basicReads).toHaveLength(2);
            expect(title()?.value).toBe('Draft');
        });
    });

    describe('file dates', () => {
        const aCreated = new Date(2024, 0, 10, 12).getTime() / 1000;
        const bCreated = new Date(2023, 2, 1, 9).getTime() / 1000;
        const typed = new Date(2020, 4, 6, 10).getTime() / 1000;

        beforeEach(() => {
            datesByPath.set('C:/photos/a.jpg', {
                created: aCreated,
                modified: new Date(2024, 1, 10, 12).getTime() / 1000
            });
            datesByPath.set('C:/photos/b.jpg', {
                created: bCreated,
                modified: new Date(2023, 3, 1, 9).getTime() / 1000
            });
        });

        /** Dates are read after the pause the panel waits out while navigating. */
        async function afterLoad() {
            await new Promise((resolve) => setTimeout(resolve, 200));
            flushSync();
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

        function dateInput(): HTMLInputElement | null {
            return target.querySelector<HTMLInputElement>('input[type="date"]');
        }

        function editCreated() {
            dateButton('details.created')?.click();
            flushSync();
            type(dateInput(), '2020-05-06');
            type(target.querySelector('input[type="time"]'), '10:00');
        }

        function press(key: string) {
            dateInput()?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
            flushSync();
        }

        async function finishWrites() {
            dateWrites.forEach((write) => write.resolve());
            await settle();
        }

        function written() {
            return dateWrites.map(({ path, created }) => ({ path, created }));
        }

        it('date edit fields are named by the row label', async () => {
            await render();
            await afterLoad();
            editCreated();

            expect(dateInput()?.closest('[role="group"]')?.getAttribute('aria-label')).toBe(
                'details.created'
            );
        });

        it("a write that finishes after moving to another file does not change that file's dates", async () => {
            await render();
            await afterLoad();
            editCreated();
            press('Enter');

            goTo(1);
            await afterLoad();
            await finishWrites();

            expect(written()).toEqual([{ path: 'C:/photos/a.jpg', created: typed }]);
            expect(shown('details.created')).toBe(display('details.created', bCreated));
        });

        it("a write does not show the previous file's date on a file without dates", async () => {
            datesByPath.delete('C:/photos/b.jpg');
            await render();
            await afterLoad();
            editCreated();
            press('Enter');

            goTo(1);
            await afterLoad();
            await finishWrites();

            expect(dateButton('details.created')).toBeUndefined();
            expect(dateButton('details.modified')).toBeUndefined();
        });

        it('after returning to the file, the earlier write does not close the new edit', async () => {
            await render();
            await afterLoad();
            editCreated();
            press('Enter');

            goTo(1);
            goTo(0);
            await afterLoad();
            dateButton('details.created')?.click();
            flushSync();
            await finishWrites();

            expect(dateInput()).not.toBeNull();
            press('Escape');
            expect(shown('details.created')).toBe(display('details.created', typed));
        });

        it("the previous file's dates cannot be edited into the next file before its dates load", async () => {
            await render();
            await afterLoad();

            goTo(1);
            expect(dateButton('details.created')?.disabled).toBe(true);
            dateButton('details.created')?.dispatchEvent(new MouseEvent('click'));
            flushSync();

            expect(dateInput()).toBeNull();
            await afterLoad();
            expect(dateButton('details.created')?.disabled).toBe(false);
        });

        it('a repeated Enter does not start a second write while the first is running', async () => {
            await render();
            await afterLoad();
            editCreated();

            press('Enter');
            press('Enter');
            await finishWrites();

            expect(written()).toEqual([{ path: 'C:/photos/a.jpg', created: typed }]);
            expect(shown('details.created')).toBe(display('details.created', typed));
        });

        it('a write started before the panel closed reaches its own file', async () => {
            await render();
            await afterLoad();
            editCreated();
            press('Enter');

            if (instance) unmount(instance);
            instance = undefined;
            await finishWrites();

            expect(written()).toEqual([{ path: 'C:/photos/a.jpg', created: typed }]);
        });
    });
});
