import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import UpdateModal from './UpdateModal.svelte';

// Before imports: `svelte/motion` queries matchMedia on load and jsdom lacks it.
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

const { prepareAppExit, flushSettings, installUpdate, listen, openUrl, updateStore } = vi.hoisted(
    () => ({
        prepareAppExit: vi.fn(),
        flushSettings: vi.fn(async () => true),
        installUpdate: vi.fn(),
        listen: vi.fn(),
        openUrl: vi.fn(),
        updateStore: {
            status: {
                kind: 'available',
                version: '2.0.0',
                currentVersion: '1.0.0',
                notes: null,
                portable: false
            },
            check: vi.fn()
        }
    })
);

vi.mock('#lib/i18n/index.js', () => {
    const store = <T>(value: T) => ({
        subscribe: (cb: (v: T) => void) => {
            cb(value);
            return () => {};
        }
    });
    return { t: store((key: string) => key), locale: store('en') };
});

vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('#lib/services/app-close.js', () => ({ prepareAppExit }));
vi.mock('#lib/stores/settings.svelte.js', () => ({ settingsStore: { flush: flushSettings } }));
vi.mock('#lib/services/tauri/updateService.js', () => ({ installUpdate }));
vi.mock('#lib/services/tauri/index.js', () => ({ openUrl }));
vi.mock('#lib/stores/update.svelte.js', () => ({ updateStore }));

describe('installing an update', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        vi.clearAllMocks();
    });

    function render() {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(UpdateModal, { target, props: { open: true } });
        flushSync();
        const install = [...document.body.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === 'update.install'
        );
        if (!install) throw new Error('no install button');
        return install;
    }

    it('a refusal to leave the designer document cancels the installation', async () => {
        prepareAppExit.mockResolvedValue(false);

        render().click();
        await vi.waitFor(() => expect(prepareAppExit).toHaveBeenCalled());

        expect(installUpdate).not.toHaveBeenCalled();
    });

    it('pending settings are written before the installer ends the process', async () => {
        prepareAppExit.mockImplementation(async (flush: () => Promise<void>) => {
            await flush();
            return true;
        });
        listen.mockResolvedValue(() => {});
        installUpdate.mockImplementation(async () => {
            expect(flushSettings).toHaveBeenCalled();
        });

        render().click();

        await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));
    });

    it('a second click while the exit is prepared starts no second attempt', async () => {
        let finishPreparing: (ready: boolean) => void = () => {};
        prepareAppExit.mockImplementation(
            () => new Promise<boolean>((resolve) => (finishPreparing = resolve))
        );
        listen.mockResolvedValue(() => {});
        installUpdate.mockImplementation(() => new Promise(() => {}));
        const install = render();

        install.click();
        install.click();
        finishPreparing(true);

        await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));
        expect(prepareAppExit).toHaveBeenCalledTimes(1);
        expect(installUpdate).toHaveBeenCalledWith('2.0.0');
    });

    it('closing the window while the exit is prepared withdraws the installation', async () => {
        let finishPreparing: (ready: boolean) => void = () => {};
        prepareAppExit.mockImplementation(
            () => new Promise<boolean>((resolve) => (finishPreparing = resolve))
        );
        listen.mockResolvedValue(() => {});
        const install = render();
        const later = [...document.body.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === 'update.later'
        );

        install.click();
        later?.click();
        flushSync();
        finishPreparing(true);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(listen).not.toHaveBeenCalled();
        expect(installUpdate).not.toHaveBeenCalled();
    });

    it('a failed attempt removes its progress listeners', async () => {
        prepareAppExit.mockResolvedValue(true);
        const unlisteners: Array<ReturnType<typeof vi.fn>> = [];
        listen.mockImplementation(async () => {
            const unlisten = vi.fn();
            unlisteners.push(unlisten);
            return unlisten;
        });
        installUpdate.mockRejectedValue(new Error('network'));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        const install = render();

        install.click();
        await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));
        install.click();
        await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(2));

        await vi.waitFor(() => expect(unlisteners).toHaveLength(4));
        await vi.waitFor(() =>
            unlisteners.forEach((unlisten) => expect(unlisten).toHaveBeenCalledTimes(1))
        );
        consoleError.mockRestore();
    });
});

describe('an update for a portable copy', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        updateStore.status.portable = false;
        vi.clearAllMocks();
    });

    it('opens the release page instead of running the installer', () => {
        updateStore.status.portable = true;
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(UpdateModal, { target, props: { open: true } });
        flushSync();
        const labels = [...document.body.querySelectorAll('button')].map((button) =>
            button.textContent?.trim()
        );
        const release = [...document.body.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === 'update.openRelease'
        );

        release?.click();

        expect(labels).not.toContain('update.install');
        expect(openUrl).toHaveBeenCalledWith(
            'https://github.com/loklifay/rinva/releases/tag/v2.0.0'
        );
        expect(installUpdate).not.toHaveBeenCalled();
    });
});
