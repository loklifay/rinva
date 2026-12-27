import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import GalleryView from './GalleryView.svelte';
import KeyboardManager from '../viewer/KeyboardManager.svelte';
import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { marksStore } from '#lib/stores/marks.svelte.js';
import { galleryCache } from '#lib/stores/galleryCache.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import type { ImageEntry } from '#lib/types/index.js';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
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

const trashed: string[] = [];

vi.mock('#lib/services/trash.js', () => ({
    deleteToTrash: async (path: string) => {
        trashed.push(path);
        return { originalPath: path };
    },
    undoBatchDeletion: vi.fn()
}));

const confirmed = vi.fn(() => Promise.resolve(true));
vi.mock('#lib/stores/confirm.svelte.js', () => ({ confirm: () => confirmed() }));

const fileActions: [string, string][] = [];
vi.mock('#lib/services/file-actions.js', async (original) => {
    const record = (name: string) => async (target: string | readonly string[]) => {
        fileActions.push([name, String(target)]);
    };
    return {
        ...(await original<typeof import('#lib/services/file-actions.js')>()),
        copyImageWithToast: record('copy'),
        copyFilesWithToast: record('copyAsFile'),
        copyPathWithToast: record('copyPath'),
        revealInExplorerReporting: record('openInExplorer')
    };
});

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

const PATHS = ['C:/photos/a.jpg', 'C:/photos/b.jpg', 'C:/photos/c.jpg'];

/**
 * Delete in the gallery acts on the selection. The viewer listens to the same shortcut, but its
 * file is not visible here and must not be deleted instead.
 */
describe('deleting from the gallery with the key', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        trashed.length = 0;
        confirmed.mockClear();
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = PATHS.map(entry);
        galleryStore.state.currentIndex = 0;
        instance = mount(GalleryView, { target });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryStore.state.groupBy = 'none';
        galleryCache.clear();
    });

    function press(init: KeyboardEventInit) {
        window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
        flushSync();
    }

    async function settle() {
        for (let round = 0; round < 10; round++) await tick();
        flushSync();
    }

    it('deletes the whole selection after confirmation', async () => {
        press({ key: 'a', code: 'KeyA', ctrlKey: true });
        press({ key: 'Delete', code: 'Delete' });
        await settle();

        expect(confirmed).toHaveBeenCalledTimes(1);
        expect([...trashed].sort()).toEqual(PATHS);
        expect(galleryStore.state.images).toEqual([]);
    });

    it('a file that reappears under a removed name is not deleted with the selection', async () => {
        press({ key: 'a', code: 'KeyA', ctrlKey: true });
        galleryStore.state.images = PATHS.slice(1).map(entry);
        flushSync();
        galleryStore.state.images = PATHS.map(entry);
        flushSync();
        press({ key: 'Delete', code: 'Delete' });
        await settle();

        expect([...trashed].sort()).toEqual(PATHS.slice(1));
    });

    it('deletes nothing without a selection or a focused tile', async () => {
        press({ key: 'Delete', code: 'Delete' });
        await settle();

        expect(trashed).toEqual([]);
    });

    it('the grid names the tile under the keyboard as its active option', () => {
        const grid = target.querySelector('.gallery-view');
        expect(grid?.hasAttribute('aria-activedescendant')).toBe(false);

        for (let step = 0; step < 2; step++) {
            grid?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
            flushSync();
        }

        const active = grid?.getAttribute('aria-activedescendant') ?? '';
        expect(document.getElementById(active)?.getAttribute('aria-label')).toBe('b.jpg');
    });

    it('a file hidden by the type filter is not deleted with the selection', async () => {
        galleryStore.state.images = [...PATHS, 'C:/photos/d.png'].map(entry);
        flushSync();
        press({ key: 'a', code: 'KeyA', ctrlKey: true });
        galleryStore.setTypeFilter({ mode: 'include', types: new Set(['png']) });
        flushSync();
        press({ key: 'Delete', code: 'Delete' });
        await settle();
        galleryStore.setTypeFilter({ mode: 'exclude', types: new Set() });

        expect(trashed).toEqual(['C:/photos/d.png']);
    });

    it('the grid has the focus at once, starts at the current file and keeps its arrow keys', () => {
        const outside = vi.fn();
        const grid = target.querySelector('.gallery-view');
        expect(document.activeElement).toBe(grid);

        galleryStore.state.currentIndex = 1;
        flushSync();
        window.addEventListener('keydown', outside);
        grid?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        window.removeEventListener('keydown', outside);
        flushSync();

        expect(target.querySelector('.gallery-item.focused')?.getAttribute('aria-label')).toBe(
            'b.jpg'
        );
        expect(outside).not.toHaveBeenCalled();
    });

    /** Grouped by name: each file is its own group and the first header is `a.jpg`. */
    describe('with a collapsed group', () => {
        beforeEach(() => {
            galleryStore.state.groupBy = 'name';
            flushSync();
        });

        function toggleFirstGroup(): HTMLElement | null {
            const header = target.querySelector<HTMLElement>('.group-header');
            header?.click();
            flushSync();
            return header;
        }

        it('select all and delete do not touch it', async () => {
            const header = toggleFirstGroup();
            press({ key: 'a', code: 'KeyA', ctrlKey: true });
            press({ key: 'Delete', code: 'Delete' });
            await settle();

            expect(header?.getAttribute('aria-expanded')).toBe('false');
            expect([...trashed].sort()).toEqual(PATHS.slice(1));
        });

        it('collapsing clears the selection and expanding does not restore it', async () => {
            press({ key: 'a', code: 'KeyA', ctrlKey: true });
            toggleFirstGroup();
            const header = toggleFirstGroup();
            press({ key: 'Delete', code: 'Delete' });
            await settle();

            expect(header?.getAttribute('aria-expanded')).toBe('true');
            expect([...trashed].sort()).toEqual(PATHS.slice(1));
        });

        it('arrow keys skip its tiles', () => {
            toggleFirstGroup();
            target
                .querySelector('.gallery-view')
                ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
            flushSync();

            expect(target.querySelector('.gallery-item.focused')?.getAttribute('aria-label')).toBe(
                'b.jpg'
            );
        });
    });
});

