<script lang="ts">
    import { Icon } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { clipboardStore } from '#lib/stores/clipboard.svelte.js';
    import { openFromClipboard } from '#lib/services/open-image.js';
    import { formatShortcut } from '#lib/services/keyboard/keymap.js';
    import { displayNameOf } from '#lib/paths.js';

    /** Number of recent folders shown; the stored list is longer. */
    const VISIBLE = 5;

    let recent = $derived(settingsStore.state.recentFolders.slice(0, VISIBLE));
    let pasteShortcut = $derived(formatShortcut(settingsStore.state.shortcuts.paste));

    async function openFolder(folder: string) {
        // With a timeout, since a disconnected network drive would hang the open silently.
        const opened = await galleryStore.openDirectoryWithTimeout(folder);
        if (!opened) return;

        const image = galleryStore.currentImage;
        if (image) await imageStore.load(image.path);
    }

    function showMenu(e: MouseEvent, folder: string) {
        e.preventDefault();
        // Stops the page root from also opening the shared viewer menu over this one.
        e.stopPropagation();
        contextMenuStore.open(
            e.clientX,
            e.clientY,
            [
                {
                    id: 'open',
                    label: $t('contextMenu.open'),
                    icon: 'folder',
                    action: () => void openFolder(folder)
                },
                { type: 'divider' },
                {
                    id: 'removeFromRecent',
                    label: $t('contextMenu.removeFromRecent'),
                    icon: 'close',
                    action: () => settingsStore.removeRecentFolder(folder)
                }
            ],
            'startScreenRecent'
        );
    }
</script>

<div class="start-screen">
    <Icon name="image" size={64} strokeWidth={1} />
    <p class="hint">{$t('app.dropHereCtrlO')}</p>

    {#if clipboardStore.hasImage}
        <button class="recent-item clipboard-item" onclick={() => openFromClipboard()}>
            <Icon name="paste" size={16} strokeWidth={1.5} class="recent-icon" />
            <span class="recent-name">{$t('app.fromClipboard')}</span>
            {#if pasteShortcut}
                <span class="clipboard-shortcut">{pasteShortcut}</span>
            {/if}
        </button>
    {/if}

    {#if recent.length > 0}
        <nav class="recent" aria-label={$t('app.recentFolders')}>
            <h2 class="recent-title">{$t('app.recentFolders')}</h2>
            {#each recent as folder (folder)}
                <button
                    class="recent-item"
                    onclick={() => openFolder(folder)}
                    oncontextmenu={(e) => showMenu(e, folder)}
                    title={folder}
                >
                    <Icon name="folder" size={16} strokeWidth={1.5} class="recent-icon" />
                    <span class="recent-name">{displayNameOf(folder)}</span>
                    <span class="recent-path">{folder}</span>
                </button>
            {/each}
        </nav>
    {/if}
</div>

<style>
    .start-screen {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-lg);
        color: var(--text-secondary);
        text-align: center;
    }

    .hint {
        font-size: var(--font-lg);
        margin: 0;
    }

    .recent {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        width: min(420px, 60vw);
        text-align: left;
    }

    .recent-title {
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.5px;
        color: var(--text-muted);
        margin: 0 0 var(--space-2xs) var(--space-sm);
    }

    .recent-item {
        display: grid;
        grid-template-columns: auto 1fr;
        grid-template-rows: auto auto;
        column-gap: var(--space-sm);
        align-items: center;
        padding: var(--space-xs) var(--space-sm);
        border: none;
        border-radius: var(--radius-md);
        background: transparent;
        color: inherit;
        cursor: pointer;
        text-align: left;
        transition:
            background-color var(--duration-base),
            color var(--duration-base);
    }

    .recent-item:hover {
        background: var(--bg-tertiary);
        color: var(--text-primary);
    }

    .clipboard-item {
        width: min(420px, 60vw);
    }

    .clipboard-shortcut {
        font-size: var(--font-2xs);
        color: var(--text-muted);
    }

    .start-screen :global(.recent-icon) {
        grid-row: 1 / span 2;
        flex-shrink: 0;
    }

    .recent-name {
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
    }

    /* A path longer than the row is truncated from the start; the tail matters more. */
    .recent-path {
        font-size: var(--font-2xs);
        color: var(--text-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        direction: rtl;
        text-align: left;
    }
</style>
