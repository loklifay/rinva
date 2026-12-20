<script lang="ts">
    import { listen } from '@tauri-apps/api/event';
    import { locale, t } from '#lib/i18n/index.js';
    import { Button, Modal } from '#lib/components/ui/index.js';
    import { errorText } from '#lib/errors.js';
    import {
        installUpdate,
        type UpdateDownloadProgress
    } from '#lib/services/tauri/updateService.js';
    import { prepareAppExit } from '#lib/services/app-close.js';
    import { openUrl } from '#lib/services/tauri/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { updateStore } from '#lib/stores/update.svelte.js';
    import { APP_VERSION, releasePage } from '#lib/version.js';
    import { formatFileSize } from '#lib/utils.js';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    let installing = $state(false);
    let installStarted = $state(false);
    let installError = $state<string | null>(null);
    let downloaded = $state(0);
    let total = $state<number | null>(null);

    let status = $derived(updateStore.status);

    /** Without a server-declared length the overlay shows a spinner, not a bar stuck at zero. */
    let progress = $derived(total && total > 0 ? Math.min(1, downloaded / total) : undefined);

    let busyLabel = $derived(
        installStarted
            ? $t('update.installing')
            : $t('update.downloading', {
                  values: {
                      downloaded: formatFileSize(downloaded, $locale ?? undefined),
                      total: total === null ? '?' : formatFileSize(total, $locale ?? undefined)
                  }
              })
    );

    /** Opened from the update toast, the window skips a repeat check. */
    $effect(() => {
        if (open && updateStore.status.kind === 'idle') void updateStore.check();
    });

    /** The attempt started by a click, until it ends or the window closes. */
    let attempt: symbol | null = null;

    // The window can be closed until `installing` turns on, and that withdraws the click.
    $effect(() => {
        void open;
        return () => (attempt = null);
    });

    async function install() {
        if (attempt || status.kind !== 'available') return;
        const current = Symbol('install');
        attempt = current;
        try {
            await attemptInstall(status.version, () => attempt === current);
        } finally {
            if (attempt === current) attempt = null;
        }
    }

    /** `version` is the release on screen at the click. */
    async function attemptInstall(version: string, wanted: () => boolean) {
        // On success the installer ends the process without the usual close path.
        if (!(await prepareAppExit(() => settingsStore.flush())) || !wanted()) return;
        installError = null;
        installStarted = false;
        downloaded = 0;
        total = null;
        installing = true;

        // Scoped to this attempt, so a retry after a failure does not add a second set.
        const unlisteners: Array<() => void> = [];
        try {
            unlisteners.push(
                await listen<UpdateDownloadProgress>('update-download-progress', (event) => {
                    downloaded = event.payload.downloaded;
                    total = event.payload.total;
                })
            );
            unlisteners.push(
                await listen('update-install-started', () => {
                    installStarted = true;
                })
            );

            // Does not return on success: the app exits to run the installer.
            await installUpdate(version);
        } catch (e) {
            console.error('Update install failed:', e);
            installError = errorText(e);
            installing = false;
            installStarted = false;
        } finally {
            for (const unlisten of unlisteners) unlisten();
        }
    }
</script>

<Modal
    bind:open
    title={$t('update.title')}
    icon="download"
    compact
    busy={installing}
    {busyLabel}
    busyProgress={progress}
>
    <div class="update">
        {#if installError}
            <p class="update-error">{installError}</p>
        {/if}

        {#if status.kind === 'checking'}
            <p class="update-line">{$t('update.checking')}</p>
        {:else if status.kind === 'notConfigured'}
            <p class="update-line">{$t('update.notConfigured')}</p>
            <p class="update-note">{$t('update.notConfiguredDesc')}</p>
        {:else if status.kind === 'upToDate'}
            <p class="update-line">
                {$t('update.upToDate', { values: { version: APP_VERSION } })}
            </p>
        {:else if status.kind === 'failed'}
            <p class="update-error">{status.message}</p>
        {:else if status.kind === 'available'}
            <p class="update-line">
                {$t('update.available', {
                    values: { version: status.version, current: status.currentVersion }
                })}
            </p>
            {#if status.portable}
                <p class="update-note">{$t('update.portableDesc')}</p>
            {/if}
            {#if status.notes}
                <span class="update-note">{$t('update.notes')}</span>
                <pre class="update-notes">{status.notes}</pre>
            {/if}
        {/if}
    </div>

    {#snippet footer()}
        {#if status.kind === 'available'}
            <Button
                variant="secondary"
                icon="clock"
                disabled={installing}
                onclick={() => (open = false)}
            >
                {$t('update.later')}
            </Button>
            {#if status.portable}
                <Button
                    variant="primary"
                    icon="externalLink"
                    onclick={() => openUrl(releasePage(status.version))}
                >
                    {$t('update.openRelease')}
                </Button>
            {:else}
                <Button variant="primary" icon="download" disabled={installing} onclick={install}>
                    {$t('update.install')}
                </Button>
            {/if}
        {:else}
            <Button variant="secondary" icon="close" onclick={() => (open = false)}>
                {$t('common.close')}
            </Button>
            {#if status.kind === 'upToDate' || status.kind === 'failed'}
                <Button variant="primary" icon="refresh" onclick={() => updateStore.check()}>
                    {$t('update.checkAgain')}
                </Button>
            {/if}
        {/if}
    {/snippet}
</Modal>

<style>
    .update {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        width: min(560px, 76vw);
    }

    .update-line {
        margin: 0;
    }

    .update-note {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .update-error {
        margin: 0;
        color: var(--danger);
    }

    .update-notes {
        margin: 0;
        max-height: 40vh;
        overflow-y: auto;
        font-family: monospace;
        font-size: var(--font-xs);
        line-height: 1.5;
        white-space: pre-wrap;
        overflow-wrap: break-word;
        color: var(--text-secondary);
    }
</style>
