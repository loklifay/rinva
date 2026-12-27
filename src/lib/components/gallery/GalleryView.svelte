<script lang="ts" module>
    export type FrameWindow = 'saveAs' | 'compare' | 'removeBackground' | 'designer';
</script>

<script lang="ts">
    import { onDestroy, untrack } from 'svelte';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { overlayStore, overlayLayer } from '#lib/stores/overlay.svelte.js';
    import { SidecarWarnings } from '#lib/services/sidecar-warnings.js';
    import { deleteToTrash, undoBatchDeletion } from '#lib/services/trash.js';
    import type { DeletionRef } from '#lib/stores/trash.svelte.js';
    import { requestActionBatch } from '#lib/services/action-batch.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { BatchRun } from '#lib/services/batch-run.svelte.js';
    import {
        copyFilesWithToast,
        copyImageWithToast,
        copyPathWithToast,
        revealInExplorerReporting
    } from '#lib/services/file-actions.js';
    import {
        isKeyboardBusy,
        resolveShortcutAction,
        type ShortcutAction
    } from '#lib/services/keyboard/shortcuts.js';
    import { t } from '#lib/i18n/index.js';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import GalleryGrid from './GalleryGrid.svelte';
    import GalleryToolbar from './GalleryToolbar.svelte';
    import GalleryPreview from './GalleryPreview.svelte';
    import DuplicatesModal from './DuplicatesModal.svelte';
    import { SvelteSet } from 'svelte/reactivity';
    import type { ImageEntry, SortBy, SortOrder } from '#lib/types/index.js';
    import { filterImages } from '#lib/utils.js';
    import { marksStore } from '#lib/stores/marks.svelte.js';
    import { captureDatesStore } from '#lib/stores/captureDates.svelte.js';
    import { galleryCache } from '#lib/stores/galleryCache.svelte.js';
    import type { MarkLabel } from '#lib/services/tauri/index.js';
    import {
        filterByProperties,
        isPropertyFilterActive,
        listedProperties,
        needsCaptureDates,
        needsDimensions,
        NO_PROPERTY_FILTER,
        type PropertyFilter,
        type PropertyLookups
    } from './propertyFilter';
    import { liveSelection, withoutVanished, type HeldSelection } from './gridSelection';

    const duplicates = overlayLayer('duplicates');

    // A layer entry left after unmount would block the viewer hotkeys.
    onDestroy(() => {
        duplicates.open = false;
    });

    /** Shared empty sets for a disabled filter. */
    const EMPTY_RATINGS: ReadonlySet<number> = new Set();
    const EMPTY_LABELS: ReadonlySet<MarkLabel> = new Set();

    const propertyLookups: PropertyLookups = {
        dimensionsOf: (path) => galleryCache.dimensions.dimensions.get(path),
        captureDateOf: (path) => captureDatesStore.of(path)
    };

    interface Props {
        onClose?: () => void;
        onOpenSettings?: () => void;
        onOpenFolder?: () => void;
        onTrashHistory?: () => void;
        /** One request to open or close the search, taken once through `onSearchTaken`. */
        searchRequested?: boolean;
        onSearchTaken?: () => void;
        onBatchConvert?: (paths: string[]) => void;
        onBatchResize?: (paths: string[]) => void;
        onBatchRename?: (paths: string[]) => void;
        onBatchMetadata?: (paths: string[]) => void;
        onBatchDate?: (paths: string[]) => void;
        onBatchPrint?: (paths: string[]) => void;
        onRename?: (path: string) => void;
        onOpenWindow?: (window: FrameWindow, path: string) => void;
    }

    let {
        onClose,
        onOpenSettings,
        onOpenFolder,
        onTrashHistory,
        searchRequested = false,
        onSearchTaken,
        onBatchConvert,
        onBatchResize,
        onBatchRename,
        onBatchMetadata,
        onBatchDate,
        onBatchPrint,
        onRename,
        onOpenWindow
    }: Props = $props();

    let searchQuery = $state('');
    let searchVisible = $state(false);

    function closeSearch() {
        clearSearchDebounce();
        searchVisible = false;
        searchQuery = '';
    }

    function toggleSearch() {
        if (searchVisible) {
            closeSearch();
            return;
        }
        searchVisible = true;
        setTimeout(() => gridRef?.focusSearch(), 0);
    }

    $effect(() => {
        if (!searchRequested) return;
        untrack(() => {
            onSearchTaken?.();
            toggleSearch();
        });
    });

    let gridRef:
        | {
              focusSearch: () => void;
              keyboardTargets: () => string[];
              shownPaths: () => readonly string[];
          }
        | undefined = $state();

    // The type filter lives in the store because the viewer navigates by it too.
    let sortBy = $derived(galleryStore.effectiveSortBy);
    let sortOrder = $derived(galleryStore.state.sortOrder);
    let groupBy = $derived(galleryStore.state.groupBy);
    let groupOrder = $derived(galleryStore.state.groupOrder);
    let typeFilter = $derived(galleryStore.state.typeFilter);
    let ratingFilter = $state<Set<number>>(new Set());
    let labelFilter = $state<Set<MarkLabel>>(new Set());

    // A hidden rating does not filter the list, as the menu could not clear it. The set is kept.
    let showRatings = $derived(settingsStore.state.behavior.showRatings);
    let showLabels = $derived(settingsStore.state.behavior.showLabels);
    let activeRatings = $derived(showRatings ? ratingFilter : EMPTY_RATINGS);
    let activeLabels = $derived(showLabels ? labelFilter : EMPTY_LABELS);

    // Ratings are read here, not on folder open, where the sweep would compete with thumbnails.
    $effect(() => {
        if (!showRatings && !showLabels) return;
        marksStore.loadDirectory(galleryStore.state.directory, galleryStore.state.images);
    });

    let heldSelection = $state.raw<HeldSelection>({ directory: null, paths: new Set() });
    /** Batch commands and keys must skip files hidden by a filter, the search or a collapsed group. */
    let listedPaths = $derived.by(() => {
        const collapsed = galleryStore.collapsedGroups;
        const shown =
            collapsed.size === 0
                ? filteredImages
                : filteredImages.filter((image) => !collapsed.has(galleryStore.groupKey(image)));
        return new Set(shown.map((image) => image.path));
    });
    let selectedImages = $derived(
        liveSelection(heldSelection, galleryStore.state.directory, () => listedPaths)
    );
    let isSelectionMode = $derived(selectedImages.size > 0);

    $effect(() => {
        if (galleryStore.state.loading) return;
        const images = galleryStore.state.images;
        const directory = galleryStore.state.directory;
        untrack(() => {
            heldSelection = withoutVanished(
                heldSelection,
                directory,
                () => new Set(images.map((image) => image.path))
            );
        });
    });
    const deleteRun = new BatchRun();

    /** The entry comes from the list, so a file rewritten on disk is shown again. */
    let previewPath = $state<string | null>(null);
    let previewImage = $derived(
        previewPath === null
            ? null
            : (galleryStore.state.images.find((image) => image.path === previewPath) ?? null)
    );
    let previewVisible = $derived(previewImage !== null);

    // A file that left the list and came back does not reopen its preview.
    $effect(() => {
        if (previewPath !== null && previewImage === null) closePreview();
    });

    // The gallery preview lives outside ModalManager, so it registers here.
    $effect(() => {
        overlayStore.set('galleryPreview', previewVisible);
        return () => overlayStore.set('galleryPreview', false);
    });

    const closeLayer: Record<string, () => void> = {
        galleryPreview: () => closePreview(),
        duplicates: () => {
            duplicates.open = false;
        },
        gallerySortMenu: () => overlayStore.set('gallerySortMenu', false)
    };

    let scale = $derived(settingsStore.state.gallery.scale);

    let chosenPropertyFilter = $state<PropertyFilter>(NO_PROPERTY_FILTER);
    /** The criteria an archive cannot answer are kept for the next folder. */
    let propertyFilter = $derived(
        galleryStore.extractsPagesLazily
            ? listedProperties(chosenPropertyFilter)
            : chosenPropertyFilter
    );

    function changePropertyFilter(next: PropertyFilter) {
        chosenPropertyFilter = galleryStore.extractsPagesLazily
            ? { ...chosenPropertyFilter, minSize: next.minSize, maxSize: next.maxSize }
            : next;
    }

    $effect(() => {
        if (needsCaptureDates(propertyFilter)) {
            captureDatesStore.load(
                'filter',
                galleryStore.state.directory,
                galleryStore.state.images
            );
        } else {
            captureDatesStore.stop('filter');
        }
    });
    onDestroy(() => captureDatesStore.stop('filter'));

    /**
     * Filter on what is known immediately; a separate stage so a batch of dates and dimensions
     * does not repeat the folder-wide name search.
     */
    let knownImages = $derived(
        filterByProperties(
            filterImages(galleryStore.state.images, {
                typeFilter,
                searchQuery,
                ratings: activeRatings,
                labels: activeLabels,
                marksOf: (path) => marksStore.of(path)
            }),
            listedProperties(propertyFilter),
            propertyLookups
        )
    );

    /**
     * List before the aspect-ratio filter, for dimension prefetch: the filtered list omits files
     * whose dimensions are still unknown.
     */
    let sweepImages = $derived.by(() => {
        if (!needsCaptureDates(propertyFilter)) return knownImages;
        void captureDatesStore.revision;
        return filterByProperties(
            knownImages,
            {
                ...NO_PROPERTY_FILTER,
                takenFrom: propertyFilter.takenFrom,
                takenTo: propertyFilter.takenTo
            },
            propertyLookups
        );
    });

    let filteredImages = $derived.by(() => {
        if (!needsDimensions(propertyFilter)) return sweepImages;
        void galleryCache.dimensionsVersion;
        return filterByProperties(
            sweepImages,
            { ...NO_PROPERTY_FILTER, aspects: propertyFilter.aspects },
            propertyLookups
        );
    });

    let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    function clearSearchDebounce() {
        if (searchDebounceTimer) {
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = null;
        }
    }

    function handleSearchQueryChange(v: string) {
        clearSearchDebounce();
        if (v === '') {
            searchQuery = '';
            return;
        }
        searchDebounceTimer = setTimeout(() => {
            searchQuery = v;
        }, 200);
    }

    onDestroy(() => {
        clearSearchDebounce();
    });

    function handleSortByChange(newSortBy: SortBy) {
        galleryStore.setSortBy(newSortBy);
    }

    function handleSortOrderChange(newSortOrder: SortOrder) {
        galleryStore.setSortOrder(newSortOrder);
    }

    function setSelection(paths: Set<string>) {
        heldSelection = { directory: galleryStore.state.directory, paths };
    }

    function clearSelection() {
        setSelection(new Set());
    }

    /** Deleted files leave the list in groups, since each new list is filtered and laid out again. */
    const REMOVAL_INTERVAL = 100;

    /** A single file is deleted without confirmation, as in the viewer; a batch is confirmed. */
    async function deletePaths(pathsToDelete: string[]) {
        if (pathsToDelete.length === 0 || galleryStore.readOnly || deleteRun.running) return;

        if (pathsToDelete.length > 1) {
            const confirmed = await confirm({
                title: $t('dialogs.deleteMultipleTitle'),
                message: $t('dialogs.deleteMultipleMessage', {
                    values: { count: pathsToDelete.length }
                }),
                confirmLabel: $t('dialogs.confirmDelete'),
                icon: 'delete'
            });
            if (!confirmed) return;
        }

        const deleted: DeletionRef[] = [];
        const sidecarWarnings = new SidecarWarnings();
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local to the run, not read by markup
        let unlisted = new Set<string>();
        let publishedAt = performance.now();
        const publishRemoved = () => {
            galleryStore.removeImages(unlisted);
            unlisted = new Set();
            publishedAt = performance.now();
        };

        deleteRun.start(pathsToDelete.length, $t('toast.deleting'));
        const previewFrom = pathsToDelete.length - settingsStore.state.trash.maxItems;
        try {
            for (const [index, path] of pathsToDelete.entries()) {
                if (deleteRun.cancelled) break;
                try {
                    const info = await deleteToTrash(path, {
                        withPreview: index >= previewFrom,
                        batch: sidecarWarnings
                    });
                    unlisted.add(path);
                    deleted.push(info);
                } catch {
                    deleteRun.failed++;
                }
                deleteRun.progress++;
                if (performance.now() - publishedAt >= REMOVAL_INTERVAL) publishRemoved();
            }
        } finally {
            publishRemoved();
            deleteRun.finish();
        }
        const failed = deleteRun.failed;

        if (deleted.length > 0) {
            toast.success($t('toast.movedToTrash'), {
                action: {
                    icon: 'undo',
                    label: $t('actions.undo'),
                    run: () => undoBatchDeletion(deleted)
                }
            });
        }
        sidecarWarnings.show();
        if (failed > 0) {
            toast.error($t('toast.deleteFailedCount', { values: { count: failed } }));
        }
    }

    function handlePreviewImage(image: ImageEntry) {
        previewPath = image.path;
    }

    function closePreview() {
        previewPath = null;
        contextMenuStore.close();
    }

    /** Pages follow the gallery order. */
    function printPaths(paths: Iterable<string>) {
        const targets = new Set(paths);
        const ordered = galleryStore.state.images
            .filter((image) => targets.has(image.path))
            .map((image) => image.path);
        if (ordered.length > 0) onBatchPrint?.(ordered);
    }

    const singleFileActions: Partial<Record<ShortcutAction, (path: string) => void>> = {
        copy: (path) => void copyImageWithToast(path),
        copyPath: (path) => void copyPathWithToast(path),
        openInExplorer: (path) => void revealInExplorerReporting(path),
        rename: renameFile,
        saveAs: (path) => openWindow('saveAs', path),
        compare: (path) => openWindow('compare', path),
        removeBackground: (path) => openWindow('removeBackground', path),
        designer: (path) => openWindow('designer', path)
    };

    function isImage(path: string): boolean {
        const entry = galleryStore.state.images.find((listed) => listed.path === path);
        return entry !== undefined && !entry.isArchive;
    }

    /** The name is edited in the details panel, which shows only images. */
    function renameFile(path: string) {
        if (isImage(path) && !galleryStore.readOnly) onRename?.(path);
    }

    function openWindow(window: FrameWindow, path: string) {
        if (isImage(path)) onOpenWindow?.(window, path);
    }

    /** An open layer owns the keys; the gallery closes its own layers topmost first. */
    function handleKeyDown(e: KeyboardEvent) {
        const top = overlayStore.top;
        if (top) {
            if (e.key === 'Escape' && top in closeLayer) closeLayer[top]();
            return;
        }

        if (e.ctrlKey && e.code === 'KeyA' && !(e.target instanceof HTMLInputElement)) {
            e.preventDefault();
            setSelection(
                new SvelteSet(gridRef?.shownPaths() ?? filteredImages.map((img) => img.path))
            );
            return;
        }

        const action = isKeyboardBusy(e) ? null : resolveShortcutAction(e);
        if (action === 'delete') {
            e.preventDefault();
            void deletePaths(gridRef?.keyboardTargets() ?? []);
            return;
        }

        if (action === 'print') {
            e.preventDefault();
            printPaths(gridRef?.keyboardTargets() ?? []);
            return;
        }

        if (action === 'copyAsFile') {
            e.preventDefault();
            const targets = gridRef?.keyboardTargets() ?? [];
            if (targets.length > 0) void copyFilesWithToast(targets);
            return;
        }

        const actOnFile = action && singleFileActions[action];
        if (actOnFile) {
            e.preventDefault();
            const targets = gridRef?.keyboardTargets() ?? [];
            if (targets.length === 1) actOnFile(targets[0]);
            return;
        }

        // Outside the search field the shortcut arrives as `searchRequested`.
        if ((e.ctrlKey || e.altKey) && isKeyboardBusy(e) && resolveShortcutAction(e) === 'search') {
            e.preventDefault();
            toggleSearch();
            return;
        }

        if (e.key === 'Escape') {
            if (searchVisible) {
                closeSearch();
            } else if (contextMenuStore.state.visible) {
                contextMenuStore.close();
            } else if (isSelectionMode) {
                clearSelection();
            } else {
                onClose?.();
            }
        }
    }
