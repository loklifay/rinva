import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { confirmStore } from '#lib/stores/confirm.svelte.js';
import { createAppClose } from './app-close';
import {
    askDesignerLeave,
    mayLeaveDesignerDocument,
    registerDesignerLeave
} from './designer-leave';

const systemAsk = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: systemAsk }));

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

function unsavedDocument(): void {
    designerStore.activate('', 8, 8);
    designerStore.markUnsaved();
}

let unregister: (() => void) | null = null;

afterEach(() => {
    unregister?.();
    unregister = null;
    while (confirmStore.current) confirmStore.settle(false);
    designerStore.deactivate();
    systemAsk.mockClear();
});

// Svelte effects unregister and register handlers in any order.
describe('designer responder', () => {
    it('nobody can answer without a registration', () => {
        expect(askDesignerLeave()).toBeNull();
    });

    it('the registered responder answers, and unregistering removes only its own', async () => {
        const stale = registerDesignerLeave(async () => false);
        unregister = registerDesignerLeave(async () => true);

        stale();

        await expect(askDesignerLeave()).resolves.toBe(true);
        unregister();
        unregister = null;
        expect(askDesignerLeave()).toBeNull();
    });
});

describe('leaving a designer document', () => {
    it('asks nobody when there are no unsaved edits', async () => {
        const leave = vi.fn(async () => false);
        unregister = registerDesignerLeave(leave);
        designerStore.activate('', 8, 8);

        await expect(mayLeaveDesignerDocument()).resolves.toBe(true);
        expect(leave).not.toHaveBeenCalled();
        expect(confirmStore.current).toBeNull();
    });
});

describe('closing the window with unsaved edits', () => {
    beforeEach(unsavedDocument);

    function closer() {
        const window = {
            hide: vi.fn(async () => {}),
            close: vi.fn(async () => {}),
            show: vi.fn(async () => {})
        };
        const appClose = createAppClose({
            window,
            quit: vi.fn(async () => {}),
            flushSettings: vi.fn(async () => true),
            residentTrayActive: async () => false,
            acknowledgeQuit: vi.fn(async () => {})
        });
        return { window, appClose, event: { preventDefault: vi.fn() } };
    }

    it('the designer is asked and the window closes on its consent', async () => {
        const leave = vi.fn(async () => true);
        unregister = registerDesignerLeave(leave);
        const { window, appClose, event } = closer();

        await appClose.onCloseRequested(event);

        expect(event.preventDefault).toHaveBeenCalled();
        expect(leave).toHaveBeenCalledTimes(1);
        expect(confirmStore.current).toBeNull();
        expect(window.close).toHaveBeenCalledTimes(1);
        expect(systemAsk).not.toHaveBeenCalled();
    });

    it('a refusal in the designer keeps the window open', async () => {
        unregister = registerDesignerLeave(async () => false);
        const { window, appClose, event } = closer();

        await appClose.onCloseRequested(event);

        expect(window.close).not.toHaveBeenCalled();
        expect(window.hide).not.toHaveBeenCalled();
    });

    it('without the designer the generic confirm is asked', async () => {
        const { window, appClose, event } = closer();

        const closing = appClose.onCloseRequested(event);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        expect(confirmStore.current?.question.title).toBe('dialogs.unsavedDesignerTitle');
        confirmStore.settle(true);
        await closing;

        expect(window.close).toHaveBeenCalledTimes(1);
        expect(systemAsk).not.toHaveBeenCalled();
    });

    it('an allowed close does not ask a second time', async () => {
        const leave = vi.fn(async () => true);
        unregister = registerDesignerLeave(leave);
        const { appClose, event } = closer();

        await appClose.onCloseRequested(event);
        await appClose.onCloseRequested(event);

        expect(leave).toHaveBeenCalledTimes(1);
        expect(event.preventDefault).toHaveBeenCalledTimes(1);
    });
});
