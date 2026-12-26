import { describe, it, expect, afterEach, vi } from 'vitest';
import { confirmStore } from '#lib/stores/confirm.svelte.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import {
    designerSession,
    linkLibraryFlush,
    registerDraftCleanup,
    trackDraftWork
} from '#lib/stores/designerSession.svelte.js';
import { marksStore } from '#lib/stores/marks.svelte.js';
import { createAppClose, type AppCloseDeps } from './app-close';
import { registerDesignerLeave } from './designer-leave';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

function closer(overrides: Partial<AppCloseDeps> = {}) {
    const window = {
        hide: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        show: vi.fn(async () => {})
    };
    const deps = {
        window,
        quit: vi.fn(async () => {}),
        flushSettings: vi.fn(async () => true),
        residentTrayActive: async () => false,
        acknowledgeQuit: vi.fn(async (_request: number) => {}),
        ...overrides
    };
    return { ...deps, appClose: createAppClose(deps), event: { preventDefault: vi.fn() } };
}

let unregister: (() => void) | null = null;

afterEach(() => {
    unregister?.();
    unregister = null;
    while (confirmStore.current) confirmStore.settle(false);
    designerStore.deactivate();
});

describe('closing the window in resident mode', () => {
    it('the window hides while the tray icon can bring it back', async () => {
        const { window, appClose, event } = closer({ residentTrayActive: async () => true });

        await appClose.onCloseRequested(event);

        expect(window.hide).toHaveBeenCalledTimes(1);
        expect(window.close).not.toHaveBeenCalled();
    });

    it('hiding keeps unsaved designer edits without asking about them', async () => {
        designerStore.activate('', 8, 8);
        designerStore.markUnsaved();
        const leave = vi.fn(async () => true);
        unregister = registerDesignerLeave(leave);
        const { window, appClose, event } = closer({ residentTrayActive: async () => true });

        await appClose.onCloseRequested(event);

        expect(leave).not.toHaveBeenCalled();
        expect(designerSession.hasUnsavedChanges).toBe(true);
        expect(window.hide).toHaveBeenCalledTimes(1);
    });

    it('without a tray icon the window closes', async () => {
        const { window, appClose, event } = closer({ residentTrayActive: async () => false });

        await appClose.onCloseRequested(event);

        expect(window.hide).not.toHaveBeenCalled();
        expect(window.close).toHaveBeenCalledTimes(1);
    });

    it('a failed tray query closes the window', async () => {
        const { window, appClose, event } = closer({
            residentTrayActive: () => Promise.reject(new Error('ipc'))
        });

        await appClose.onCloseRequested(event);

        expect(window.close).toHaveBeenCalledTimes(1);
    });
});

describe('an approved exit', () => {
    it('lets through one close event', async () => {
        const { window, appClose, event } = closer();
        await appClose.onCloseRequested(event);

        const approved = { preventDefault: vi.fn() };
        await appClose.onCloseRequested(approved);
        expect(approved.preventDefault).not.toHaveBeenCalled();
        expect(window.close).toHaveBeenCalledTimes(1);

        const later = { preventDefault: vi.fn() };
        await appClose.onCloseRequested(later);
        expect(later.preventDefault).toHaveBeenCalledTimes(1);
    });

    it.each(['close', 'quit'] as const)(
        'that fails to %s asks again about edits made since',
        async (way) => {
            const refuse = vi.fn(() => Promise.reject(new Error('ipc')));
            const { appClose, event } = closer({
                quit: refuse,
                window: { hide: vi.fn(), show: vi.fn(async () => {}), close: refuse }
            });
            const leaving = way === 'close' ? appClose.onCloseRequested(event) : appClose.onQuit(1);
            await expect(leaving).rejects.toThrow('ipc');

            designerStore.activate('', 8, 8);
            designerStore.markUnsaved();
            const leave = vi.fn(async () => false);
            unregister = registerDesignerLeave(leave);
            const next = { preventDefault: vi.fn() };
            await appClose.onCloseRequested(next);

            expect(next.preventDefault).toHaveBeenCalledTimes(1);
            expect(leave).toHaveBeenCalledTimes(1);
            expect(refuse).toHaveBeenCalledTimes(1);
        }
    );
});

