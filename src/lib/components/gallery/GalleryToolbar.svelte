<script lang="ts">
    import { CloseButton, Icon, IconButton } from '#lib/components/ui/index.js';
    import SortFilterMenu from '#lib/components/viewer/SortFilterMenu.svelte';
    import type { MarkLabel } from '#lib/services/tauri/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { overlayLayer } from '#lib/stores/overlay.svelte.js';
    import { onDestroy } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import type { TypeFilter } from '#lib/utils.js';
    import { isPropertyFilterActive, type PropertyFilter } from './propertyFilter';
    import type { GroupBy, ImageEntry, SortBy, SortOrder } from '#lib/types/index.js';

    interface Props {
        filteredImages: ImageEntry[];
        searchQuery: string;
        typeFilter: TypeFilter;
        onTypeFilterChange: (typeFilter: TypeFilter) => void;
        ratings: ReadonlySet<number>;
        labels: ReadonlySet<MarkLabel>;
        onRatingsChange: (ratings: Set<number>) => void;
        onLabelsChange: (labels: Set<MarkLabel>) => void;
        propertyFilter: PropertyFilter;
        onPropertyFilterChange: (filter: PropertyFilter) => void;
        sortBy: SortBy;
        sortOrder: SortOrder;
        groupBy: GroupBy;
        groupOrder: SortOrder;
        scale: number;
        isSelectionMode: boolean;
        selectedCount: number;
        onOpenSettings?: () => void;
        onOpenFolder?: () => void;
        onClose?: () => void;
        onShowDuplicates?: () => void;
        onSortByChange: (sortBy: SortBy) => void;
        onSortOrderChange: (sortOrder: SortOrder) => void;
        onGroupByChange: (groupBy: GroupBy) => void;
        onGroupOrderChange: (groupOrder: SortOrder) => void;
        onDeleteSelected: () => void;
        onClearSelection: () => void;
        onBatchConvert?: () => void;
        onBatchResize?: () => void;
        onBatchRename?: () => void;
        onBatchMetadata?: () => void;
        onBatchDate?: () => void;
        onBatchAction?: () => void;
        onBatchPrint?: () => void;
    }

    let {
        filteredImages,
        searchQuery,
        typeFilter,
        onTypeFilterChange,
        ratings,
        labels,
        onRatingsChange,
        onLabelsChange,
        propertyFilter,
        onPropertyFilterChange,
        sortBy,
        sortOrder,
        groupBy,
        groupOrder,
        scale,
        isSelectionMode,
        selectedCount,
        onOpenSettings,
        onOpenFolder,
        onClose,
        onShowDuplicates,
        onSortByChange,
        onSortOrderChange,
        onGroupByChange,
        onGroupOrderChange,
        onDeleteSelected,
        onClearSelection,
        onBatchConvert,
        onBatchResize,
        onBatchRename,
        onBatchMetadata,
        onBatchDate,
        onBatchAction,
        onBatchPrint
    }: Props = $props();

    /** A layer rather than a local flag, so Escape goes to the menu, not the gallery below. */
    const sortMenu = overlayLayer('gallerySortMenu');
    onDestroy(() => (sortMenu.open = false));

    let filtered = $derived(
        typeFilter.types.size > 0 ||
            ratings.size > 0 ||
            labels.size > 0 ||
            isPropertyFilterActive(propertyFilter)
    );

    /** With archives in the folder the counter says "N items", since an archive is not an image. */
    let countKey = $derived(
        galleryStore.state.images.some((image) => image.isArchive)
            ? 'status.items'
            : 'status.images'
    );

    function closeSortMenu() {
        sortMenu.open = false;
    }
</script>

