import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PngBytes } from '#lib/types/designer.js';
import ExportDialog from './ExportDialog.svelte';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    // `ToggleGroup` re-measures its backing with it.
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

const measured: { resolve: (bytes: number) => void }[] = [];
const mockMeasure = vi.fn(() => new Promise<number>((resolve) => measured.push({ resolve })));
const mockRelease = vi.fn(() => Promise.resolve());

vi.mock('#lib/services/tauri/index.js', () => ({
    measureDesignerImage: (...args: unknown[]) => mockMeasure(...(args as [])),
    releaseDesignerMeasure: () => mockRelease()
}));

vi.mock('#lib/services/diagnostics.js', () => ({ logWarning: vi.fn() }));

const PNG = new Uint8Array([1, 2, 3]) as unknown as PngBytes;

describe('export size measurement', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let getPng: Mock<(size: { width: number; height: number }) => Promise<PngBytes>>;

    beforeEach(() => {
        vi.useFakeTimers();
        measured.length = 0;
        mockMeasure.mockClear();
        getPng = vi.fn<(size: { width: number; height: number }) => Promise<PngBytes>>();
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    function open(metadata = {}, onexport: (...args: unknown[]) => void = () => {}) {
        instance = mount(ExportDialog, {
            target,
            props: {
                open: true,
                width: 400,
                height: 200,
                getPng,
                revision: 7,
                metadata,
                onexport
            }
        });
        flushSync();
    }

    function scaleField(): HTMLInputElement {
        const field = document.querySelector<HTMLInputElement>('input[type="number"]');
        if (!field) throw new Error('no scale field');
        return field;
    }

    function setScale(value: string) {
        const field = scaleField();
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
    }

    it('the next measurement waits for the running one to finish', async () => {
        getPng.mockResolvedValue(PNG);
        open();
        await vi.advanceTimersByTimeAsync(300);
        expect(mockMeasure).toHaveBeenCalledTimes(1);

        setScale('50');
        await vi.advanceTimersByTimeAsync(300);
        expect(mockMeasure).toHaveBeenCalledTimes(1);

        measured[0].resolve(10);
        await vi.advanceTimersByTimeAsync(0);
        expect(mockMeasure).toHaveBeenCalledTimes(2);
    });

    // A format change re-measures the same size, so a failure must not stay cached.
    it('a flatten that failed is taken again on the next measurement', async () => {
        getPng.mockRejectedValueOnce(new Error('out of memory')).mockResolvedValue(PNG);
        open();
        await vi.advanceTimersByTimeAsync(300);

        const png = Array.from(document.querySelectorAll('button')).find(
            (button) => button.textContent?.trim() === 'PNG'
        );
        png?.click();
        flushSync();
        await vi.advanceTimersByTimeAsync(300);

        expect(getPng).toHaveBeenCalledTimes(2);
        expect(mockMeasure).toHaveBeenCalledTimes(1);
    });

    it('a format change measures the kept flatten without sending it again', async () => {
        getPng.mockResolvedValue(PNG);
        open();
        await vi.advanceTimersByTimeAsync(300);
        measured[0].resolve(10);
        await vi.advanceTimersByTimeAsync(0);

        Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent?.trim() === 'PNG')
            ?.click();
        flushSync();
        await vi.advanceTimersByTimeAsync(300);

        const sources = mockMeasure.mock.calls.map((call) => (call as unknown[])[0]);
        expect(sources).toEqual([
            { key: expect.any(String), png: PNG },
            { key: (sources[0] as { key: string }).key, png: null }
        ]);
    });

    it('closing frees the flatten the backend keeps', async () => {
        getPng.mockResolvedValue(PNG);
        mockRelease.mockClear();
        open();
        await vi.advanceTimersByTimeAsync(300);

        unmount(instance!);
        instance = undefined;
        await vi.advanceTimersByTimeAsync(0);
        expect(mockRelease).not.toHaveBeenCalled();

        measured[0].resolve(10);
        await vi.advanceTimersByTimeAsync(0);
        expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('the measurement counts the metadata that the export will carry', async () => {
        getPng.mockResolvedValue(PNG);
        open({ metadataFrom: 'D:\\Photos\\cat.jpg', stripGps: true, stripPlaceNames: true });
        await vi.advanceTimersByTimeAsync(300);

        expect(mockMeasure).toHaveBeenCalledWith(expect.objectContaining({ png: PNG }), {
            format: 'jpg',
            quality: 90,
            metadataFrom: 'D:\\Photos\\cat.jpg',
            stripGps: true,
            stripPlaceNames: true
        });
    });

    it('confirmation passes on the flatten of the last measurement of the same size', async () => {
        getPng.mockResolvedValue(PNG);
        const onexport = vi.fn();
        open({}, onexport);
        await vi.advanceTimersByTimeAsync(300);
        const submit = () =>
            Array.from(document.querySelectorAll('button'))
                .find((button) => button.textContent?.trim() === 'designer.export.submit')
                ?.click();

        submit();
        flushSync();

        const [, size, snapshot] = onexport.mock.calls[0];
        expect(size).toEqual({ width: 400, height: 200 });
        expect(snapshot?.revision).toBe(7);
        await expect(snapshot?.png).resolves.toBe(PNG);
        expect(getPng).toHaveBeenCalledTimes(1);
    });
});
