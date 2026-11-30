<script lang="ts">
    import { onMount } from 'svelte';
    import { Button } from '#lib/components/ui/index.js';
    import { initI18n } from '#lib/i18n/index.js';
    import { mayLeaveDesignerDocument } from '#lib/services/designer-leave.js';
    import { createAppClose } from '#lib/services/app-close.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { listen } from '@tauri-apps/api/event';
    import { getCurrentWindow } from '@tauri-apps/api/window';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { errorText } from '#lib/errors.js';
    import { getBoot, takeBootFile } from '#lib/boot.js';
    import {
        acknowledgeQuit,
        quitApp,
        residentTrayActive,
        showMainWindow,
        takeOpenFiles
    } from '#lib/services/tauri/index.js';
    import { initFocusSource } from '#lib/services/focus-source.js';
    import { onOwnWrites } from '#lib/services/own-writes.js';
    import { createListeners } from '#lib/services/listeners.js';
    import { initModifierKeys } from '#lib/services/modifier-keys.svelte.js';
    import { scheduleStartupUpdateCheck } from '#lib/services/update-check.js';
    import GlobalTooltip from '#lib/components/ui/GlobalTooltip.svelte';
    import '../app.css';

    import type { Snippet } from 'svelte';

    interface Props {
        children: Snippet;
    }

    let { children }: Props = $props();

    let initialized = $state(false);
    let initError = $state('');

    /**
     * Opens a batch of files from Explorer as one list, like a multi-file drop.
     * `false` means there is no batch; a single file takes the regular path.
     */
    async function openRequestedFiles(): Promise<boolean> {
        const files = await takeOpenFiles().catch(() => null);
        if (!files || files.length < 2) return false;
        await galleryStore.openPaths(files);
        const current = galleryStore.currentImage;
        if (current) await imageStore.load(current.path);
        return true;
    }

    onMount(() => {
        // The directory listing starts after the image; on an HDD they compete for the disk.
        const bootFile = takeBootFile();
        if (bootFile) {
            imageStore
                .load(bootFile)
                .catch(() => {})
                .finally(async () => {
                    if (await openRequestedFiles()) return;
                    galleryStore.openFile(bootFile, { followExplorerSort: true }).catch((e) => {
                        console.error('Failed to open boot file directory:', e);
                    });
                });
        }

        const init = async () => {
            // The boot payload language avoids waiting for the dictionary twice.
            await initI18n(getBoot()?.settings?.appearance?.language);
            await settingsStore.load();

            if (bootFile) {
                settingsStore.showViewerForOpenedFile();
            }

            galleryStore.initFromSettings(settingsStore.state.behavior);

            initialized = true;

            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    document.documentElement.style.background = '';
                });
            });
        };

        init().catch((e) => {
            console.error('Failed to initialize app:', e);
            initError = errorText(e);
        });

        const stopFocusSource = initFocusSource();
        const stopModifierKeys = initModifierKeys();
        const stopUpdateCheck = scheduleStartupUpdateCheck();

        const preventNativeSearch = (e: KeyboardEvent) => {
            // Shift+F10 stays, or Chromium emits no keyboard `contextmenu` event.
            if (e.key === 'Alt' || (e.key === 'F10' && !e.shiftKey)) {
                e.preventDefault();
            }
            if (e.code === 'KeyF' && e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
                e.preventDefault();
            }
            if (e.code === 'KeyG' && e.ctrlKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
            }
        };
        window.addEventListener('keydown', preventNativeSearch, { capture: true });

        const preventNativeContextMenu = (e: MouseEvent) => {
            e.preventDefault();
        };
        window.addEventListener('contextmenu', preventNativeContextMenu, { capture: true });

        // Stops a failure while logging from logging again.
        let reporting = false;
        const reportUnhandled = (message: string, error: unknown) => {
            if (reporting) return;
            reporting = true;
            try {
                logError(message, error);
            } finally {
                reporting = false;
            }
        };
        const onUnhandledRejection = (e: PromiseRejectionEvent) => {
            reportUnhandled('Unhandled promise rejection', e.reason);
            toast.error(errorText(e.reason));
        };
        const onUncaughtError = (e: ErrorEvent) => {
            reportUnhandled('Uncaught error', e.error ?? e.message);
        };
        window.addEventListener('unhandledrejection', onUnhandledRejection);
        window.addEventListener('error', onUncaughtError);

        const listeners = createListeners();
        const stopOwnWrites = onOwnWrites((paths) => galleryStore.syncOwnWrites(paths));
        const appClose = createAppClose({
            window: {
                hide: () => getCurrentWindow().hide(),
                close: () => getCurrentWindow().close(),
                show: showMainWindow
            },
            quit: quitApp,
            flushSettings: () => settingsStore.flush(),
            residentTrayActive,
            acknowledgeQuit
        });

        const failedToListen = (event: string) => (error: unknown) =>
            console.error(`Failed to listen for ${event}:`, error);
        const openFromExplorer = async () => {
            if (!(await mayLeaveDesignerDocument())) return;
            if (await openRequestedFiles()) settingsStore.showViewerForOpenedFile();
        };

        // Explorer requests are drained after subscribing; one arriving in between would be lost.
        const setupListeners = async () => {
            await listeners.add(
                () =>
                    listen<string>('open-file', async (event) => {
                        const filePath = event.payload;
                        if (!(await mayLeaveDesignerDocument())) return;
                        settingsStore.showViewerForOpenedFile();
                        imageStore.load(filePath);
                        await galleryStore.navigateToFile(filePath, { followExplorerSort: true });
                    }),
                failedToListen('open-file')
            );
            await listeners.add(
                () => listen('open-files', openFromExplorer),
                failedToListen('open-files')
            );
            if (!bootFile) void openFromExplorer();

            await listeners.add(
                () =>
                    listen<string[]>('directory-changed', (event) => {
                        void galleryStore.syncDirectory(event.payload);
                    }),
                failedToListen('directory-changed')
            );
            await listeners.add(
                () =>
                    listen('directory-events-lost', () => {
                        void galleryStore.resyncAfterLostEvents();
                    }),
                failedToListen('directory-events-lost')
            );
            await listeners.add(
                () => getCurrentWindow().onCloseRequested(appClose.onCloseRequested),
                failedToListen('close-requested')
            );
            await listeners.add(
                () => listen<number>('app-quit', (event) => appClose.onQuit(event.payload)),
                failedToListen('app-quit')
            );
        };

        setupListeners();

        const onBeforeUnload = () => {
            settingsStore.flush();
        };
        window.addEventListener('beforeunload', onBeforeUnload);

        return () => {
            stopFocusSource();
            stopModifierKeys();
            stopUpdateCheck();
            window.removeEventListener('keydown', preventNativeSearch, { capture: true });
            window.removeEventListener('contextmenu', preventNativeContextMenu, { capture: true });
            window.removeEventListener('unhandledrejection', onUnhandledRejection);
            window.removeEventListener('error', onUncaughtError);
            window.removeEventListener('beforeunload', onBeforeUnload);
            listeners.dispose();
            stopOwnWrites();
        };
    });
</script>

{#if initialized}
    {@render children()}
    <GlobalTooltip />
{:else if initError}
    <!-- English on purpose: the dictionaries are not loaded when initialization fails. -->
    <div class="loading-screen">
        <div class="error-container">
            <p class="error-text">Failed to start: {initError}</p>
            <Button variant="primary" onclick={() => location.reload()}>Reload</Button>
        </div>
    </div>
{:else}
    <div class="loading-screen">
        <div class="spinner"></div>
    </div>
{/if}

<style>
    .loading-screen {
        height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--bg-primary);
    }

    .spinner {
        width: 40px;
        height: 40px;
        border: 3px solid var(--bg-tertiary);
        border-top-color: var(--accent);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .error-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-md);
    }

    .error-text {
        color: var(--text-secondary, #999);
        font-size: var(--font-lg);
    }
</style>
