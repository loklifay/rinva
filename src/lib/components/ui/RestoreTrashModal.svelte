<script lang="ts">
    import Button from './Button.svelte';
    import Icon from './Icon.svelte';
    import Modal from './Modal.svelte';
    import { trashStore, type DeletedImageInfo } from '#lib/stores/trash.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText } from '#lib/errors.js';
    import { formatFileSize } from '#lib/utils.js';

    interface Props {
        open?: boolean;
        onRestore?: (item: DeletedImageInfo) => void;
    }

    let { open = $bindable(false), onRestore }: Props = $props();

    async function handleRestore(item: DeletedImageInfo) {
        try {
            await trashStore.restoreItem(item.originalPath);
            toast.success($t('trash.restored'));

            await galleryStore.syncDirectory();
            onRestore?.(item);

            if (!trashStore.hasItems) {
                open = false;
            }
        } catch (e) {
            toast.error($t('trash.restoreFailed'));
            console.error('Restore failed:', e);
        }
    }

    /** Clears only the restore list; the Windows Recycle Bin is untouched. */
    async function handleClear() {
        open = false;
        try {
            await trashStore.clear();
        } catch (e) {
            toast.error(`${$t('trash.clearFailed')}: ${errorText(e)}`);
        }
    }

    function formatDate(timestamp: number, lang: string | null | undefined): string {
        const date = new Date(timestamp * 1000);
        return date.toLocaleTimeString(lang ?? undefined, { hour: '2-digit', minute: '2-digit' });
    }
</script>

<Modal bind:open title={$t('trash.restoreTitle')} icon="trashHistory">
    {#if trashStore.hasItems}
        <div class="restore-grid">
            {#each trashStore.items as item (item.originalPath)}
                <button
                    class="restore-item"
                    onclick={() => handleRestore(item)}
                    disabled={trashStore.restoring}
                >
                    <div class="thumbnail-container">
                        {#if item.thumbnail}
                            <img src={item.thumbnail} alt={item.name} class="restore-thumbnail" />
                        {:else}
                            <div class="thumbnail-placeholder">
                                <Icon name="image" size={24} strokeWidth={1.5} />
                            </div>
                        {/if}
                        <div class="restore-overlay">
                            <Icon name="reset" size={20} />
                        </div>
                    </div>
                    <div class="restore-info">
                        <span class="restore-name" title={item.name}>{item.name}</span>
                        <span class="restore-meta">
                            {formatFileSize(item.size, $locale ?? undefined)} | {formatDate(
                                item.deletedAt,
                                $locale
                            )}
                        </span>
                    </div>
                </button>
            {/each}
        </div>
    {:else}
        <div class="empty-state">
            <svg
                width="48"
                height="48"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                opacity="0.5"
            >
                <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            </svg>
            <p>{$t('trash.empty')}</p>
        </div>
    {/if}

    {#snippet footer()}
        {#if trashStore.hasItems}
            <Button variant="danger-ghost" class="footer-start" icon="delete" onclick={handleClear}>
                {$t('trash.clearHistory')}
            </Button>
        {/if}
        <Button
            variant="secondary"
            icon="close"
            onclick={() => {
                open = false;
            }}
        >
            {$t('common.close')}
        </Button>
    {/snippet}
</Modal>

<style>
    .restore-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
        gap: var(--space-md);
        padding: var(--space-sm) 0;
        min-width: 320px;
        max-width: 600px;
    }

    .restore-item {
        display: flex;
        flex-direction: column;
        padding: var(--space-sm);
        background: var(--bg-secondary);
        border: 1px solid var(--border);
        border-radius: var(--radius-lg);
        cursor: pointer;
        transition:
            border-color var(--duration-base),
            box-shadow var(--duration-base),
            opacity var(--duration-base),
            transform var(--duration-base);
        text-align: left;
    }

    .restore-item:hover:not(:disabled) {
        border-color: var(--accent);
        transform: translateY(-2px);
        box-shadow: var(--shadow-md);
    }

    .restore-item:disabled {
        opacity: 0.6;
        cursor: not-allowed;
    }

    .thumbnail-container {
        position: relative;
        width: 100%;
        aspect-ratio: 1;
        border-radius: var(--radius-sm);
        overflow: hidden;
        background: var(--bg-tertiary);
    }

    .restore-thumbnail {
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .thumbnail-placeholder {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--text-secondary);
    }

    .restore-overlay {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--on-dark-scrim-soft);
        opacity: 0;
        transition: opacity var(--duration-base);
        color: white;
    }

    .restore-item:hover .restore-overlay {
        opacity: 1;
    }

    .restore-info {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        margin-top: var(--space-sm);
    }

    .restore-name {
        font-size: var(--font-sm);
        color: var(--text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .restore-meta {
        font-size: var(--font-2xs);
        color: var(--text-secondary);
    }

    .empty-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-md);
        padding: var(--space-3xl);
        color: var(--text-secondary);
        min-width: 320px;
    }

    .empty-state p {
        margin: 0;
        font-size: var(--font-lg);
    }
</style>
