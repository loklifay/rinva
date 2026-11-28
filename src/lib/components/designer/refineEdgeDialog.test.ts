import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import RefineEdgeDialog from './RefineEdgeDialog.svelte';
import {
    REFINE_EDGE_DEFAULTS,
    type RefineEdgeApply,
    type RefineEdgeOptions,
    type RefineEdgeTargets
} from './selection/refineEdge';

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

/** Color decontamination outputs a new layer; cleaned pixels cannot go into a selection or mask. */
describe('"Select and Mask" window', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let onpreview: Mock<(options: RefineEdgeOptions) => void>;
    let onapply: Mock<(apply: RefineEdgeApply) => Promise<void>>;
    let onclose: Mock<() => void>;

    beforeEach(() => {
        onpreview = vi.fn<(options: RefineEdgeOptions) => void>();
        onapply = vi.fn<(apply: RefineEdgeApply) => Promise<void>>(() => Promise.resolve());
        onclose = vi.fn<() => void>();
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function open(targets: RefineEdgeTargets) {
        instance = mount(RefineEdgeDialog, {
            target,
            props: { targets, onpreview, onapply, onclose }
        });
        flushSync();
    }

    function switchFor(label: string): HTMLInputElement {
        const row = Array.from(document.querySelectorAll('label')).find((candidate) =>
            candidate.textContent?.includes(label)
        );
        const input = row?.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!input) throw new Error(`no switch "${label}"`);
        return input;
    }

    async function apply() {
        const button = Array.from(document.querySelectorAll('button')).find(
            (candidate) => candidate.textContent?.trim() === 'designer.adjustments.apply'
        );
        if (!button) throw new Error('no "Apply" button');
        button.click();
        await tick();
        await tick();
    }

    it('on open it shows the selection with the initial parameters', () => {
        open({ layerMask: true, newLayer: true });

        expect(onpreview).toHaveBeenLastCalledWith(REFINE_EDGE_DEFAULTS);
    });

    it('without color decontamination it outputs to the selection', async () => {
        open({ layerMask: true, newLayer: true });

        await apply();

        expect(onapply).toHaveBeenCalledWith({
            options: REFINE_EDGE_DEFAULTS,
            output: 'selection',
            decontaminate: null
        });
        expect(onclose).toHaveBeenCalled();
    });

    it('color decontamination sends the output to a new layer with a mask', async () => {
        open({ layerMask: true, newLayer: true });

        switchFor('designer.refineEdge.decontaminate').click();
        flushSync();
        await apply();

        expect(onapply).toHaveBeenCalledWith({
            options: REFINE_EDGE_DEFAULTS,
            output: 'newLayerWithMask',
            decontaminate: 100
        });
    });

    it('color decontamination is unavailable for a layer without pixels', () => {
        open({ layerMask: true, newLayer: false });

        expect(switchFor('designer.refineEdge.decontaminate').disabled).toBe(true);
    });
});
