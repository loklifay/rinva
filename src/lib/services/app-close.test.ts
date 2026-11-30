import { describe, it, expect, vi } from 'vitest';
import { createAppClose, type AppCloseDeps } from './app-close';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

function closer(overrides: Partial<AppCloseDeps> = {}) {
    const window = { hide: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    const appClose = createAppClose({
        window,
        quit: vi.fn(async () => {}),
        flushSettings: vi.fn(async () => {}),
        residentTrayActive: async () => false,
        ...overrides
    });
    return { window, appClose, event: { preventDefault: vi.fn() } };
}

describe('closing the window in resident mode', () => {
    it('the window hides while the tray icon can bring it back', async () => {
        const { window, appClose, event } = closer({ residentTrayActive: async () => true });

        await appClose.onCloseRequested(event);

        expect(window.hide).toHaveBeenCalledTimes(1);
        expect(window.close).not.toHaveBeenCalled();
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
