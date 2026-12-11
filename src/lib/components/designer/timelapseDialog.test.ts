import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from './history/historyOps';
import { defaultTimelapseOptions, type TimelapseOptions, type TimelapsePhase } from './timelapse';
import TimelapseDialog from './TimelapseDialog.svelte';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    // `ToggleGroup` remeasures the selected-format backdrop with it.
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

installFakeCanvas();

let ops: HistoryOps;

function stroke(value: number): void {
    const rect = { x: 0, y: 0, width: 4, height: 4 };
    ops.markDirty(rect);
    const ctx = designerStore.getActiveLayer()!.canvas!.getContext('2d')!;
    const patch = ctx.createImageData(rect.width, rect.height);
    patch.data.fill(value);
    ctx.putImageData(patch, rect.x, rect.y);
    ops.saveHistoryState('brush');
}

/** A one-frame recording does not start; out-of-range field values are clamped. */
describe('timelapse dialog', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let recorded: TimelapseOptions[];

    beforeEach(() => {
        designerStore.activate('', 64, 64);
        designerStore.initLayers(64, 64, undefined, 'Background');
        ops = createHistoryOps({
            docSize: () => ({ width: 64, height: 64 }),
            resizeDoc: () => {},
            composite: () => {},
            clearOverlay: () => {}
        });
        ops.syncMirror();
        ops.saveHistoryState('open');
        recorded = [];
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function open(phase: TimelapsePhase | null = null) {
        instance = mount(TimelapseDialog, {
            target,
            props: {
                open: true,
                options: defaultTimelapseOptions(),
                phase,
                onrecord: (options: TimelapseOptions) => recorded.push(options),
                oncancel: () => {}
            }
        });
        flushSync();
    }

    function submitButton(): HTMLButtonElement {
        const button = Array.from(document.querySelectorAll('button')).find(
            (candidate) => candidate.textContent?.trim() === 'designer.timelapse.submit'
        );
        if (!button) throw new Error('no record button');
        return button;
    }

    it('does not start recording while the history holds only the original document', () => {
        open();

        expect(submitButton().disabled).toBe(true);
        expect(document.body.textContent).toContain('designer.timelapse.empty');
    });

    it('returns parameters clamped to their limits', () => {
        stroke(10);
        stroke(20);
        open();

        const fps = document.querySelectorAll<HTMLInputElement>('input[type="number"]')[1];
        fps.value = '120';
        fps.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
        submitButton().click();

        expect(recorded).toEqual([{ ...defaultTimelapseOptions(), fps: 50 }]);
    });

    function busyOverlay(): HTMLElement {
        const overlay = document.querySelector<HTMLElement>('.modal-busy');
        if (!overlay) throw new Error('no busy overlay');
        return overlay;
    }

    it('offers to cancel while frames are recorded', () => {
        open('recording');

        expect(busyOverlay().textContent).toContain('designer.timelapse.working');
        expect(busyOverlay().querySelector('button')?.textContent?.trim()).toBe('common.cancel');
    });

    it('offers no cancel once the file is being published', () => {
        open('publishing');

        expect(busyOverlay().textContent).toContain('designer.timelapse.publishing');
        expect(busyOverlay().querySelector('button')).toBeNull();
    });
});
