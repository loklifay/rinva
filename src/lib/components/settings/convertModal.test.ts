import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount, tick } from 'svelte';
import ConvertModal from './ConvertModal.svelte';
import { galleryStore } from '#lib/stores/gallery.svelte.js';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    // `ToggleGroup` measures the selected format backing with it.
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

const conversions: number[] = [];
vi.mock('#lib/services/file-transfer.svelte.js', async (original) => ({
    ...(await original<typeof import('#lib/services/file-transfer.svelte.js')>()),
    chooseSaveTarget: () => Promise.resolve('C:/photos/a.png'),
    writeResolvingConflict: () => {
        conversions.push(1);
        return new Promise(() => {});
    }
}));

const cancelled: number[] = [];
vi.mock('#lib/services/batch-cancel.js', () => ({
    nextBatchId: () => 42,
    cancelBatch: (id: number) => cancelled.push(id)
}));

describe('convert dialog', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = [
            {
                path: 'C:/photos/a.jpg',
                name: 'a.jpg',
                extension: 'jpg',
                size: 1,
                modified: 1,
                created: 1,
                isRaw: false,
                isArchive: false
            }
        ];
        galleryStore.state.currentIndex = 0;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
    });

    async function settle() {
        for (let round = 0; round < 10; round++) await tick();
        flushSync();
    }

    it('a running conversion is stopped from the overlay that covers the form', async () => {
        instance = mount(ConvertModal, { target, props: { open: true } });
        await settle();
        [...target.querySelectorAll('button')]
            .find((button) => button.textContent?.trim() === 'convert.convert')
            ?.click();
        await settle();
        expect(conversions).toHaveLength(1);

        target.querySelector<HTMLButtonElement>('.modal-busy button')?.click();

        expect(cancelled).toEqual([42]);
    });
});
