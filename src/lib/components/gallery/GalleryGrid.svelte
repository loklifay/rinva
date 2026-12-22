<script lang="ts">
    import { Icon, SearchBar } from '#lib/components/ui/index.js';
    import { onDestroy, onMount, untrack } from 'svelte';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { marksStore } from '#lib/stores/marks.svelte.js';
    import { matchesShortcut } from '#lib/services/keyboard/index.js';
    import { contextMenuStore, type ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import { observeSize } from '#lib/services/observe-size.js';
    import { trailingThumbnailSize } from '#lib/components/thumbnails/trailingThumbnailSize.svelte.js';
    import { buildGalleryFileMenu } from './galleryContextMenu';
    import { openImageInViewer } from '#lib/services/open-image.js';
    import {
        requestThumbnails,
        reconcileWanted,
        cancelAllThumbnails
    } from '#lib/services/thumbnail-loader.js';
    import { duplicateFiles } from '#lib/services/file-transfer.svelte.js';
    import { cutFilesWithToast } from '#lib/services/file-actions.js';
    import { requestActionBatch } from '#lib/services/action-batch.svelte.js';
    import { SvelteSet } from 'svelte/reactivity';
    import { galleryCache } from '#lib/stores/galleryCache.svelte.js';
    import { createFolderSweep } from './folderSweep';
    import { BOX_RATIO, createThumbnailScheduler, type SchedulerItem } from './thumbnailScheduler';
    import { commandTargets, resolveItemClick } from './gridSelection';
    import { isFocusKey, nextFocus, scrollToShow, type FocusKey } from './gridKeyboard';
    import { rateGridTargets } from './gridRating';
    import { anchoredScrollTop, createDimensionFlush } from './gridViewport';
    import { coalesceFrame } from '#lib/frameThrottle.js';
    import {
        groupSize,
        headersInRange,
        shownOrder,
        shownPosition,
        visibleInRange,
        type LayoutHeader,
        type LayoutItem
    } from './masonryLayout';
    import { groupLabel } from '#lib/grouping.js';
    import { splitExtension } from '#lib/paths.js';
    import type { ImageEntry } from '#lib/types/index.js';

    interface Props {
        filteredImages: ImageEntry[];
        /**
         * List the dimension prefetch walks: before the aspect-ratio filter, which itself needs
         * those dimensions. Defaults to `filteredImages`.
         */
        sweepImages?: ImageEntry[];
        searchQuery: string;
        searchVisible: boolean;
        /** The type filter removed files, so an empty list means "no match", not "empty folder". */
        typeFiltered: boolean;
        scale: number;
        selectedImages: Set<string>;
        isSelectionMode: boolean;
        onClose?: () => void;
        onSelectionChange: (selected: Set<string>, selectionMode: boolean) => void;
        onDelete: (paths: string[]) => void;
        onPreviewImage: (image: ImageEntry) => void;
        onSearchQueryChange: (query: string) => void;
        onSearchClose: () => void;
        onOpenFolder?: () => void;
        onTrashHistory?: () => void;
    }

    let {
        filteredImages,
        sweepImages,
        searchQuery,
        searchVisible,
        typeFiltered,
        scale,
        selectedImages,
        isSelectionMode,
        onClose,
        onSelectionChange,
        onDelete,
        onPreviewImage,
        onSearchQueryChange,
        onSearchClose,
        onOpenFolder,
        onTrashHistory
    }: Props = $props();

    let containerRef: HTMLDivElement | undefined = $state();
    let containerWidth = $state(0);
    let containerHeight = $state(0);

    // The component unmounts on every gallery exit, while this state belongs to the folder.
    const dimensionRegistry = galleryCache.dimensions;
    const masonry = galleryCache.masonry;
    let scrollTop = $derived(galleryCache.scrollTop);

    let localSearchBarRef: { focus: () => void } | undefined = $state();

    export function focusSearch() {
        localSearchBarRef?.focus();
    }

    export function keyboardTargets(): string[] {
        return commandTargets(selectedImages, shown.paths, focusedPath);
    }

    export function shownPaths(): readonly string[] {
        return shown.paths;
    }

    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let longPressTriggered = $state(false);
    let anchorPath = $state<string | null>(null);

    let scaleVisible = $state(false);
    let scaleHideTimer: ReturnType<typeof setTimeout> | null = null;
    let lastScale = $state(100);

    let baseColumnWidth = $derived(settingsStore.state.gallery.minColumnWidth);
    let gap = $derived(settingsStore.state.gallery.gap);
    let backgroundOpacity = $derived(settingsStore.state.gallery.backgroundOpacity);
    let borderRadiusSetting = $derived(settingsStore.state.gallery.borderRadius);
    let borderWidthSetting = $derived(settingsStore.state.gallery.borderWidth);
    let showRatings = $derived(settingsStore.state.behavior.showRatings);
    let showLabels = $derived(settingsStore.state.behavior.showLabels);

    let actualBorderRadius = $derived(() => {
        if (borderRadiusSetting === -1) {
            return Math.max(4, Math.min(12, Math.round(columnWidth * 0.04)));
        }
        return borderRadiusSetting;
    });

    $effect(() => {
        if (scale !== lastScale) {
            lastScale = scale;
            scaleVisible = true;

            if (scaleHideTimer) {
                clearTimeout(scaleHideTimer);
            }

            scaleHideTimer = setTimeout(() => {
                scaleVisible = false;
            }, 3000);
        }
    });

    let columnWidth = $derived(Math.round(baseColumnWidth * (scale / 100)));

    let columns = $derived.by(() => {
        if (containerWidth === 0) return 1;
        return Math.max(1, Math.floor((containerWidth + gap) / (columnWidth + gap)));
    });

    let actualColumnWidth = $derived.by(() => {
        if (containerWidth === 0) return columnWidth;
        return Math.floor((containerWidth - (columns - 1) * gap) / columns);
    });

    /** Steps match the system thumbnail cache buckets (256/768). */
    let thumbnailSize = $derived.by(() => {
        const need = actualColumnWidth * (window.devicePixelRatio || 1);
        for (const step of [256, 512, 768, 1024]) {
            if (need <= step) return step;
        }
        return 1024;
    });

    const effectiveSize = trailingThumbnailSize(() => thumbnailSize);
    let effectiveThumbnailSize = $derived(effectiveSize.value);

    const thumbnails = galleryCache.thumbnails;
    const failedThumbnails = galleryCache.failed;

    const MAX_LOCAL_THUMBNAILS = 400;

    /** Group header height; the same value is in its styles. */
    const GROUP_HEADER_HEIGHT = 44;

    let groupBy = $derived(galleryStore.state.groupBy);
    let headersEnabled = $derived(
        settingsStore.state.gallery.showGroupHeaders && groupBy !== 'none'
    );

    /** The store computes the key with the same context as file order, so group bounds match. */
    let groupKeys = $derived.by(() => {
        if (!headersEnabled) return undefined;
        return filteredImages.map((image) => galleryStore.groupKey(image));
    });

    let collapsedGroups = $derived(galleryStore.collapsedGroups);

    let layout = $derived.by(() => {
        // The version is read as the dependency; the dimensions map itself is not reactive.
        void galleryCache.dimensionsVersion;
        return masonry.compute(
            filteredImages,
            dimensionRegistry.dimensions,
            {
                columns,
                columnWidth: actualColumnWidth,
                gap,
                groupKeys,
                headerHeight: headersEnabled ? GROUP_HEADER_HEIGHT : 0,
                collapsed: collapsedGroups
            },
            dimensionRegistry.takeChanged()
        );
    });

    let totalHeight = $derived(layout.totalHeight);

    let visiblePaths = $derived(filteredImages.map((image) => image.path));

    let shown = $derived(shownOrder(visiblePaths, groupKeys, collapsedGroups));

    let currentGroupKey = $derived.by(() => {
        const current = galleryStore.currentImage;
        if (!current || collapsedGroups.size === 0) return null;
        return galleryStore.groupKey(current);
    });

    const VISIBLE_BUFFER = 300;

    let visibleItems = $derived(
        visibleInRange(
            layout,
            scrollTop - VISIBLE_BUFFER,
            scrollTop + containerHeight + VISIBLE_BUFFER
        )
    );

    let visibleHeaders = $derived(
        headersInRange(
            layout,
            scrollTop - VISIBLE_BUFFER,
            scrollTop + containerHeight + VISIBLE_BUFFER
        )
    );

    function toSchedulerItem(item: LayoutItem): SchedulerItem {
        return {
            path: item.image.path,
            fileSize: item.image.size,
            modified: item.image.modified,
            center: item.y + item.height / 2
        };
    }

    const scheduler = createThumbnailScheduler({
        delivered: (path, size) => galleryCache.isDelivered(path, size),
        failures: failedThumbnails,
        request: (entries, size, box, onReady, onFailed) =>
            requestThumbnails(entries, size, onReady, onFailed, 'grid', box),
        reconcile: (size, wanted) => reconcileWanted(size, wanted, 'grid'),
        onDeliveries: (batch) => {
            for (const delivery of batch) {
                galleryCache.deliver(delivery.path, delivery.url, delivery.size);
                if (delivery.width && delivery.height) {
                    dimensionRegistry.setProvisional(
                        delivery.path,
                        delivery.width,
                        delivery.height
                    );
                }
            }
            if (dimensionRegistry.pendingCount > 0) dimensionFlush.schedule();
            galleryCache.capThumbnails(
                new Set(visibleItems.map((item) => item.image.path)),
                MAX_LOCAL_THUMBNAILS
            );
        },
        onActivity: () => folderSweep.bumpActivity(),
        visible: () => ({
            items: schedulable(visibleItems),
            size: effectiveThumbnailSize,
            center: scrollTop + containerHeight / 2
        })
    });

    /** An archive is not an image; the decoder would refuse a thumbnail request. */
    function schedulable(items: LayoutItem[]): SchedulerItem[] {
        return items.filter((item) => !item.image.isArchive).map(toSchedulerItem);
    }

    function scheduleThumbnails(items: LayoutItem[], size: number) {
        scheduler.schedule(schedulable(items), size, scrollTop + containerHeight / 2);
    }

    const folderSweep = createFolderSweep({
        // Inside an archive a sweep would unpack everything; ratios come from visible thumbnails.
        images: () =>
            galleryStore.state.source === 'archive' ? [] : (sweepImages ?? filteredImages),
        thumbnailSize: () => effectiveThumbnailSize,
        boxRatio: BOX_RATIO,
        hasPreciseDimensions: (path) => dimensionRegistry.hasPrecise(path),
        dimensionsEpoch: () => dimensionRegistry.epoch,
        setPreciseDimensions: (path, width, height, since) =>
            dimensionRegistry.setPrecise(path, width, height, since),
        onDimensionsReady: () => {
            if (dimensionRegistry.pendingCount > 0) dimensionFlush.schedule();
        }
    });

    $effect(() => {
        const dir = galleryStore.state.directory;
        if (!dir) return;
        folderSweep.reset(dir);
    });

    $effect(() => {
        void galleryCache.staleVersion;
        untrack(() => folderSweep.rescanDimensions());
    });

    function getFileExtension(filename: string): string {
        return splitExtension(filename).extension.toUpperCase();
    }

    const dimensionFlush = createDimensionFlush({
        count: () => filteredImages.length,
        flush: flushDimensions
    });

    function handleImageLoad(e: Event, imagePath: string) {
        const img = e.target as HTMLImageElement;
        if (img.naturalWidth && img.naturalHeight) {
            dimensionRegistry.setProvisional(imagePath, img.naturalWidth, img.naturalHeight);
            dimensionFlush.schedule();
        }
    }

    /** Anchor is the topmost visible tile; its offset from the viewport edge is preserved. */
    function flushDimensions() {
        const anchor = visibleItems[0];
        const offset = anchor ? anchor.y - scrollTop : 0;

        if (!dimensionRegistry.flush()) return;
        galleryCache.bumpDimensions();

        if (!anchor || !containerRef) return;
        const moved = layout.items[anchor.index];
        if (!moved || moved.image.path !== anchor.image.path) return;
        const corrected = anchoredScrollTop(moved.y, offset);
        if (Math.abs(corrected - containerRef.scrollTop) < 1) return;
        containerRef.scrollTop = corrected;
        galleryCache.scrollTop = corrected;
    }

    $effect(() => {
        if (!galleryCache.useDirectory(galleryStore.state.directory)) return;
        cancelAllThumbnails();
        scheduler.reset();
    });

    $effect(() => {
        const container = containerRef;
        if (!container) return;
        const saved = untrack(() => galleryCache.scrollTop);
        if (saved > 0 && container.scrollTop !== saved) container.scrollTop = saved;
    });

    $effect(() => {
        // The scheduler rewrites the sets it reads, so `untrack` prevents the effect re-running.
        const items = visibleItems;
        const size = effectiveThumbnailSize;
        void thumbnails;
        void galleryCache.staleVersion;
        untrack(() => scheduleThumbnails(items, size));
    });

    $effect(() => {
        folderSweep.start();
        return () => folderSweep.stop();
    });

    function handleItemClick(e: MouseEvent, image: ImageEntry, index: number) {
        e.preventDefault();
        e.stopPropagation();

        contextMenuStore.close();

        if (longPressTriggered) {
            longPressTriggered = false;
            return;
        }

        const outcome = resolveItemClick(
            {
                index: shownPosition(shown, index),
                path: image.path,
                shiftKey: e.shiftKey,
                ctrlKey: e.ctrlKey
            },
            {
                selected: selectedImages,
                anchor: anchorPath,
                selectionMode: isSelectionMode
            },
            shown.paths
        );

        if (outcome.kind === 'select') {
            anchorPath = outcome.anchor;
            const selected = new SvelteSet(outcome.selected);
            onSelectionChange(selected, selected.size > 0);
            return;
        }

        if (outcome.clearSelection) onSelectionChange(new Set(), false);
        openEntry(image);
    }

    /** An archive opens in place, as a folder. */
    function openEntry(image: ImageEntry) {
        if (image.isArchive) {
            void galleryStore.openDirectory(image.path);
            return;
        }
        openImageInViewer(image.path);
        onClose?.();
    }

    function buildGalleryContextMenuItems(image: ImageEntry): ContextMenuEntry[] {
        const targets = selectedImages.has(image.path) ? [...selectedImages] : [image.path];
        return buildGalleryFileMenu({
            path: image.path,
            targets,
            onOpen: () => openEntry(image),
            onDelete: () => onDelete(targets),
            readOnly: galleryStore.readOnly
        });
    }

    /** Nested archives are not images. */
    function applyActionToFolder(): ContextMenuEntry {
        const paths = galleryStore.state.images
            .filter((image) => !image.isArchive)
            .map((image) => image.path);
        return {
            id: 'applyActionFolder',
            label: $t('batchAction.menuFolder'),
            icon: 'actions',
            disabled: paths.length === 0,
            action: () => requestActionBatch(paths)
        };
    }

    function buildEmptyContextMenuItems(): ContextMenuEntry[] {
        return [
            {
                id: 'openFolder',
                label: $t('shortcuts.changeFolder'),
                icon: 'folder',
                action: () => onOpenFolder?.()
            },
            {
                id: 'trashHistory',
                label: $t('trash.restoreTitle'),
                icon: 'trashHistory',
                action: () => onTrashHistory?.()
            },
            ...(galleryStore.readOnly ? [] : [applyActionToFolder()]),
            { type: 'divider' },
            {
                id: 'switchToViewer',
                label: $t('gallery.switchToViewer'),
                icon: 'image',
                action: () => onClose?.()
            }
        ];
    }

    /** Selection in collapsing groups is cleared, so expanding does not restore it. */
    function setGroupsCollapsed(keys: readonly string[], collapsed: boolean) {
        contextMenuStore.close();
        const selected = selectedImages;
        const kept = new SvelteSet(selected);
        if (collapsed && groupKeys && kept.size > 0) {
            const hidden = new Set(keys);
            groupKeys.forEach((key, i) => {
                if (hidden.has(key)) kept.delete(visiblePaths[i]);
            });
        }
        galleryStore.setGroupsCollapsed(keys, collapsed);
        if (kept.size !== selected.size) onSelectionChange(kept, kept.size > 0);
    }

    function toggleGroup(e: MouseEvent, header: LayoutHeader) {
        e.stopPropagation();
        setGroupsCollapsed([header.key], !header.collapsed);
    }

    function handleHeaderContextMenu(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();

        const headers = layout.headers;
        const keys = headers.map((header) => header.key);
        contextMenuStore.open(
            e.clientX,
            e.clientY,
            [
                {
                    id: 'collapseAllGroups',
                    label: $t('gallery.groups.collapseAll'),
                    disabled: headers.every((header) => header.collapsed),
                    action: () => setGroupsCollapsed(keys, true)
                },
                {
                    id: 'expandAllGroups',
                    label: $t('gallery.groups.expandAll'),
                    disabled: headers.every((header) => !header.collapsed),
                    action: () => setGroupsCollapsed(keys, false)
                }
            ],
            'gallery'
        );
    }

    function handleContextMenu(e: MouseEvent, image: ImageEntry) {
        e.preventDefault();
        e.stopPropagation();

        contextMenuStore.open(e.clientX, e.clientY, buildGalleryContextMenuItems(image), 'gallery');
    }

    function handleEmptyContextMenu(e: MouseEvent) {
        if ((e.target as HTMLElement).closest('.gallery-item')) return;

        e.preventDefault();
        e.stopPropagation();

        contextMenuStore.open(e.clientX, e.clientY, buildEmptyContextMenuItems(), 'gallery');
    }

    function handleMouseDown(e: MouseEvent, image: ImageEntry) {
        if (e.button !== 0) return;

        longPressTriggered = false;
        if (image.isArchive) return;
        longPressTimer = setTimeout(() => {
            longPressTriggered = true;
            contextMenuStore.close();
            onPreviewImage(image);
        }, 500);
    }

    function handleMouseUp() {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
    }

    function handleMouseLeaveItem() {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
    }

    /**
     * Zoom step pending application; further clicks accumulate on it so three clicks per frame
     * give three steps. Reset by frame, not by prop, since the store may reject the value.
     */
    let scaleQueued = false;

    const scaleThrottle = coalesceFrame(
        (value: number) => {
            scaleQueued = false;
            settingsStore.setGalleryScale(value);
        },
        untrack(() => scale)
    );

    function handleWheel(e: WheelEvent) {
        if (!e.ctrlKey) return;

        e.preventDefault();
        const base = scaleQueued ? scaleThrottle.pending() : scale;
        scaleQueued = true;
        scaleThrottle.push(Math.max(50, Math.min(200, base + (e.deltaY > 0 ? -10 : 10))));
    }

    const scrollThrottle = coalesceFrame((value: number) => (galleryCache.scrollTop = value), 0);

    function handleScroll(e: Event) {
        scrollThrottle.push((e.target as HTMLDivElement).scrollTop);
        folderSweep.bumpActivity();
    }

    $effect(() => {
        if (!containerRef) return;
        return observeSize(containerRef, ({ width, height }) => {
            containerWidth = width;
            containerHeight = height;
        });
    });

    /**
     * Tile driven by the keyboard, kept as a path because the list is re-sorted. Tab and click
     * move it too.
     */
    let focusedPath = $state<string | null>(null);
    let focusedIndex = $derived(focusedPath === null ? -1 : shown.paths.indexOf(focusedPath));
    /**
     * Arrow keys keep real focus on the grid because a virtualized tile may be unrendered or
     * scroll away with it. A frame then shows the position; a focused tile draws its own ring.
     */
    let focusRing = $state(false);

    const uid = $props.id();
    const tileId = (index: number) => `${uid}-tile-${index}`;
    /** Only a rendered tile can be the listbox's active option. */
    let activeTileId = $derived.by(() => {
        const item = visibleItems.find((candidate) => candidate.image.path === focusedPath);
        return item ? tileId(item.index) : undefined;
    });

    function handleItemFocus(path: string) {
        focusedPath = path;
        focusRing = false;
    }

    /** The first arrow press lands on the current file. */
    function focusAfter(key: FocusKey): number | null {
        if (focusedIndex < 0 && key !== 'Home' && key !== 'End') {
            const current = shown.paths.indexOf(galleryStore.currentImage?.path ?? '');
            if (current >= 0) return current;
        }
        return nextFocus(key, focusedIndex, shown.paths.length, columns);
    }

    /** A field being typed in keeps its focus. */
    onMount(() => {
        if (document.activeElement instanceof HTMLInputElement) return;
        containerRef?.focus({ preventScroll: true });
    });

    function handleGridKeyDown(e: KeyboardEvent) {
        if (filteredImages.length === 0) return;
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

        const { key } = e;

        if (isFocusKey(key)) {
            e.preventDefault();
            e.stopPropagation();
            const next = focusAfter(key);
            if (next === null) return;
            focusedPath = shown.paths[next];
            focusRing = true;
            if (e.target !== containerRef) containerRef?.focus({ preventScroll: true });
            scrollToItem(shown.indices?.[next] ?? next);
            return;
        }
        if (
            rateGridTargets(
                e,
                settingsStore.state.shortcuts,
                () =>
                    galleryStore.readOnly
                        ? []
                        : commandTargets(selectedImages, shown.paths, focusedPath),
                (path, rating) => void marksStore.applyRating(path, rating)
            )
        ) {
            return;
        }
        if (matchesShortcut(e, settingsStore.state.shortcuts.duplicateFile)) {
            e.preventDefault();
            e.stopPropagation();
            const targets = commandTargets(selectedImages, shown.paths, focusedPath);
            if (targets.length > 0 && !galleryStore.readOnly) void duplicateFiles(targets);
        } else if (matchesShortcut(e, settingsStore.state.shortcuts.cutFile)) {
            e.preventDefault();
            e.stopPropagation();
            const targets = commandTargets(selectedImages, shown.paths, focusedPath);
            if (targets.length > 0 && !galleryStore.readOnly) void cutFilesWithToast(targets);
        } else if (
            (key === 'Enter' || key === ' ') &&
            !(e.target instanceof Element && e.target.closest('.group-header'))
        ) {
            if (focusedIndex < 0) return;
            e.preventDefault();
            e.stopPropagation();
            openEntry(filteredImages[shown.indices?.[focusedIndex] ?? focusedIndex]);
        }
    }

    function scrollToItem(index: number) {
        const item = layout.items[index];
        if (!item || !containerRef) return;

        const target = scrollToShow(item, containerRef.scrollTop, containerHeight, gap);
        if (target !== null) containerRef.scrollTop = target;
    }

    function handleContainerClick() {
        contextMenuStore.close();
    }

    onDestroy(() => {
        if (longPressTimer) clearTimeout(longPressTimer);
        if (scaleHideTimer) clearTimeout(scaleHideTimer);
        effectiveSize.cancel();
        dimensionFlush.cancel();
        scrollThrottle.cancel();
        scaleThrottle.cancel();
        scheduler.stop();
        cancelAllThumbnails(effectiveThumbnailSize, 'grid');
        folderSweep.stop();
    });
</script>

<svelte:window onmouseup={handleMouseUp} />

<div
    class="gallery-view"
    bind:this={containerRef}
    onwheel={handleWheel}
    onscroll={handleScroll}
    onclick={handleContainerClick}
    oncontextmenu={handleEmptyContextMenu}
    onkeydown={handleGridKeyDown}
    role="listbox"
    aria-label={$t('gallery.title')}
    aria-multiselectable={isSelectionMode}
    aria-activedescendant={activeTileId}
    tabindex="0"
    style:--gallery-opacity={backgroundOpacity / 100}
    style:--gallery-border-radius="{actualBorderRadius()}px"
    style:--gallery-border-width="{borderWidthSetting}px"
>
    {#if scaleVisible}
        <div class="scale-indicator">
            {scale}%
        </div>
    {/if}

    <div class="masonry-container" style:height="{totalHeight}px">
        {#each visibleHeaders as header (header.index)}
            <button
                type="button"
                class="group-header"
                class:holds-current={header.collapsed && header.key === currentGroupKey}
                style:top="{header.y}px"
                style:height="{header.height}px"
                aria-expanded={!header.collapsed}
                data-tooltip={header.collapsed
                    ? $t('gallery.groups.expand')
                    : $t('gallery.groups.collapse')}
                onclick={(e) => toggleGroup(e, header)}
                oncontextmenu={handleHeaderContextMenu}
            >
                <Icon
                    name="chevronDown"
                    size={16}
                    class={header.collapsed ? 'group-chevron collapsed' : 'group-chevron'}
                />
                <span class="group-title">{groupLabel(header.key, groupBy, $t)}</span>
                <span class="group-count">{groupSize(layout, header)}</span>
            </button>
        {/each}
        {#each visibleItems as item (item.image.path)}
            {@const selected = selectedImages.has(item.image.path)}
            {@const marks = marksStore.of(item.image.path)}
            <button
                id={tileId(item.index)}
                class="gallery-item"
                class:active={item.image.path === galleryStore.currentImage?.path}
                class:selected
                class:focused={focusRing && item.image.path === focusedPath}
                style:left="{item.x}px"
                style:top="{item.y}px"
                style:width="{item.width}px"
                style:height="{item.height}px"
                onclick={(e) => handleItemClick(e, item.image, item.index)}
                oncontextmenu={(e) => handleContextMenu(e, item.image)}
                onfocus={() => handleItemFocus(item.image.path)}
                onmousedown={(e) => handleMouseDown(e, item.image)}
                onmouseleave={handleMouseLeaveItem}
                data-tooltip={item.image.name}
                aria-label={item.image.name}
                role="option"
                aria-selected={selected || item.image.path === galleryStore.currentImage?.path}
            >
                {#if selected}
                    <div class="selection-check">
                        <Icon name="check" size={16} strokeWidth={3} />
                    </div>
                {/if}
                {#if item.image.isArchive}
                    <div class="placeholder glyph">
                        <Icon name="archive" size={32} strokeWidth={1.5} />
                        <span class="placeholder-ext">{getFileExtension(item.image.name)}</span>
                    </div>
                {:else if thumbnails.has(item.image.path)}
                    {@const thumb = thumbnails.get(item.image.path)}
                    <img
                        src={thumb?.data}
                        alt={item.image.name}
                        draggable="false"
                        onload={(e) => handleImageLoad(e, item.image.path)}
                    />
                {:else if failedThumbnails.has(item.image.path)}
                    <div class="placeholder glyph failed">
                        <Icon name="image" size={32} strokeWidth={1.5} />
                        <span class="placeholder-ext">{getFileExtension(item.image.name)}</span>
                    </div>
                {:else}
                    <div class="placeholder"></div>
                {/if}
                {#if showLabels && marks.label}
                    <span class="item-label {marks.label?.toLowerCase()}" aria-hidden="true"></span>
                {/if}
                <div class="item-overlay">
                    <span class="item-name">{item.image.name}</span>
                    {#if showRatings && marks.rating > 0}
                        <span class="item-rating">
                            {'\u2605'.repeat(marks.rating)}
                        </span>
                    {/if}
                </div>
            </button>
        {/each}
    </div>

    {#if filteredImages.length === 0 && galleryStore.state.loading}
        <div class="empty-state">
            <div class="empty-spinner"></div>
            <p>{$t('app.loading')}</p>
        </div>
    {:else if filteredImages.length === 0 && !searchQuery && !typeFiltered}
        <div class="empty-state">
            <Icon name="image" size={64} strokeWidth={1} />
            <p>{$t('app.noImagesInFolder')}</p>
        </div>
    {:else if filteredImages.length === 0}
        <div class="empty-state">
            <Icon name="search" size={64} strokeWidth={1} />
            <p>{$t('search.noResults')}</p>
        </div>
    {/if}
</div>

{#if searchVisible}
    <div class="gallery-search">
        <SearchBar
            bind:this={localSearchBarRef}
            value={searchQuery}
            onInput={(v) => {
                onSearchQueryChange(v);
            }}
            onClose={onSearchClose}
        />
        {#if searchQuery && filteredImages.length === 0}
            <div class="search-no-results">{$t('search.noResults')}</div>
        {/if}
    </div>
{/if}

<style>
    .group-header {
        position: absolute;
        left: 0;
        right: 0;
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: 0 0 var(--space-xs);
        border: none;
        border-bottom: 1px solid var(--border);
        background: transparent;
        color: var(--text-secondary);
        font: inherit;
        text-align: left;
        cursor: pointer;
    }

    .group-header:hover {
        color: var(--text-primary);
    }

    .group-header:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .group-header.holds-current {
        border-bottom-color: var(--accent);
    }

    .group-header :global(.group-chevron) {
        flex-shrink: 0;
        transition: transform var(--duration-base);
    }

    .group-header :global(.group-chevron.collapsed) {
        transform: rotate(-90deg);
    }

    .group-title {
        font-size: var(--font-md);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }

    .group-count {
        font-size: var(--font-sm);
        color: var(--text-muted);
    }

    .gallery-view {
        position: absolute;
        inset: 0;
        top: 40px;
        bottom: 52px;
        overflow-y: auto;
        overflow-x: hidden;
        /* Columns derive from content width, which must not change with the scrollbar. */
        scrollbar-gutter: stable;
        background: rgba(var(--fullscreen-bg), var(--gallery-opacity, 0.85));
        padding: var(--space-lg);
    }

    .gallery-view::-webkit-scrollbar {
        width: 10px;
    }

    .gallery-view::-webkit-scrollbar-track {
        background: transparent;
    }

    .gallery-view::-webkit-scrollbar-thumb {
        background: var(--text-secondary);
        border-radius: var(--radius-sm);
        border: 2px solid transparent;
        background-clip: padding-box;
    }

    .gallery-view::-webkit-scrollbar-thumb:hover {
        background: var(--text-primary);
        border: 2px solid transparent;
        background-clip: padding-box;
    }

    .scale-indicator {
        position: fixed;
        bottom: 16px;
        right: 16px;
        padding: var(--space-2xs) var(--space-sm);
        color: var(--text-secondary);
        font-size: var(--font-sm);
        z-index: 100;
        opacity: 0.8;
        animation: fadeIn 0.2s ease;
    }

    @keyframes fadeIn {
        from {
            opacity: 0;
        }
        to {
            opacity: 0.8;
        }
    }

    .masonry-container {
        position: relative;
        width: 100%;
    }

    .gallery-item {
        position: absolute;
        padding: 0;
        border: var(--gallery-border-width, 2px) solid transparent;
        border-radius: var(--gallery-border-radius, 8px);
        background: transparent;
        cursor: pointer;
        overflow: hidden;
        transition:
            border-color var(--duration-base),
            box-shadow var(--duration-base);
        user-select: none;
        -webkit-user-select: none;
    }

    .gallery-item:hover {
        border-color: var(--text-secondary);
        box-shadow: var(--shadow-md);
    }

    .gallery-item.active {
        border-color: var(--accent);
    }

    /* Selection marks sit on the thumbnail; white and black are chosen to read on any image. */
    .gallery-item.selected {
        border-color: #ffffff;
        box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.3);
    }

    .gallery-item.focused {
        outline: 2px solid var(--accent, #3b82f6);
        outline-offset: 2px;
    }

    .selection-check {
        position: absolute;
        top: 8px;
        left: 8px;
        width: 24px;
        height: 24px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #000000;
        border-radius: var(--radius-round);
        color: white;
        z-index: 10;
        box-shadow: var(--shadow-sm);
    }

    .gallery-item img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        animation: gallery-thumb-in var(--duration-base) ease-out;
    }

    @keyframes gallery-thumb-in {
        from {
            opacity: 0;
        }
        to {
            opacity: 1;
        }
    }

    .gallery-item .placeholder {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--bg-tertiary);
        color: var(--text-secondary);
    }

    .gallery-item .placeholder:not(.glyph) {
        position: relative;
        overflow: hidden;
    }

    /* A transform, since `background-position` is not composited and repaints the whole screen. */
    .gallery-item .placeholder:not(.glyph)::after {
        content: '';
        position: absolute;
        inset: 0 -100%;
        background: linear-gradient(
            100deg,
            transparent 40%,
            var(--bg-secondary) 50%,
            transparent 60%
        );
        animation: gallery-skeleton 1.4s ease-in-out infinite;
    }

    @keyframes gallery-skeleton {
        from {
            transform: translateX(-33.34%);
        }
        to {
            transform: translateX(33.34%);
        }
    }

    /* Tile with an icon instead of a preview: unreadable file or archive. */
    .gallery-item .placeholder.glyph {
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .gallery-item .placeholder.glyph.failed {
        opacity: 0.5;
    }

    .gallery-item .placeholder.glyph .placeholder-ext {
        font-size: var(--font-2xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .item-overlay {
        position: absolute;
        bottom: 0;
        left: 0;
        right: 0;
        padding: var(--space-sm);
        background: linear-gradient(transparent, rgba(0, 0, 0, 0.7));
        opacity: 0;
        transition: opacity var(--duration-base);
        border-radius: 0 0 var(--radius-md) var(--radius-md);
    }

    .gallery-item:hover .item-overlay {
        opacity: 1;
    }

    .item-name {
        display: block;
        color: white;
        font-size: var(--font-sm);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .item-rating {
        display: block;
        color: white;
        font-size: var(--font-sm);
        letter-spacing: 1px;
    }

    .item-label {
        position: absolute;
        top: var(--space-2xs);
        left: var(--space-2xs);
        width: 10px;
        height: 10px;
        /* The edge separates the label from the frame on any image. */
        border: 1px solid rgba(0, 0, 0, 0.35);
        border-radius: 50%;
        background: var(--label-color);
    }

    .item-label.red {
        --label-color: var(--label-red);
    }
    .item-label.yellow {
        --label-color: var(--label-yellow);
    }
    .item-label.green {
        --label-color: var(--label-green);
    }
    .item-label.blue {
        --label-color: var(--label-blue);
    }
    .item-label.purple {
        --label-color: var(--label-purple);
    }

    .empty-state {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-lg);
        color: var(--text-secondary);
    }

    .empty-state :global(svg) {
        opacity: 0.5;
    }

    .empty-spinner {
        width: 40px;
        height: 40px;
        border: 3px solid var(--border);
        border-top-color: var(--accent);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .empty-state p {
        font-size: var(--font-xl);
    }

    .gallery-search {
        position: absolute;
        top: 48px;
        right: 16px;
        width: 280px;
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(12px);
        border-radius: var(--radius-lg);
        border: 1px solid var(--fullscreen-panel-border);
        z-index: 200;
        box-shadow: var(--shadow-md);
        overflow: hidden;
    }

    .search-no-results {
        padding: var(--space-md) var(--space-lg);
        font-size: var(--font-lg);
        color: var(--text-muted);
        text-align: center;
        border-top: 1px solid var(--border);
    }
</style>