{#if sortMenu.open}
    <SortFilterMenu
        {sortBy}
        contentUnread={galleryStore.extractsPagesLazily}
        {sortOrder}
        {groupBy}
        {groupOrder}
        {typeFilter}
        {onTypeFilterChange}
        {ratings}
        {labels}
        {onRatingsChange}
        {onLabelsChange}
        {propertyFilter}
        {onPropertyFilterChange}
        {onSortByChange}
        {onSortOrderChange}
        {onGroupByChange}
        {onGroupOrderChange}
        onClose={closeSortMenu}
    />
{/if}

<div class="gallery-controls">
    <div class="controls-left">
        <IconButton title={$t('settings.title')} onclick={onOpenSettings}>
            <Icon name="settings" />
        </IconButton>

        <IconButton title={$t('shortcuts.changeFolder')} onclick={onOpenFolder}>
            <Icon name="folder" />
        </IconButton>

        <div class="separator"></div>

        <IconButton title={$t('gallery.backToViewer')} onclick={onClose}>
            <Icon name="image" />
        </IconButton>

        <IconButton
            title={$t('sort.title')}
            active={sortMenu.open || filtered}
            onclick={() => {
                sortMenu.open = !sortMenu.open;
                contextMenuStore.close();
            }}
        >
            <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <path d="M3 6h18M6 12h12M9 18h6" />
            </svg>
        </IconButton>

        <!-- Archive and clipboard listings are cache copies with no subfolders. -->
        <IconButton
            title={$t('gallery.subfolders')}
            active={galleryStore.state.recursive}
            disabled={galleryStore.readOnly || !galleryStore.state.directory}
            onclick={() => void galleryStore.setRecursive(!galleryStore.state.recursive)}
        >
            <Icon name="subfolders" />
        </IconButton>

        <div class="separator"></div>

        <IconButton title={$t('duplicates.findDuplicates')} onclick={() => onShowDuplicates?.()}>
            <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <rect x="8" y="8" width="12" height="12" rx="2" />
                <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
            </svg>
        </IconButton>
    </div>

    <div class="controls-center">
        <!-- Not a live region: the count grows while listing and would be announced each time. -->
        <span class="image-count">
            {#if searchQuery || filtered}
                {filteredImages.length} / {galleryStore.state.images.length}
                {$t(countKey, { values: { count: galleryStore.state.images.length } })}
            {:else}
                {galleryStore.state.images.length}
                {$t(countKey, { values: { count: galleryStore.state.images.length } })}
            {/if}
        </span>
    </div>

    <div class="controls-right">
        <span class="scale-value">{scale}%</span>

        <IconButton
            title={$t('view.zoomOut')}
            onclick={() => settingsStore.setGalleryScale(scale - 10)}
        >
            <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <circle cx="11" cy="11" r="8" />
                <path d="M21 21l-4.35-4.35M8 11h6" />
            </svg>
        </IconButton>

        <input
            type="range"
            class="scale-slider"
            min="50"
            max="200"
            step="10"
            value={scale}
            oninput={(e) =>
                settingsStore.setGalleryScale(parseInt((e.target as HTMLInputElement).value))}
        />

        <IconButton
            title={$t('view.zoomIn')}
            onclick={() => settingsStore.setGalleryScale(scale + 10)}
        >
            <Icon name="zoomIn" />
        </IconButton>

        <IconButton title={$t('view.zoomReset')} onclick={() => settingsStore.setGalleryScale(100)}>
            <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" />
                <path d="M23 10v-4h-4M1 14v4h4" />
            </svg>
        </IconButton>
    </div>
</div>

{#if isSelectionMode && selectedCount > 0}
    <div class="selection-float">
        <div class="selection-info floating-surface">
            <span class="selection-count">{selectedCount}</span>
            <span class="selection-label">
                {$t('status.images', { values: { count: selectedCount } })}
            </span>
            <CloseButton
                size={28}
                onclick={onClearSelection}
                title={$t('duplicates.clearSelection')}
            />
        </div>
        <div class="selection-actions floating-surface">
            <IconButton onclick={() => onBatchConvert?.()} title={$t('batch.convert')}>
                <Icon name="convert" strokeWidth={1.5} />
            </IconButton>
            <IconButton onclick={() => onBatchResize?.()} title={$t('batch.resize')}>
                <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                >
                    <path d="M21 21l-6-6m6 6v-4.8m0 4.8h-4.8" />
                    <path d="M3 16.2V21m0 0h4.8M3 21l6-6" />
                    <path d="M21 7.8V3m0 0h-4.8M21 3l-6 6" />
                    <path d="M3 7.8V3m0 0h4.8M3 3l6 6" />
                </svg>
            </IconButton>
            <IconButton onclick={() => onBatchRename?.()} title={$t('batch.rename')}>
                <Icon name="edit" strokeWidth={1.5} />
            </IconButton>
            {#if !galleryStore.readOnly}
                <IconButton onclick={() => onBatchMetadata?.()} title={$t('batch.metadata')}>
                    <Icon name="properties" strokeWidth={1.5} />
                </IconButton>
                <IconButton onclick={() => onBatchDate?.()} title={$t('batch.date')}>
                    <Icon name="clock" strokeWidth={1.5} />
                </IconButton>
                <IconButton onclick={() => onBatchAction?.()} title={$t('batchAction.menu')}>
                    <Icon name="actions" strokeWidth={1.5} />
                </IconButton>
            {/if}
            <IconButton onclick={() => onBatchPrint?.()} title={$t('batch.print')}>
                <Icon name="print" strokeWidth={1.5} />
            </IconButton>
            {#if !galleryStore.readOnly}
                <div class="actions-separator"></div>
                <IconButton
                    class="delete-selected"
                    onclick={onDeleteSelected}
                    title={$t('contextMenu.delete')}
                >
                    <Icon name="delete" strokeWidth={1.5} />
                </IconButton>
            {/if}
        </div>
    </div>
{/if}

<style>
    .gallery-controls {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 52px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 var(--space-lg);
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(10px);
        border-top: 1px solid var(--fullscreen-panel-border);
        gap: var(--space-lg);
        user-select: none;
        -webkit-user-select: none;
        z-index: 100;
    }

    .gallery-controls .separator {
        width: 1px;
        height: 24px;
        background: var(--border);
        margin: 0 var(--space-sm);
    }

    .gallery-controls :global(.icon-btn) {
        background: transparent !important;
        color: var(--fullscreen-text-muted);
        transition: color var(--duration-base);
    }

    .gallery-controls :global(.icon-btn:hover:not(:disabled)) {
        background: transparent !important;
        color: var(--fullscreen-text);
    }

    .gallery-controls :global(.icon-btn.active) {
        background: transparent !important;
        color: var(--accent);
    }

    .gallery-controls :global(.icon-btn.active svg) {
        stroke-width: 2.5;
    }

    /* The viewer step: a 4px gap plus 2px slot borders in `ImageControls`. */
    .gallery-controls .controls-left,
    .gallery-controls .controls-center,
    .gallery-controls .controls-right {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .gallery-controls .controls-center {
        flex: 1;
        justify-content: center;
    }

    .gallery-controls .image-count {
        font-size: var(--font-lg);
        color: var(--text-secondary);
    }

    .gallery-controls .scale-value {
        min-width: 50px;
        text-align: center;
        font-size: var(--font-lg);
        color: var(--text-secondary);
    }

    .gallery-controls .scale-slider {
        width: 80px;
        height: 4px;
        cursor: pointer;
        accent-color: var(--accent);
    }

    /* Batch progress is centered at the same height. */
    .selection-float {
        position: absolute;
        left: var(--space-lg);
        right: var(--space-lg);
        bottom: calc(var(--chrome-bar-height) + var(--space-md));
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: var(--space-md);
        pointer-events: none;
        z-index: 150;
        animation: selection-rise var(--duration-base) ease;
    }

    @keyframes selection-rise {
        from {
            opacity: 0;
            transform: translateY(10px);
        }
        to {
            opacity: 1;
            transform: translateY(0);
        }
    }

    .selection-info,
    .selection-actions {
        --icon-btn-fg: var(--fullscreen-text-muted);
        --icon-btn-fg-hover: var(--fullscreen-text);
        --icon-btn-bg-hover: var(--fullscreen-panel-border);

        display: flex;
        align-items: center;
        pointer-events: auto;
    }

    .selection-info {
        gap: var(--space-sm);
        padding: var(--space-xs) var(--space-xs) var(--space-xs) var(--space-lg);
    }

    .selection-count {
        font-size: var(--font-2xl);
        font-weight: var(--weight-semibold);
        font-variant-numeric: tabular-nums;
    }

    .selection-label {
        font-size: var(--font-lg);
        color: var(--fullscreen-text-muted);
    }

    .selection-info :global(.close-button) {
        color: var(--fullscreen-text-muted);
    }

    .selection-info :global(.close-button:hover:not(:disabled)) {
        background: var(--fullscreen-panel-border);
        color: var(--fullscreen-text);
    }

    .selection-actions {
        gap: var(--space-2xs);
        padding: var(--space-xs);
    }

    .actions-separator {
        align-self: stretch;
        width: 1px;
        margin: var(--space-2xs) var(--space-2xs);
        background: var(--fullscreen-panel-border);
    }

    .selection-actions :global(.delete-selected) {
        --icon-btn-fg: var(--danger);
        --icon-btn-fg-hover: var(--danger);
    }

    /* In a narrow window the action row would overlap the centered progress badge. */
    @media (max-width: 1000px) {
        .selection-actions {
            flex-direction: column;
        }

        .actions-separator {
            align-self: stretch;
            width: auto;
            height: 1px;
            margin: var(--space-2xs);
        }
    }
</style>