describe('quitting from the tray', () => {
    it('the request is acknowledged before the user is asked, and a refusal keeps the app', async () => {
        designerStore.activate('', 8, 8);
        designerStore.markUnsaved();
        const { window, quit, acknowledgeQuit, appClose } = closer();
        unregister = registerDesignerLeave(async () => {
            expect(acknowledgeQuit).toHaveBeenCalledWith(7);
            expect(window.show).toHaveBeenCalledTimes(1);
            return false;
        });

        await appClose.onQuit(7);

        expect(acknowledgeQuit).toHaveBeenCalledTimes(1);
        expect(quit).not.toHaveBeenCalled();
    });

    it('without unsaved edits the hidden window is not shown', async () => {
        const { window, quit, flushSettings, appClose } = closer();

        await appClose.onQuit(1);

        expect(window.show).not.toHaveBeenCalled();
        expect(flushSettings).toHaveBeenCalledTimes(1);
        expect(quit).toHaveBeenCalledTimes(1);
    });

    it('waits for a queued cleanup of the designer draft', async () => {
        let finishCleanup: () => void = () => {};
        trackDraftWork(new Promise<void>((resolve) => (finishCleanup = resolve)));
        const { quit, appClose } = closer();

        const quitting = appClose.onQuit(1);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(quit).not.toHaveBeenCalled();
        finishCleanup();
        await quitting;

        expect(quit).toHaveBeenCalledTimes(1);
    });

    it('waits for accepted rating edits', async () => {
        let finishWrites: () => void = () => {};
        const settled = vi
            .spyOn(marksStore, 'settled')
            .mockReturnValueOnce(new Promise<void>((resolve) => (finishWrites = resolve)));
        const { quit, appClose } = closer();

        const quitting = appClose.onQuit(1);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(quit).not.toHaveBeenCalled();
        finishWrites();
        await quitting;

        expect(quit).toHaveBeenCalledTimes(1);
        settled.mockRestore();
    });

    it('lets the open designer delete the draft of its clean document before quitting', async () => {
        let finishCleanup: () => void = () => {};
        const cleanup = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    trackDraftWork(new Promise<void>((done) => (finishCleanup = done)));
                    resolve();
                })
        );
        const unregisterCleanup = registerDraftCleanup(cleanup);
        const { quit, appClose } = closer();

        const quitting = appClose.onQuit(1);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(quit).not.toHaveBeenCalled();
        finishCleanup();
        await quitting;
        unregisterCleanup();

        expect(quit).toHaveBeenCalledTimes(1);
    });

    it('waits for the designer library, and unwritten edits are asked about', async () => {
        let finishWrite: (saved: boolean) => void = () => {};
        linkLibraryFlush(() => new Promise<boolean>((resolve) => (finishWrite = resolve)));
        const { window, quit, flushSettings, appClose } = closer();

        const quitting = appClose.onQuit(1);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(flushSettings).not.toHaveBeenCalled();
        finishWrite(false);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        expect(confirmStore.current?.question.title).toBe('dialogs.libraryNotSavedTitle');
        expect(window.show).toHaveBeenCalledTimes(1);
        confirmStore.settle(false);
        await quitting;
        expect(quit).not.toHaveBeenCalled();

        linkLibraryFlush(async () => true);
        await appClose.onQuit(2);
        expect(quit).toHaveBeenCalledTimes(1);
    });

    it('unsaved settings show the hidden window and a refusal keeps the app', async () => {
        const { window, quit, flushSettings, appClose } = closer({
            flushSettings: vi.fn(async () => false)
        });

        const quitting = appClose.onQuit(1);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        expect(confirmStore.current?.question.title).toBe('dialogs.settingsNotSavedTitle');
        expect(window.show).toHaveBeenCalledTimes(1);
        confirmStore.settle(false);
        await quitting;

        expect(flushSettings).toHaveBeenCalledTimes(1);
        expect(quit).not.toHaveBeenCalled();
    });

    it('the user may quit without the unsaved settings', async () => {
        const { quit, appClose } = closer({ flushSettings: vi.fn(async () => false) });

        const quitting = appClose.onQuit(1);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        confirmStore.settle(true);
        await quitting;

        expect(quit).toHaveBeenCalledTimes(1);
    });

    it('a refusal repeats an acknowledgment that failed', async () => {
        designerStore.activate('', 8, 8);
        designerStore.markUnsaved();
        unregister = registerDesignerLeave(async () => false);
        const acknowledgeQuit = vi.fn(async (_request: number) => {});
        acknowledgeQuit.mockRejectedValueOnce(new Error('ipc'));
        const { quit, appClose } = closer({ acknowledgeQuit });
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        await appClose.onQuit(3);

        expect(acknowledgeQuit.mock.calls).toEqual([[3], [3]]);
        expect(quit).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    it('a failed acknowledgment does not stop the quit', async () => {
        const { quit, appClose } = closer({
            acknowledgeQuit: () => Promise.reject(new Error('ipc'))
        });
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        await appClose.onQuit(1);

        expect(quit).toHaveBeenCalledTimes(1);
        consoleError.mockRestore();
    });
});
