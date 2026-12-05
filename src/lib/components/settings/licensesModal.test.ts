import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import LicensesModal from './LicensesModal.svelte';

// Before imports: `svelte/motion` queries matchMedia on load and jsdom lacks it.
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

// The real file is ~770 KB: transforming it on a loaded machine outlasts the `waitFor` window.
vi.mock('#lib/third-party-licenses.txt?raw', () => ({
    default: "License texts of Rinva's third-party components\n"
}));

describe('licenses modal', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render(open: boolean) {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(LicensesModal, { target, props: { open } });
        flushSync();
        return target;
    }

    it('does not read the texts while closed', () => {
        const target = render(false);
        expect(target.querySelector('pre')).toBeNull();
    });

    it('shows the license texts once opened', async () => {
        const target = render(true);

        await vi.waitFor(() => {
            expect(target.querySelector('pre')?.textContent).toContain(
                "License texts of Rinva's third-party components"
            );
        });
    });
});
