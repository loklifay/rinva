<script lang="ts">
    import { onDestroy } from 'svelte';
    import { Button, CloseButton, Icon } from '#lib/components/ui/index.js';
    import FileDateRow from '#lib/components/sidebar/FileDateRow.svelte';
    import { contextMenuStore, type ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
    import { locale, t } from '#lib/i18n/index.js';
    import {
        destinationRevision,
        getFileDates,
        loadImage,
        type FileRevision
    } from '#lib/services/tauri/index.js';
    import {
        createFileDates,
        shownDateRows,
        type FileDateKind
    } from '#lib/services/file-date-editor.svelte.js';
    import type { IconName } from '#lib/icons.js';
    import { buildGalleryFileMenu } from './galleryContextMenu';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { formatFileSize } from '#lib/utils.js';
    import { deleteImageToTrashWithToast } from '#lib/services/file-actions.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import type { ImageEntry } from '#lib/types/index.js';

    interface Props {
        image: ImageEntry;
        onClose: () => void;
        onDelete?: (path: string) => void;
    }

    let { image, onClose, onDelete }: Props = $props();

    let previewAnimating = $state(true);
    let previewImageData = $state<string | null>(null);
    let previewImageWidth = $state(0);
    let previewImageHeight = $state(0);
    let previewLoading = $state(true);

    const fileDates = createFileDates();
    const DATE_ICONS: Record<FileDateKind, IconName> = { created: 'clock', modified: 'edit' };
    const dateRows = $derived(shownDateRows(fileDates.rows, $locale ?? undefined));

    let previewBgSetting = $derived(settingsStore.state.appearance.galleryPreviewBackground);

    /** Discards a late response for a previous file or version. */
    let loadToken = 0;

    let shownPath: string | null = null;
    /** Version of the file the shown image was read from. The delete removes only this one. */
    let shownRevision: Promise<FileRevision | null> = Promise.resolve(null);

    $effect(() => {
        requestAnimationFrame(() => {
            previewAnimating = false;
        });

        loadPreviewData();
    });

    /** An unread version is `null`: the backend then has nothing to compare with. */
    async function readRevision(path: string): Promise<FileRevision | null> {
        if (galleryStore.readOnly) return null;
        return destinationRevision(path).catch(() => null);
    }

    /**
     * A date failure leaves empty strings, no toast. A rewritten file keeps its previous image and
     * version on screen until the new one is read.
     */
    async function loadPreviewData() {
        const token = ++loadToken;
        const path = image.path;
        // Read before the image: a file replaced in between is then refused, not deleted.
        const revision = readRevision(path);

        if (path !== shownPath) {
            shownPath = path;
            shownRevision = revision;
            previewLoading = true;
            previewImageData = null;
            fileDates.target(path);
            fileDates.clear();
        }

        void getFileDates(path)
            .catch(() => null)
            .then((dates) => {
                if (token === loadToken) fileDates.loaded(path, dates);
            });

        try {
            await revision;
            const data = await loadImage(path);
            if (token !== loadToken) return;

            shownRevision = revision;
            previewImageData = data.data;
            previewImageWidth = data.width;
            previewImageHeight = data.height;
        } catch (e) {
            if (token !== loadToken) return;
            shownRevision = revision;
            previewImageData = null;
            console.error('Failed to load preview:', e);
            toast.error($t('toast.openFailed'));
        } finally {
            if (token === loadToken) previewLoading = false;
        }
    }

    function buildContextMenuItems(): ContextMenuEntry[] {
        return buildGalleryFileMenu({
            path: image.path,
            onDelete: handleDelete,
            readOnly: galleryStore.readOnly
        });
    }

    function handleContextMenu(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();

        contextMenuStore.open(e.clientX, e.clientY, buildContextMenuItems(), 'preview');
    }

    let destroyed = false;
    onDestroy(() => {
        destroyed = true;
    });

    /** Closes only this preview of this file: it may have been closed or moved on meanwhile. */
    async function handleDelete() {
        const path = image.path;
        const expected = (await shownRevision) ?? undefined;
        if (!(await deleteImageToTrashWithToast(path, expected))) return;
        onDelete?.(path);
        if (!destroyed && image.path === path) onClose();
    }
</script>

<div
    class="preview-overlay"
    class:animating={previewAnimating}
    role="none"
    onclick={(e) => {
        if (e.target !== e.currentTarget) return;
        contextMenuStore.close();
        onClose();
    }}
>
    <div class="preview-container" class:animating={previewAnimating}>
        <div
            class="preview-image-area"
            class:bg-transparent={previewBgSetting.type === 'transparent'}
            class:bg-checkerboard={previewBgSetting.type === 'checkerboard'}
            class:bg-color={previewBgSetting.type === 'color'}
            style:--preview-bg-color={previewBgSetting.color}
            role="group"
            aria-label={image.name}
            oncontextmenu={handleContextMenu}
        >
            {#if previewLoading}
                <div class="preview-loading">
                    <div class="spinner large"></div>
                </div>
            {:else if previewImageData}
                <img
                    src={previewImageData}
                    alt={image.name}
                    class="preview-img"
                    draggable="false"
                />
            {:else}
                <div class="preview-error">
                    <Icon name="image" size={48} strokeWidth={1.5} />
                    <span>{image.name}</span>
                </div>
            {/if}
        </div>
        <div class="preview-info">
            <CloseButton
                size={28}
                variant="dark"
                class="preview-close"
                onclick={onClose}
                title={$t('settings.close')}
            />

            <h3 class="preview-panel-title">{$t('details.title')}</h3>

            <div class="preview-details-list">
                <div class="preview-detail-item">
                    <div class="preview-detail-icon">
                        <Icon name="file" strokeWidth={1.5} />
                    </div>
                    <div class="preview-detail-content">
                        <span class="preview-detail-main">{image.name}</span>
                    </div>
                </div>

                <div class="preview-detail-item">
                    <div class="preview-detail-icon">
                        <Icon name="layout" strokeWidth={1.5} />
                    </div>
                    <div class="preview-detail-content">
                        <span class="preview-detail-main">{$t('details.sizeInfo')}</span>
                        <span class="preview-detail-sub">
                            {#if previewImageWidth && previewImageHeight}
                                {previewImageWidth} x {previewImageHeight}
                                <span class="preview-size-separator">|</span>
                            {/if}
                            {formatFileSize(image.size, $locale ?? undefined)}
                        </span>
                    </div>
                </div>

                {#each dateRows as row (row.kind)}
                    <div class="preview-detail-item">
                        <div class="preview-detail-icon">
                            <Icon name={DATE_ICONS[row.kind]} strokeWidth={1.5} />
                        </div>
                        <div class="preview-detail-content">
                            <FileDateRow
                                class="preview-file-date"
                                editor={row.editor}
                                label={$t(row.labelKey)}
                                display={row.display}
                            />
                        </div>
                    </div>
                {/each}

                <div class="preview-detail-item preview-path-item">
                    <div class="preview-detail-icon">
                        <Icon name="folder" strokeWidth={1.5} />
                    </div>
                    <div class="preview-detail-content">
                        <span class="preview-detail-main">{$t('details.filePath')}</span>
                        <span class="preview-path-value">{image.path}</span>
                    </div>
                </div>
            </div>

            {#if !galleryStore.readOnly}
                <Button variant="danger" class="preview-delete-btn" onclick={handleDelete}>
                    <Icon name="delete" strokeWidth={1.5} />
                    {$t('contextMenu.delete')}
                </Button>
            {/if}
        </div>
    </div>
</div>

<style>
    .preview-overlay {
        /* Opaque steps: translucent --on-dark-panel blends into the dimmed gallery. */
        --preview-stage-bg: #0a0a0a;
        --preview-panel-bg: #0f0f0f;

        position: fixed;
        inset: 0;
        background: var(--on-dark-scrim-strong);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: var(--z-gallery-preview);
        backdrop-filter: blur(12px);
        animation: previewFadeIn 0.2s ease;
    }

    .preview-overlay.animating {
        opacity: 0;
    }

    @keyframes previewFadeIn {
        from {
            opacity: 0;
        }
        to {
            opacity: 1;
        }
    }

    .preview-container {
        display: flex;
        max-width: 90vw;
        max-height: 85vh;
        background: var(--preview-stage-bg);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xl);
        overflow: hidden;
        box-shadow: var(--shadow-xl);
        animation: previewSlideIn 0.25s ease;
    }

    .preview-container.animating {
        opacity: 0;
        transform: scale(0.95);
    }

    @keyframes previewSlideIn {
        from {
            opacity: 0;
            transform: scale(0.95);
        }
        to {
            opacity: 1;
            transform: scale(1);
        }
    }

    .preview-image-area {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 400px;
        min-height: 300px;
        background: var(--preview-stage-bg);
    }

    .preview-image-area.bg-transparent {
        background: var(--preview-stage-bg);
    }

    .preview-image-area.bg-checkerboard {
        background-image:
            linear-gradient(45deg, var(--on-dark-checker-light) 25%, transparent 25%),
            linear-gradient(-45deg, var(--on-dark-checker-light) 25%, transparent 25%),
            linear-gradient(45deg, transparent 75%, var(--on-dark-checker-light) 75%),
            linear-gradient(-45deg, transparent 75%, var(--on-dark-checker-light) 75%);
        background-size: 20px 20px;
        background-position:
            0 0,
            0 10px,
            10px -10px,
            -10px 0px;
        background-color: var(--on-dark-checker-dark);
    }

    .preview-image-area.bg-color {
        background: var(--preview-bg-color, #808080);
    }

    .preview-loading {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        height: 100%;
    }

    .spinner {
        width: 24px;
        height: 24px;
        border: 2px solid var(--on-dark-dim);
        border-top-color: var(--on-dark);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .spinner.large {
        width: 48px;
        height: 48px;
        border-width: 3px;
    }

    .preview-error {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-md);
        color: var(--on-dark-muted);
        padding: var(--space-2xl);
    }

    .preview-error span {
        font-size: var(--font-lg);
        text-align: center;
        max-width: 300px;
        word-break: break-all;
    }

    .preview-img {
        max-width: 100%;
        max-height: 85vh;
        object-fit: contain;
    }

    .preview-info :global(.preview-close) {
        position: absolute;
        top: 0.75rem;
        right: 0.75rem;
    }

    .preview-info {
        width: 300px;
        padding: var(--space-lg) var(--space-lg);
        background: var(--preview-panel-bg);
        border-left: 1px solid var(--on-dark-border-soft);
        display: flex;
        flex-direction: column;
        position: relative;
    }

    .preview-panel-title {
        margin: 0 0 var(--space-lg) 0;
        font-size: var(--font-md);
        font-weight: var(--weight-semibold);
        color: var(--on-dark-muted);
        text-transform: uppercase;
        letter-spacing: 0.75px;
    }

    .preview-details-list {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        flex: 1;
    }

    .preview-detail-item {
        display: flex;
        gap: var(--space-md);
        align-items: flex-start;
    }

    .preview-detail-icon {
        flex-shrink: 0;
        width: 32px;
        height: 32px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--on-dark-fill);
        border-radius: var(--radius-lg);
        color: var(--on-dark-muted);
    }

    .preview-detail-content {
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        min-width: 0;
    }

    .preview-detail-main {
        font-size: var(--font-lg);
        color: var(--on-dark-body);
        word-break: break-all;
    }

    .preview-detail-sub {
        font-size: var(--font-sm);
        color: var(--on-dark-muted);
        display: flex;
        align-items: center;
        gap: var(--space-xs);
    }

    .preview-size-separator {
        color: var(--on-dark-idle);
    }

    .preview-details-list :global(.preview-file-date) {
        --file-date-fg: var(--on-dark-body);
        --file-date-muted: var(--on-dark-muted);
        --file-date-value: var(--on-dark-muted);
        --file-date-separator: var(--on-dark-idle);
    }

    .preview-path-item .preview-detail-content {
        position: relative;
    }

    .preview-path-value {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
        word-break: break-all;
        background: var(--on-dark-fill);
        padding: var(--space-xs) var(--space-sm);
        border-radius: var(--radius-md);
        line-height: 1.4;
    }

    .preview-info :global(.preview-delete-btn) {
        --btn-danger-bg: var(--on-dark-danger-fill);
        --btn-danger-bg-hover: var(--on-dark-danger-fill-hover);
        --btn-danger-fg: var(--on-dark-danger);

        margin-top: auto;
    }
</style>
