import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PrintPreviewPage } from '#lib/services/tauri/fileService.js';
import { overlayLayer } from '#lib/stores/overlay.svelte.js';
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

const thumbnails: { path: string; resolve: (result: { data: string }) => void }[] = [];
const mockPrint = vi.fn();

const mockPrinters = vi.fn();

const mockDpi = vi.fn((..._args: unknown[]) => Promise.resolve({ x: 600, y: 600 }));

vi.mock('#lib/services/tauri/index.js', () => ({
    getPrinters: () => mockPrinters(),
    getPrinterDpi: (...args: unknown[]) => mockDpi(...args),
    previewPrintPage: (...args: unknown[]) => mockPreview(...args),
    generateThumbnail: (path: string) =>
        new Promise((resolve) => thumbnails.push({ path, resolve })),
    printImages: (...args: unknown[]) => mockPrint(...args)
}));

const mockDiscard = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/thumbnail-cache.js', () => ({ discardThumbUrl: mockDiscard }));

const mockToast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: mockToast }));

const mockContentChanged = vi.hoisted(() => vi.fn());
vi.mock('#lib/stores/image.svelte.js', () => ({
    imageStore: { contentChanged: mockContentChanged }
}));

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
        thumbnails.length = 0;
        mockPreview.mockClear();
        mockDiscard.mockClear();
        mockPrint.mockReset();
        mockPrinters.mockReset();
        mockPrinters.mockResolvedValue([{ name: 'Office', isDefault: true, isOnline: true }]);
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

    async function answer(index: number, page: number, pageCount: number, shown: number[] = []) {
        const cells = shown.map((item) => ({
            item,
            image: { x: 0, y: 0, width: 10, height: 10 },
            rotated: false,
            cover: false,
            caption: null
        }));
        previews[index].resolve({ page, pageCount, cells });
        await Promise.resolve();
        await Promise.resolve();
        flushSync();
    }

    async function deliverThumbnail(path: string, url: string) {
        thumbnails.find((request) => request.path === path)?.resolve({ data: url });
        await Promise.resolve();
        await Promise.resolve();
        flushSync();
    }

    function button(label: string): HTMLButtonElement {
        const found = Array.from(document.querySelectorAll('button')).find(
            (node) => node.textContent?.trim() === label || node.title === label
        );
        if (!found) throw new Error(`button ${label} not found`);
        return found;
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

    it('another sheet releases the thumbnails of the previous one', async () => {
        await open();
        await answer(0, 0, 2, [0]);
        await deliverThumbnail('C:/a.png', 'blob:a');

        button('print.nextPage').click();
        flushSync();
        await vi.waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(2));
        await answer(1, 1, 2, [1]);

        expect(mockDiscard).toHaveBeenCalledWith('blob:a');
        expect(thumbnails.map((request) => request.path)).toEqual(['C:/a.png', 'C:/b.png']);
    });

    it('closing releases the thumbnails and those still on the way', async () => {
        await open();
        await answer(0, 0, 1, [0, 1]);
        await deliverThumbnail('C:/a.png', 'blob:a');

        button('common.cancel').click();
        flushSync();
        await deliverThumbnail('C:/b.png', 'blob:b');

        expect(mockDiscard.mock.calls.map(([url]) => url)).toEqual(['blob:a', 'blob:b']);
    });

    it('a paper the driver put in place of the chosen one is reported instead of success', async () => {
        mockPrint.mockResolvedValueOnce({ widthMm: 215.9, heightMm: 279.4 });
        mockToast.success.mockClear();
        mockToast.warning.mockClear();
        await open();
        await vi.waitFor(() => expect(button('print.printButton').disabled).toBe(false));

        button('print.printButton').click();

        await vi.waitFor(() => expect(mockToast.warning).toHaveBeenCalledTimes(1));
        expect(mockToast.warning).toHaveBeenCalledWith('print.paperSubstituted');
        expect(mockToast.success).not.toHaveBeenCalled();
    });

    function choose(label: string, option: string) {
        Element.prototype.scrollIntoView = vi.fn();
        document.querySelector<HTMLElement>(`[aria-label="${label}"]`)?.click();
        flushSync();
        const found = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
            (node) => node.textContent?.trim() === option
        );
        if (!found) throw new Error(`option ${option} not found`);
        found.click();
        flushSync();
    }

    describe('with two printers', () => {
        interface DpiReply {
            printer: unknown;
            resolve: (dpi: { x: number; y: number }) => void;
            reject: (reason: unknown) => void;
        }
        const replies: DpiReply[] = [];

        beforeEach(async () => {
            replies.length = 0;
            mockDpi.mockImplementation(
                (printer) =>
                    new Promise((resolve, reject) => replies.push({ printer, resolve, reject }))
            );
            mockPrinters.mockResolvedValue([
                { name: 'Office', isDefault: true, isOnline: true },
                { name: 'Photo', isDefault: false, isOnline: true }
            ]);
            await open();
            await answer(0, 0, 3);
            await vi.waitFor(() => expect(button('print.printButton').disabled).toBe(false));
        });

        afterEach(() => {
            mockDpi.mockReset();
            mockDpi.mockImplementation(() => Promise.resolve({ x: 600, y: 600 }));
        });

        async function settledDpi(): Promise<unknown> {
            let answered = 0;
            while (answered < previews.length) {
                answered = previews.length;
                await answer(answered - 1, 0, 3);
                await new Promise((resolve) => setTimeout(resolve));
            }
            return mockPreview.mock.lastCall?.[5];
        }

        async function measureOffice() {
            choose('print.scale', 'print.actual');
            replies[0].resolve({ x: 600, y: 600 });
            expect(await settledDpi()).toEqual({ x: 600, y: 600 });
        }

        it('a printer that has not answered is not previewed at the resolution of another', async () => {
            await measureOffice();

            choose('print.printer', 'Photo');
            expect(await settledDpi()).toBeNull();

            replies[1].resolve({ x: 300, y: 300 });
            expect(await settledDpi()).toEqual({ x: 300, y: 300 });
        });

        it('a printer that fails to answer is previewed at the standard resolution', async () => {
            const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
            await measureOffice();

            choose('print.printer', 'Photo');
            replies[1].reject(new Error('offline'));

            expect(await settledDpi()).toBeNull();
            logged.mockRestore();
        });

        it('another paper is not previewed at the resolution of the previous one', async () => {
            await measureOffice();

            choose('print.paperSize', '10x15');

            expect(await settledDpi()).toBeNull();
        });

        it('a late answer of a printer left while fitting to the page is ignored', async () => {
            choose('print.scale', 'print.actual');
            choose('print.scale', 'print.fit');
            choose('print.printer', 'Photo');
            replies[0].resolve({ x: 600, y: 600 });
            await settledDpi();

            choose('print.scale', 'print.actual');

            expect(replies[1].printer).toBe('Photo');
            expect(await settledDpi()).toBeNull();
        });
    });

    it('a file changed after the dialog opened is reported and reread', async () => {
        mockPrint.mockRejectedValueOnce({
            code: 'file.outdated',
            params: { name: 'a.png' },
            detail: 'C:/a.png is no longer the expected version'
        });
        mockToast.error.mockClear();
        const items = [{ path: 'C:/a.png', revision: '1.2.3.4' }];
        instance = mount(PrintDialog, { target, props: { open: true, items } });
        flushSync();
        await vi.waitFor(() => expect(button('print.printButton').disabled).toBe(false));

        button('print.printButton').click();

        await vi.waitFor(() => expect(mockToast.error).toHaveBeenCalledTimes(1));
        expect(mockToast.error).toHaveBeenCalledWith('print.fileChanged');
        expect(mockContentChanged.mock.calls).toEqual([['C:/a.png']]);
    });

    it('actual size is previewed at the resolution of the printer', async () => {
        mockDpi.mockClear();
        await open();
        await answer(0, 0, 3);
        await vi.waitFor(() => expect(button('print.printButton').disabled).toBe(false));
        expect(mockDpi).not.toHaveBeenCalled();

        choose('print.scale', 'print.actual');
        await vi.waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(2));
        await answer(1, 0, 3);

        await vi.waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(3));
        expect(mockDpi).toHaveBeenCalledWith('Office', 'portrait', 210, 297);
        expect(mockPreview.mock.calls[2][5]).toEqual({ x: 600, y: 600 });
    });

    it('a reopened dialog prints only to a printer from its own list', async () => {
        const replies: ((printers: unknown[]) => void)[] = [];
        mockPrinters.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
        const layer = overlayLayer('print');
        const setOpen = (value: boolean) => {
            layer.open = value;
            flushSync();
        };
        const props = {
            items: ITEMS,
            get open() {
                return layer.open;
            },
            set open(value: boolean) {
                layer.open = value;
            }
        };
        instance = mount(PrintDialog, { target, props });
        setOpen(true);
        setOpen(false);
        setOpen(true);
        expect(replies).toHaveLength(2);

        replies[1]([{ name: 'New', isDefault: true, isOnline: true }]);
        await vi.waitFor(() => expect(button('print.printButton').disabled).toBe(false));
        replies[0]([{ name: 'Old', isDefault: true, isOnline: true }]);
        await Promise.resolve();
        await Promise.resolve();
        flushSync();
        mockPrint.mockResolvedValueOnce(null);
        button('print.printButton').click();

        await vi.waitFor(() => expect(mockPrint).toHaveBeenCalledTimes(1));
        expect(mockPrint.mock.calls[0][1]).toMatchObject({ printerName: 'New' });
        await vi.waitFor(() => expect(layer.open).toBe(false));

        setOpen(true);
        expect(button('print.printButton').disabled).toBe(true);
    });
});