describe('opening an archive from the gallery', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    const onClose = vi.fn();
    const openDirectory = vi.spyOn(galleryStore, 'openDirectory');

    beforeEach(() => {
        onClose.mockClear();
        openDirectory.mockReset().mockResolvedValue(true);
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = [{ ...entry('C:/photos/vol1.cbz'), isArchive: true }];
        galleryStore.state.currentIndex = 0;
        instance = mount(GalleryView, { target, props: { onClose } });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        contextMenuStore.close();
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryCache.clear();
    });

    afterAll(() => openDirectory.mockRestore());

    function pressInGrid(key: string) {
        target
            .querySelector('.gallery-view')
            ?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        flushSync();
    }

    it.each([
        ['a click', () => target.querySelector<HTMLElement>('.gallery-item')?.click()],
        [
            'Enter',
            () => {
                pressInGrid('Home');
                pressInGrid('Enter');
            }
        ],
        [
            'Space',
            () => {
                pressInGrid('Home');
                pressInGrid(' ');
            }
        ],
        [
            'the menu',
            async () => {
                target
                    .querySelector('.gallery-item')
                    ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
                await vi.waitFor(() => expect(contextMenuStore.state.visible).toBe(true));
                const open = contextMenuStore.state.items.find(
                    (item) => 'id' in item && item.id === 'open'
                );
                if (open && 'action' in open) open.action?.();
            }
        ]
    ])('%s lists its pages and stays in the gallery', async (_way, activate) => {
        await activate();

        expect(openDirectory.mock.calls).toEqual([['C:/photos/vol1.cbz']]);
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('searching in the gallery', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    const requests = new SvelteSet<'search'>();

    beforeEach(() => {
        requests.clear();
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = PATHS.map(entry);
        galleryStore.state.currentIndex = 0;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryCache.clear();
    });

    function render() {
        instance = mount(GalleryView, {
            target,
            props: {
                get searchRequested() {
                    return requests.has('search');
                },
                onSearchTaken: () => requests.clear()
            }
        });
        flushSync();
    }

    function toggle() {
        requests.add('search');
        flushSync();
    }

    const field = () => target.querySelector('input[type="text"], input[type="search"]');

    it('the shortcut opens and closes it, and a new gallery starts without it', () => {
        render();
        toggle();
        expect(field()).not.toBeNull();
        toggle();
        expect(field()).toBeNull();

        toggle();
        if (instance) unmount(instance);
        render();
        expect(field()).toBeNull();
    });

    it('the shortcut inside the field closes it', () => {
        render();
        toggle();
        field()?.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true })
        );
        flushSync();

        expect(field()).toBeNull();
    });
});

describe('rating from the gallery with the key', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    const applyRating = vi.spyOn(marksStore, 'applyRating');

    beforeEach(() => {
        applyRating.mockReset().mockResolvedValue();
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = PATHS.map(entry);
        galleryStore.state.currentIndex = 0;
        instance = mount(GalleryView, { target });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryStore.state.source = 'folder';
        galleryCache.clear();
    });

    afterAll(() => applyRating.mockRestore());

    it.each([
        ['folder', 1],
        ['archive', 0]
    ] as const)('a file of a %s gets %i ratings', (source, ratings) => {
        galleryStore.state.source = source;
        const grid = target.querySelector('.gallery-view');
        for (const init of [{ key: 'Home' }, { key: '3', code: 'Digit3' }]) {
            grid?.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true }));
            flushSync();
        }

        expect(applyRating).toHaveBeenCalledTimes(ratings);
    });
});

