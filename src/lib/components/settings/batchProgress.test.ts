import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount, tick, type Component } from 'svelte';
import BatchConvertModal from './BatchConvertModal.svelte';
import BatchDateModal from './BatchDateModal.svelte';
import BatchResizeModal from './BatchResizeModal.svelte';
import BatchProgressPanel from '#lib/components/ui/BatchProgressPanel.svelte';
import { REVEAL_DELAY_MS } from '#lib/stores/delayedReveal.svelte.js';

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
    // jsdom has no animations; without an instant finish the leaving panel would stay in the DOM.
    Element.prototype.animate = () =>
        ({
            cancel: () => {},
            playState: 'finished',
            set onfinish(done: () => void) {
                queueMicrotask(done);
            }
        }) as unknown as Animation;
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

const pending: { resolve: () => void }[] = [];
const work = vi.fn(() => new Promise<void>((resolve) => pending.push({ resolve })));
const mockCancelBatches = vi.fn<(ids: number[]) => Promise<void>>(() => Promise.resolve());

/** The date write fails on the first file of a chunk. */
const dateWrites: { resolve: () => void }[] = [];

vi.mock('#lib/services/tauri/index.js', () => ({
    resizeImage: () => work(),
    convertImage: () => work(),
    previewDateTaken: () => Promise.resolve(null),
    updateDateTaken: (_requestId: number, chunk: string[]) =>
        new Promise((resolve) =>
            dateWrites.push({
                resolve: () =>
                    resolve({
                        written: chunk.slice(1),
                        failures: [
                            { path: chunk[0], error: { code: 'internal', params: {}, detail: 'x' } }
                        ],
                        cancelled: false
                    })
            })
        ),
    suggestFreeName: (path: string) => Promise.resolve(path),
    cancelBatches: (ids: number[]) => mockCancelBatches(ids)
}));

vi.mock('#lib/stores/confirm.svelte.js', () => ({ confirm: () => Promise.resolve(true) }));
vi.mock('#lib/services/diagnostics.js', () => ({ logError: vi.fn(), logWarning: vi.fn() }));

const PATHS = ['D:\\Photos\\a.jpg', 'D:\\Photos\\b.jpg'];

describe('batch dialog progress', () => {
    let target: HTMLElement;
    let instances: Record<string, unknown>[] = [];

    beforeEach(() => {
        vi.useFakeTimers();
        pending.length = 0;
        work.mockClear();
        mockCancelBatches.mockClear();
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(async () => {
        while (pending.length > 0) pending.shift()?.resolve();
        await settle();
        for (const instance of instances) unmount(instance);
        instances = [];
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    function open(dialog: Component<never>, paths: string[] = PATHS) {
        instances.push(
            mount(dialog as Component<Record<string, unknown>>, {
                target,
                props: { open: true, selectedPaths: paths }
            }),
            mount(BatchProgressPanel, { target })
        );
        flushSync();
    }

    function button(text: string): HTMLButtonElement {
        const found = Array.from(document.querySelectorAll('button')).find(
            (candidate) => candidate.textContent?.trim() === text
        );
        if (!found) throw new Error(`no "${text}" button`);
        return found;
    }

    function cancelButton(): HTMLButtonElement {
        const found = document.querySelector<HTMLButtonElement>(
            '.batch-progress-panel button[title="common.cancel"]'
        );
        if (!found) throw new Error('no cancel button on the progress panel');
        return found;
    }

    async function settle() {
        for (let round = 0; round < 10; round++) await tick();
        flushSync();
    }

    async function start(run: string) {
        button(run).click();
        await settle();
        vi.advanceTimersByTime(REVEAL_DELAY_MS);
        flushSync();
    }

    for (const [name, dialog, run, label] of [
        ['resize', BatchResizeModal, 'batch.resize', 'resize.resizing'],
        ['convert', BatchConvertModal, 'batch.convert', 'convert.converting']
    ] as const) {
        it(`the ${name} dialog closes and the panel counts finished files`, async () => {
            open(dialog);

            await start(run);
            pending[0].resolve();
            await settle();

            const bar = document.querySelector<HTMLElement>(
                '.batch-progress-panel [role="progressbar"]'
            );
            const caption = document.getElementById(bar?.getAttribute('aria-labelledby') ?? '');
            expect(document.querySelector('.modal-content')).toBeNull();
            expect(bar?.getAttribute('aria-valuenow')).toBe('1');
            expect(bar?.getAttribute('aria-valuemax')).toBe('2');
            expect(caption?.textContent?.trim()).toBe(label);
        });

        it(`the ${name} panel goes away when the batch is finished`, async () => {
            open(dialog, PATHS.slice(0, 1));

            await start(run);
            pending[0].resolve();
            await settle();

            expect(document.querySelector('.batch-progress-panel')).toBeNull();
        });
    }

    it('cancelling a resize does not start the next file', async () => {
        open(BatchResizeModal);

        await start('batch.resize');
        cancelButton().click();
        pending[0].resolve();
        await settle();

        expect(work).toHaveBeenCalledTimes(1);
    });

    it('cancelling a conversion aborts all running files and starts no new ones', async () => {
        const paths = Array.from({ length: 8 }, (_, index) => `D:\\Photos\\${index}.jpg`);
        open(BatchConvertModal, paths);

        await start('batch.convert');
        const started = work.mock.calls.length;
        cancelButton().click();
        while (pending.length > 0) pending.shift()?.resolve();
        await settle();

        expect(started).toBeGreaterThan(0);
        expect(started).toBeLessThan(paths.length);
        expect(work).toHaveBeenCalledTimes(started);
        expect(mockCancelBatches.mock.calls.flatMap(([ids]) => ids)).toHaveLength(started);
    });

    it('the date dialog is closed during the write and reopens with the list of failures', async () => {
        dateWrites.length = 0;
        open(BatchDateModal);
        button('batch.dateFromModified').click();
        flushSync();

        await start('batch.dateApply');
        const panel = document.querySelector('.batch-progress-panel')?.textContent;
        const closed = document.querySelector('.modal-content') === null;
        dateWrites[0].resolve();
        await settle();

        expect(closed).toBe(true);
        expect(panel).toContain('batch.writing');
        expect(document.querySelector('.batch-progress-panel')).toBeNull();
        expect(document.querySelector('.modal-content .failure-name')?.textContent).toBe('a.jpg');
    });
});
