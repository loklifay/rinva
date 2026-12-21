import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import CompareView from './CompareView.svelte';

// jsdom lacks matchMedia (queried by `svelte/motion` on load) and ResizeObserver (which
// measures each compared frame).
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    class InertObserver {
        observe() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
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

vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: (path: string) => `converted:${path}`,
    invoke: async () => ({})
}));

vi.mock('#lib/services/tauri/imageService.js', () => ({
    loadImage: async (path: string) => {
        if (path === 'C:/photos/g.jpg') throw new Error('unreadable');
        return { data: `asset:${path}`, width: 10, height: 10, format: 'png', vector: false };
    }
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: toastError } }));

// The list is inside the factory because `vi.mock` is hoisted above module declarations.
vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: {
        state: {
            images: ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg', 'g.jpg', 'h.cbz'].map(
                (name) => ({
                    path: `C:/photos/${name}`,
                    name,
                    isArchive: name.endsWith('.cbz')
                })
            )
        }
    }
}));

describe('image comparison', () => {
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

    function render() {
        instance = mount(CompareView, {
            target,
            props: {
                leftImagePath: 'C:/photos/a.jpg',
                leftImageData: 'asset:C:/photos/a.jpg',
                onClose: () => {}
            }
        });
        flushSync();
    }

    function pickerButtons(): HTMLButtonElement[] {
        return Array.from(target.querySelectorAll('.image-pick-btn'));
    }

    /** Adds a frame by name; `loadImage` is a promise, so a microtask tick is needed. */
    async function add(name: string) {
        const openPicker = Array.from(target.querySelectorAll('button')).find((button) =>
            button.textContent?.includes('compare.add')
        );
        openPicker?.click();
        flushSync();
        pickerButtons()
            .find((button) => button.textContent?.trim() === name)
            ?.click();
        await Promise.resolve();
        await Promise.resolve();
        flushSync();
    }

    function panes(): HTMLElement[] {
        return Array.from(target.querySelectorAll('.compare-grid .compare-panel'));
    }

    function grid(): HTMLElement | null {
        return target.querySelector('.compare-grid');
    }

    function modeOption(label: string): HTMLButtonElement | undefined {
        return Array.from(target.querySelectorAll<HTMLButtonElement>('.mode-btn')).find((button) =>
            button.textContent?.includes(label)
        );
    }

    it('the open frame is shown immediately and the second is picked from the list', () => {
        render();

        expect(target.querySelector('.picker.inline')).not.toBeNull();
        expect(pickerButtons().map((button) => button.textContent?.trim())).not.toContain('a.jpg');
    });

    it('an archive is not offered, since it has no frame of its own', () => {
        render();

        expect(pickerButtons().map((button) => button.textContent?.trim())).not.toContain('h.cbz');
    });

    it('a frame that fails to load is reported and the picker stays open', async () => {
        render();
        await add('b.jpg');

        await add('g.jpg');

        expect(toastError).toHaveBeenCalledTimes(1);
        expect(target.querySelector('.picker-sheet')).not.toBeNull();
        expect(panes()).toHaveLength(2);
    });

    it('an added frame produces a grid of two panes', async () => {
        render();

        await add('b.jpg');

        expect(panes()).toHaveLength(2);
        expect(grid()?.style.getPropertyValue('--compare-columns')).toBe('2');
        expect(grid()?.style.getPropertyValue('--compare-rows')).toBe('1');
    });

    it('the fourth frame moves the grid to two rows', async () => {
        render();

        await add('b.jpg');
        await add('c.jpg');
        await add('d.jpg');

        expect(panes()).toHaveLength(4);
        expect(grid()?.style.getPropertyValue('--compare-columns')).toBe('2');
        expect(grid()?.style.getPropertyValue('--compare-rows')).toBe('2');
    });

    it('adding is unavailable after the sixth frame', async () => {
        render();

        for (const name of ['b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg']) {
            await add(name);
        }

        expect(panes()).toHaveLength(6);
        const openPicker = Array.from(target.querySelectorAll('button')).find((button) =>
            button.textContent?.includes('compare.add')
        );
        expect(openPicker?.disabled).toBe(true);
    });

    it('overlay and difference are available only with two frames', async () => {
        render();

        await add('b.jpg');
        expect(modeOption('compare.overlay')?.disabled).toBe(false);
        expect(modeOption('compare.difference')?.disabled).toBe(false);

        await add('c.jpg');
        expect(modeOption('compare.overlay')?.disabled).toBe(true);
        expect(modeOption('compare.difference')?.disabled).toBe(true);
    });

    it('the third frame returns the mode to the grid', async () => {
        render();

        await add('b.jpg');
        modeOption('compare.difference')?.click();
        flushSync();
        expect(target.querySelector('.overlay-panel')).not.toBeNull();

        await add('c.jpg');

        expect(target.querySelector('.overlay-panel')).toBeNull();
        expect(panes()).toHaveLength(3);
    });

    it('an added frame is removed by its own button, the open one is not', async () => {
        render();

        await add('b.jpg');
        const removals = target.querySelectorAll('.panel-remove');
        expect(removals).toHaveLength(1);

        (removals[0].querySelector('button') as HTMLButtonElement).click();
        flushSync();

        expect(target.querySelector('.picker.inline')).not.toBeNull();
    });
});