describe('printing from the gallery with the key', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    const printed = vi.fn();

    beforeEach(() => {
        printed.mockClear();
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = PATHS.map(entry);
        galleryStore.state.currentIndex = 0;
        instance = mount(GalleryView, { target, props: { onBatchPrint: printed } });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryCache.clear();
    });

    function press(init: KeyboardEventInit) {
        window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
        flushSync();
    }

    it('prints the selection in gallery order', () => {
        press({ key: 'a', code: 'KeyA', ctrlKey: true });
        press({ key: 'p', code: 'KeyP', ctrlKey: true });

        expect(printed.mock.calls).toEqual([[PATHS]]);
    });

    it('opens no dialog without a selection or a focused tile', () => {
        press({ key: 'p', code: 'KeyP', ctrlKey: true });

        expect(printed).not.toHaveBeenCalled();
    });
});

/** The viewer listens to the same shortcuts and must not act on its own file, `a.jpg`. */
describe('acting on one file from the gallery with the key', () => {
    let instances: Record<string, unknown>[] = [];
    let target: HTMLElement;
    const { viewMode } = settingsStore.state;

    beforeEach(() => {
        fileActions.length = 0;
        settingsStore.state.viewMode = 'gallery';
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = PATHS.map(entry);
        galleryStore.state.currentIndex = 0;
        instances = [
            mount(KeyboardManager, {
                target,
                props: {
                    onRename: () => fileActions.push(['viewer rename', '']),
                    onDialogOpen: () => fileActions.push(['viewer saveAs', '']),
                    onOpenDesigner: () => fileActions.push(['viewer designer', '']),
                    onFileOperationProgress: () => {}
                } as never
            }),
            mount(GalleryView, {
                target,
                props: {
                    onRename: (path: string) => fileActions.push(['rename', path]),
                    onOpenWindow: (window: string, path: string) => fileActions.push([window, path])
                }
            })
        ];
        flushSync();
    });

    afterEach(() => {
        for (const instance of instances) unmount(instance);
        settingsStore.state.viewMode = viewMode;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryCache.clear();
    });

    function press(init: KeyboardEventInit, on: EventTarget = window) {
        on.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
        flushSync();
    }

    const SHORTCUTS: [string, KeyboardEventInit][] = [
        ['copy', { key: 'c', code: 'KeyC', ctrlKey: true }],
        ['copyPath', { key: 'c', code: 'KeyC', ctrlKey: true, shiftKey: true }],
        ['openInExplorer', { key: 'e', code: 'KeyE', ctrlKey: true, shiftKey: true }],
        ['rename', { key: 'F2', code: 'F2' }],
        ['saveAs', { key: 's', code: 'KeyS', ctrlKey: true }],
        ['compare', { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true }],
        ['removeBackground', { key: 'b', code: 'KeyB' }],
        ['designer', { key: 'd', code: 'KeyD' }]
    ];

    it.each(SHORTCUTS)('%s takes the focused file', (action, keys) => {
        const grid = target.querySelector('.gallery-view') ?? window;
        press({ key: 'Home' }, grid);
        press({ key: 'End' }, grid);
        press(keys);

        expect(fileActions).toEqual([[action, 'C:/photos/c.jpg']]);
    });

    it.each(SHORTCUTS)('%s takes no file of several or of none', (_action, keys) => {
        press(keys);
        press({ key: 'a', code: 'KeyA', ctrlKey: true });
        press(keys);

        expect(fileActions).toEqual([]);
    });

    it('files are copied for Explorer as one selection', () => {
        const copyAsFile = { key: 'c', code: 'KeyC', ctrlKey: true, altKey: true };

        press(copyAsFile);
        expect(fileActions).toEqual([]);

        press({ key: 'a', code: 'KeyA', ctrlKey: true });
        press(copyAsFile);
        expect(fileActions).toEqual([['copyAsFile', String(PATHS)]]);
    });

    it('the hidden viewer file is not turned', () => {
        const rotate = vi.spyOn(imageStore, 'rotate').mockResolvedValue();
        const flip = vi.spyOn(imageStore, 'flipH').mockResolvedValue();
        const turn = () => {
            press({ key: 'r', code: 'KeyR' });
            press({ key: 'h', code: 'KeyH' });
        };

        turn();
        expect(rotate).not.toHaveBeenCalled();
        expect(flip).not.toHaveBeenCalled();

        settingsStore.state.viewMode = 'viewer';
        turn();
        expect(rotate).toHaveBeenCalledOnce();
        expect(flip).toHaveBeenCalledOnce();
    });
});
