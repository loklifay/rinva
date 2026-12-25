import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { GroupDeletion } from '#lib/services/tauri/duplicatesService.js';
import DuplicatesModal from './DuplicatesModal.svelte';
import { duplicatesStore } from '#lib/stores/duplicates.svelte.js';
import { overlayLayer } from '#lib/stores/overlay.svelte.js';

// jsdom lacks matchMedia (queried by `svelte/motion` on load), IntersectionObserver and
// ResizeObserver. Intersection observers are kept so a test can move tiles into view.
const { intersectionObservers } = vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    class InertObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    const intersectionObservers: RecordingObserver[] = [];
    class RecordingObserver extends InertObserver {
        readonly callback: (entries: unknown[], observer: unknown) => void;
        constructor(callback: (entries: unknown[], observer: unknown) => void) {
            super();
            this.callback = callback;
            intersectionObservers.push(this);
        }
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', {
        writable: true,
        value: RecordingObserver
    });
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
    return { intersectionObservers };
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
            cb('en');
            return () => {};
        }
    }
}));

const cancelBatch = vi.fn();
vi.mock('#lib/services/batch-cancel.js', () => ({
    nextBatchId: () => 1,
    cancelBatch: (...ids: number[]) => cancelBatch(...ids)
}));

/** Holds the progress subscription, to test the window before the sweep reaches the backend. */
let subscription: Promise<void> | null = null;
vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => {
        await subscription;
        return () => {};
    },
    emit: async () => {}
}));

vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: {
        state: { directory: 'C:/photos' },
        syncDirectory: async () => {}
    }
}));

/** A sweep that never finishes, to test the window while it runs. */
let releaseScan: ((groups?: unknown[]) => void) | null = null;
const deleteDuplicates = vi.fn();
/** Revisions the backend no longer finds on disk. */
const changedSinceScan = new Set<string>();
const previewRequests: string[] = [];
/** Set by a test that answers thumbnail requests itself. */
let heldPreviews: (() => void)[] | null = null;
vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: (path: string) => path,
    invoke: (command: string, args: Record<string, unknown>) => {
        if (command === 'scan_duplicates') {
            return new Promise((resolve) => {
                releaseScan = (groups = []) => resolve({ groups, unreadFolders: 0 });
            });
        }
        if (command === 'delete_duplicates') {
            const groups = args.groups as GroupDeletion[];
            deleteDuplicates(groups.flatMap((group) => group.delete.map(({ path }) => path)));
            const changed = (copies: GroupDeletion['keep']) =>
                copies.filter(({ revision }) => changedSinceScan.has(revision));
            const stale = groups.filter((group) => changed(group.keep).length > 0);
            const outdated = groups.flatMap((group) =>
                changed(stale.includes(group) ? group.keep : group.delete)
            );
            return Promise.resolve({
                failed: [],
                outdated: outdated.map(({ path }) => path),
                withheld: stale.flatMap((group) => group.delete.map(({ path }) => path)),
                sidecarFailures: []
            });
        }
        if (command === 'load_image') {
            return Promise.resolve({ data: `blob:${args.path}`, width: 400, height: 300 });
        }
        if (command === 'generate_thumbnail') {
            previewRequests.push(args.path as string);
            if (heldPreviews) {
                const held = heldPreviews;
                return new Promise((_, reject) => held.push(() => reject(new Error('held'))));
            }
            return Promise.reject(new Error('thumbnails are not needed in these tests'));
        }
        return Promise.resolve([]);
    }
}));

function image(name: string, rank: number) {
    return {
        path: `C:/photos/${name}`,
        name,
        size: 1000,
        modified: 0,
        width: 400,
        height: 300,
        isBest: rank === 0,
        rank,
        revision: `rev:C:/photos/${name}`,
        epoch: '0',
        sidecars: { fullName: null, baseName: null }
    };
}

/** Two groups: a pair of identical files and three similar frames. */
const GROUPS = [
    {
        id: 1,
        matchType: 'exact',
        similarity: 100,
        images: [image('a.jpg', 0), image('b.jpg', 1)]
    },
    {
        id: 2,
        matchType: 'similar',
        similarity: 92,
        images: [image('c.png', 0), image('d.png', 1), image('e.png', 2)]
    }
];

