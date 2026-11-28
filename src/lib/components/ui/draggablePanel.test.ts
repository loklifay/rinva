import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './draggablePanel.fixture.svelte';

vi.hoisted(() => {
    // The panel measures its height with it for corner layout.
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
    }
}));

describe('floating panel', () => {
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

    function render(props: {
        onsurfacepointerdown: () => void;
        width?: number;
        onWidthChange?: (width: number) => void;
    }) {
        instance = mount(Fixture, { target, props });
        flushSync();
    }

    it('a press on the panel does not reach the canvas under it', () => {
        const onsurfacepointerdown = vi.fn();
        render({ onsurfacepointerdown });

        for (const selector of ['.panel-title', '.content']) {
            target
                .querySelector(selector)
                ?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        }

        expect(onsurfacepointerdown).not.toHaveBeenCalled();
    });

    it('width changes with arrow keys within limits', () => {
        const onWidthChange = vi.fn();
        render({ onsurfacepointerdown: vi.fn(), width: 552, onWidthChange });
        const handle = target.querySelector('.resize-handle') as HTMLElement;

        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));

        expect(onWidthChange.mock.calls).toEqual([[560], [536]]);
    });
});
