import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PrintPreviewPage } from '#lib/services/tauri/fileService.js';
import PrintDialog from './PrintDialog.svelte';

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

const previews: { resolve: (page: PrintPreviewPage) => void }[] = [];
const mockPreview = vi.fn(
    (..._args: unknown[]) => new Promise<PrintPreviewPage>((resolve) => previews.push({ resolve }))
);

vi.mock('#lib/services/tauri/index.js', () => ({
    getPrinters: () => Promise.resolve([{ name: 'Office', isDefault: true, isOnline: true }]),
    previewPrintPage: (...args: unknown[]) => mockPreview(...args),
    generateThumbnail: () => new Promise(() => {}),
    printImages: vi.fn()
}));

vi.mock('#lib/services/thumbnail-cache.js', () => ({ discardThumbUrl: vi.fn() }));

const ITEMS = [{ path: 'C:/a.png' }, { path: 'C:/b.png' }, { path: 'C:/c.png' }];

/**
 * The preview requests one sheet from the backend, and only on a layout edit, since each request
 * reads the dimensions and captions of the sheet images.
 */
describe('print preview', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        previews.length = 0;
        mockPreview.mockClear();
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    async function open() {
        instance = mount(PrintDialog, { target, props: { open: true, items: ITEMS } });
        flushSync();
        await vi.waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(1));
    }

    async function answer(index: number, page: number, pageCount: number) {
        previews[index].resolve({ page, pageCount, cells: [] });
        await Promise.resolve();
        await Promise.resolve();
        flushSync();
    }

    function checkbox(label: string): HTMLInputElement {
        const field = Array.from(document.querySelectorAll('label'))
            .find((node) => node.textContent?.trim() === label)
            ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!field) throw new Error(`checkbox ${label} not found`);
        return field;
    }

    function setMargin(value: string) {
        const field = document.querySelector<HTMLInputElement>('input[max="50"]');
        if (!field) throw new Error('margin field not found');
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
    }

    it('grayscale does not recompute the sheet', async () => {
        await open();
        await answer(0, 0, 3);

        checkbox('print.grayscale').click();
        flushSync();
        await Promise.resolve();

        expect(mockPreview).toHaveBeenCalledTimes(1);
    });

    it('the next request waits for the running one and uses the latest fields', async () => {
        await open();

        setMargin('20');
        setMargin('30');
        expect(mockPreview).toHaveBeenCalledTimes(1);

        await answer(0, 0, 3);
        await vi.waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(2));
        const [, layout] = mockPreview.mock.calls[1] as [unknown, { margins: { top: number } }];
        expect(layout.margins.top).toBe(30);
    });

    it('a sheet moved by the backend to the last one is not requested again', async () => {
        await open();
        await answer(0, 0, 3);

        const next = document.querySelector<HTMLButtonElement>('button[title="print.nextPage"]');
        next?.click();
        flushSync();
        await vi.waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(2));
        expect(mockPreview.mock.calls[1][4]).toBe(1);

        await answer(1, 0, 1);
        await Promise.resolve();
        flushSync();

        expect(mockPreview).toHaveBeenCalledTimes(2);
    });
});