</script>

<svelte:window onkeydown={handleKeyDown} />

<GalleryGrid
    bind:this={gridRef}
    {filteredImages}
    {sweepImages}
    {searchQuery}
    {searchVisible}
    typeFiltered={typeFilter.types.size > 0 || isPropertyFilterActive(propertyFilter)}
    {scale}
    {selectedImages}
    {isSelectionMode}
    {onClose}
    onSelectionChange={setSelection}
    onDelete={(paths) => void deletePaths(paths)}
    onPreviewImage={handlePreviewImage}
    onSearchQueryChange={handleSearchQueryChange}
    onSearchClose={closeSearch}
    {onOpenFolder}
    {onTrashHistory}
/>

<GalleryToolbar
    {filteredImages}
    {searchQuery}
    {typeFilter}
    onTypeFilterChange={(value) => galleryStore.setTypeFilter(value)}
    ratings={activeRatings}
    labels={activeLabels}
    onRatingsChange={(value) => {
        ratingFilter = value;
    }}
    onLabelsChange={(value) => {
        labelFilter = value;
    }}
    {propertyFilter}
    onPropertyFilterChange={changePropertyFilter}
    {sortBy}
    {sortOrder}
    {groupBy}
    {groupOrder}
    {scale}
    {isSelectionMode}
    selectedCount={selectedImages.size}
    {onOpenSettings}
    {onOpenFolder}
    {onClose}
    onShowDuplicates={() => {
        duplicates.open = true;
    }}
    onSortByChange={handleSortByChange}
    onSortOrderChange={handleSortOrderChange}
    onGroupByChange={(v) => galleryStore.setGroupBy(v)}
    onGroupOrderChange={(v) => galleryStore.setGroupOrder(v)}
    onDeleteSelected={() => void deletePaths([...selectedImages])}
    onClearSelection={clearSelection}
    onBatchConvert={() => onBatchConvert?.([...selectedImages])}
    onBatchResize={() => onBatchResize?.([...selectedImages])}
    onBatchRename={() => onBatchRename?.([...selectedImages])}
    onBatchMetadata={() => onBatchMetadata?.([...selectedImages])}
    onBatchDate={() => onBatchDate?.([...selectedImages])}
    onBatchAction={() => requestActionBatch([...selectedImages])}
    onBatchPrint={() => printPaths(selectedImages)}
/>

{#if previewImage}
    <GalleryPreview image={previewImage} onClose={closePreview} />
{/if}

<DuplicatesModal bind:open={duplicates.open} />