describe('duplicate search window', () => {
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        cancelBatch.mockClear();
        deleteDuplicates.mockClear();
        changedSinceScan.clear();
        previewRequests.length = 0;
        heldPreviews = null;
        intersectionObservers.length = 0;
        releaseScan = null;
        subscription = null;
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        releaseScan?.();
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render() {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(DuplicatesModal, { target, props: { open: true } });
        flushSync();
        return target;
    }

    function closeButton(): HTMLButtonElement {
        const button = document.querySelector<HTMLButtonElement>('.modal-header .close-button');
        if (!button) throw new Error('the close button is missing from the window markup');
        return button;
    }

    function button(label: string, root: ParentNode = document): HTMLButtonElement {
        const found = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
            (candidate) => candidate.textContent?.trim() === label
        );
        if (!found) throw new Error(`the "${label}" button is missing from the markup`);
        return found;
    }

    function startScan() {
        releaseScan = null;
        button('duplicates.scan').click();
        flushSync();
    }

    async function scanWithResults() {
        render();
        startScan();
        await vi.waitFor(() => expect(releaseScan).not.toBeNull());
        releaseScan?.(structuredClone(GROUPS));
        await vi.waitFor(() => expect(duplicatesStore.groups).toHaveLength(2));
        flushSync();
    }

    function confirmDialog(): HTMLElement {
        const dialog = Array.from(document.querySelectorAll<HTMLElement>('.modal')).find((modal) =>
            modal.querySelector('.confirm-message')
        );
        if (!dialog) throw new Error('the confirmation dialog is missing');
        return dialog;
    }

    function press(key: string, code = '') {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true }));
        flushSync();
    }

    function shownName(): string | null | undefined {
        return document.querySelector('.viewer .info-name')?.textContent;
    }

    it('closes with the close button', () => {
        render();
        expect(document.querySelector('.modal-backdrop')).not.toBeNull();

        closeButton().click();
        flushSync();

        expect(document.querySelector('.modal-backdrop')).toBeNull();
    });

    it('keeps the close button available during the scan', async () => {
        render();
        startScan();
        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(true));
        flushSync();

        expect(closeButton().disabled).toBe(false);
    });

    it('aborts the scan on close', async () => {
        render();
        startScan();
        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(true));
        flushSync();

        closeButton().click();
        flushSync();

        expect(cancelBatch).toHaveBeenCalled();
        expect(document.querySelector('.modal-backdrop')).toBeNull();
    });

    /* The backend ignores a cancellation for a scan it has not registered yet. */
    it('a stop pressed before the sweep starts keeps it from starting', async () => {
        let subscribe = () => {};
        subscription = new Promise((resolve) => (subscribe = resolve));
        render();
        startScan();
        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(true));
        flushSync();

        button('duplicates.stop').click();
        subscribe();

        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(false));
        expect(releaseScan).toBeNull();
    });

    /* Cancelling does not stop a response in flight; its groups must not reappear on reopen. */
    it('ignores a scan response that arrives after closing', async () => {
        render();
        startScan();
        await vi.waitFor(() => expect(releaseScan).not.toBeNull());

        closeButton().click();
        flushSync();
        releaseScan?.(structuredClone(GROUPS));

        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(false));
        expect(duplicatesStore.groups).toHaveLength(0);
    });

    /* Escape and a backdrop click close the window without the button handler. */
    it('cleans up state on every close path', async () => {
        render();
        startScan();
        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(true));
        flushSync();

        const backdrop = document.querySelector('.modal-backdrop');
        backdrop?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        flushSync();

        expect(cancelBatch).toHaveBeenCalled();
        expect(document.querySelector('.modal-backdrop')).toBeNull();
    });

    it('deletes nothing without consent in the confirmation dialog', async () => {
        await scanWithResults();
        duplicatesStore.selectAllNonBest();
        flushSync();

        button('duplicates.deleteSelected').click();
        flushSync();
        button('common.cancel', confirmDialog()).click();
        flushSync();

        expect(deleteDuplicates).not.toHaveBeenCalled();
        expect(duplicatesStore.selectedCount).toBe(3);
    });

    it('confirmation sends exactly the marked copies to the trash', async () => {
        await scanWithResults();
        duplicatesStore.selectAllNonBest();
        flushSync();

        button('duplicates.deleteSelected').click();
        flushSync();
        button('dialogs.confirmDelete', confirmDialog()).click();
        flushSync();

        await vi.waitFor(() => expect(deleteDuplicates).toHaveBeenCalled());
        expect(deleteDuplicates.mock.calls[0][0]).toEqual([
            'C:/photos/b.jpg',
            'C:/photos/d.png',
            'C:/photos/e.png'
        ]);
    });

    it('a copy changed since the scan leaves the results without counting as deleted', async () => {
        await scanWithResults();
        changedSinceScan.add('rev:C:/photos/d.png');
        duplicatesStore.toggleSelection('C:/photos/b.jpg');
        duplicatesStore.toggleSelection('C:/photos/d.png');

        const outcome = await duplicatesStore.deleteSelected();

        expect(deleteDuplicates.mock.calls[0][0]).toEqual(['C:/photos/b.jpg', 'C:/photos/d.png']);
        expect(outcome).toEqual({ deleted: 1, failed: 0, outdated: 1, withheld: 0 });
        expect(duplicatesStore.groups.flatMap((g) => g.images.map((img) => img.name))).toEqual([
            'c.png',
            'e.png'
        ]);
    });

    it('a copy to keep that changed since the scan leaves the results and nothing is deleted', async () => {
        await scanWithResults();
        changedSinceScan.add('rev:C:/photos/c.png');
        duplicatesStore.toggleSelection('C:/photos/d.png');

        const outcome = await duplicatesStore.deleteSelected();

        expect(outcome).toEqual({ deleted: 0, failed: 0, outdated: 0, withheld: 1 });
        const similar = duplicatesStore.groups.find((group) => group.id === 2);
        expect(similar?.images.map((img) => [img.name, img.isBest])).toEqual([
            ['d.png', true],
            ['e.png', false]
        ]);
    });

    /// The equal copies leave the choice entirely to the backend ranking.
    it('deleting the best copy passes the mark to the next survivor by rank', async () => {
        await scanWithResults();
        duplicatesStore.toggleSelection('C:/photos/c.png');

        await duplicatesStore.deleteSelected();

        const similar = duplicatesStore.groups.find((group) => group.id === 2);
        expect(similar?.images.map((img) => [img.name, img.isBest])).toEqual([
            ['d.png', true],
            ['e.png', false]
        ]);
    });

    /// Previews are requested before deletion and may arrive after it.
    it('returns the preview of a copy deleted before its delivery', async () => {
        await scanWithResults();
        duplicatesStore.toggleSelection('C:/photos/b.jpg');
        await duplicatesStore.deleteSelected();
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        duplicatesStore.setPreview('C:/photos/b.jpg', 'blob:b', duplicatesStore.scanToken);

        expect(revoke).toHaveBeenCalledWith('blob:b');
    });

    function approach(...names: string[]) {
        for (const tile of document.querySelectorAll('.tile')) {
            if (!names.includes(tile.querySelector('.tile-name')?.textContent ?? '')) continue;
            for (const observer of intersectionObservers) {
                observer.callback([{ target: tile, isIntersecting: true }], observer);
            }
        }
    }

    it('requests previews only for the tiles that approach the viewport', async () => {
        await scanWithResults();

        approach('d.png');

        await vi.waitFor(() => expect(previewRequests).toEqual(['C:/photos/d.png']));
    });

    it('previews of a new scan load once the requests of the previous one end', async () => {
        const held: (() => void)[] = [];
        heldPreviews = held;
        await scanWithResults();
        approach('a.jpg', 'b.jpg', 'c.png', 'd.png');
        await vi.waitFor(() => expect(held).toHaveLength(4));

        startScan();
        await vi.waitFor(() => expect(releaseScan).not.toBeNull());
        releaseScan?.(structuredClone(GROUPS));
        await vi.waitFor(() => expect(duplicatesStore.groups).toHaveLength(2));
        flushSync();
        approach('e.png');
        expect(previewRequests).toHaveLength(4);

        held[0]();

        await vi.waitFor(() => expect(previewRequests.at(-1)).toBe('C:/photos/e.png'));
    });

    it('a stop pressed while the answer is on its way drops the answer', async () => {
        render();
        startScan();
        await vi.waitFor(() => expect(releaseScan).not.toBeNull());

        button('duplicates.stop').click();
        releaseScan?.(structuredClone(GROUPS));

        await vi.waitFor(() => expect(duplicatesStore.scanning).toBe(false));
        expect(duplicatesStore.groups).toHaveLength(0);
    });

    it('a reopened window does not show the outcome of the previous search', async () => {
        const layer = overlayLayer('duplicates');
        layer.open = true;
        instance = mount(DuplicatesModal, {
            target: document.body,
            props: {
                get open() {
                    return layer.open;
                },
                set open(value: boolean) {
                    layer.open = value;
                }
            }
        });
        flushSync();
        startScan();
        await vi.waitFor(() => expect(releaseScan).not.toBeNull());
        releaseScan?.([]);
        await vi.waitFor(() => {
            flushSync();
            expect(document.querySelector('.empty-title')?.textContent).toBe(
                'duplicates.noResults'
            );
        });

        closeButton().click();
        flushSync();
        layer.open = true;
        flushSync();

        expect(document.querySelector('.empty-title')?.textContent).toBe('duplicates.idleTitle');
        layer.open = false;
    });

    it('revokes the oldest previews over the budget and spares the ones still shown', async () => {
        await scanWithResults();
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });
        for (const name of ['a.jpg', 'b.jpg', 'c.png', 'd.png', 'e.png']) {
            duplicatesStore.setPreview(
                `C:/photos/${name}`,
                `blob:${name}`,
                duplicatesStore.scanToken
            );
        }

        duplicatesStore.trimPreviews(2, (path) => path === 'C:/photos/a.jpg');

        expect(revoke.mock.calls.map(([url]) => url)).toEqual([
            'blob:b.jpg',
            'blob:c.png',
            'blob:d.png'
        ]);
        expect(duplicatesStore.previewOf('C:/photos/a.jpg')).toBe('blob:a.jpg');
        expect(duplicatesStore.previewOf('C:/photos/e.png')).toBe('blob:e.png');
    });

    it('the delete bar is available only when copies are marked', async () => {
        await scanWithResults();
        const bar = () => document.querySelector('.selection-bar') as HTMLElement;
        expect(bar().inert).toBe(true);

        duplicatesStore.toggleSelection('C:/photos/b.jpg');
        flushSync();
        expect(bar().inert).toBe(false);

        bar().querySelector<HTMLButtonElement>('[aria-label="duplicates.clearSelection"]')?.click();
        flushSync();
        expect(bar().inert).toBe(true);
    });

    /// "Select all duplicates" spares the best copy, but tile clicks can mark a whole group.
    it('warns when all copies of a group are marked and deletes them all', async () => {
        await scanWithResults();
        duplicatesStore.selectAllNonBest();
        flushSync();

        button('duplicates.deleteSelected').click();
        flushSync();
        expect(confirmDialog().querySelector('.confirm-warning')).toBeNull();

        button('common.cancel', confirmDialog()).click();
        duplicatesStore.toggleSelection('C:/photos/a.jpg');
        flushSync();
        button('duplicates.deleteSelected').click();
        flushSync();

        expect(confirmDialog().querySelector('.confirm-warning')?.textContent).toContain(
            'duplicates.wipedWarning'
        );

        const outcome = await duplicatesStore.deleteSelected();

        expect(outcome.deleted).toBe(4);
        expect(deleteDuplicates.mock.calls[0][0]).toContain('C:/photos/a.jpg');
    });

    /// All copies share one folder.
    it('marking by folder does not wipe out a whole group', async () => {
        await scanWithResults();

        button('duplicates.rules.byFolder').click();
        flushSync();
        document
            .querySelector<HTMLButtonElement>('.folder-rule button[title="C:/photos"]')
            ?.click();
        flushSync();
        button('duplicates.rules.apply').click();
        flushSync();

        expect(duplicatesStore.selectedCount).toBe(3);
        expect(duplicatesStore.isSelected('C:/photos/a.jpg')).toBe(false);
        expect(duplicatesStore.isSelected('C:/photos/c.png')).toBe(false);
    });

    it('undoing auto-select restores the marks made by hand', async () => {
        await scanWithResults();
        duplicatesStore.toggleSelection('C:/photos/e.png');

        button('duplicates.selectAll').click();
        flushSync();
        button('duplicates.rules.keepNewest').click();
        flushSync();
        document.querySelector<HTMLButtonElement>('[aria-label="duplicates.rules.undo"]')?.click();
        flushSync();

        expect(Array.from(duplicatesStore.selectedForDeletion)).toEqual(['C:/photos/e.png']);
        expect(duplicatesStore.appliedRule).toBeNull();
    });

    it('the viewer cycles through copies and switches groups with the up and down arrows', async () => {
        await scanWithResults();

        button('duplicates.viewer.open').click();
        flushSync();
        expect(shownName()).toBe('a.jpg');

        press('ArrowRight');
        expect(shownName()).toBe('b.jpg');
        press('ArrowRight');
        expect(shownName()).toBe('a.jpg');

        press('ArrowDown');
        expect(shownName()).toBe('c.png');
        press('3', 'Digit3');
        expect(shownName()).toBe('e.png');
    });

    it('Space in the viewer marks the shown copy and unmarks it', async () => {
        await scanWithResults();
        button('duplicates.viewer.open').click();
        flushSync();
        press('ArrowRight');

        press(' ');
        expect(duplicatesStore.isSelected('C:/photos/b.jpg')).toBe(true);
        press(' ');
        expect(duplicatesStore.isSelected('C:/photos/b.jpg')).toBe(false);
    });

    /// The viewer stacks over the duplicates window.
    it('Escape closes the viewer while the duplicates window stays open', async () => {
        await scanWithResults();
        button('duplicates.viewer.open').click();
        flushSync();

        press('Escape');

        expect(document.querySelector('.viewer')).toBeNull();
        expect(document.querySelector('.modal-backdrop')).not.toBeNull();
        expect(duplicatesStore.groups).toHaveLength(2);
    });
});
