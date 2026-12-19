<script lang="ts">
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { onMount, tick, untrack } from 'svelte';
    import { fade } from 'svelte/transition';
    import { motionDuration } from '#lib/motion.js';
    import { open } from '@tauri-apps/plugin-dialog';
    import { openImageFilters } from '#lib/services/extensions.js';
    import { getCurrentWindow } from '@tauri-apps/api/window';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { marksStore } from '#lib/stores/marks.svelte.js';
    import { captureDatesStore } from '#lib/stores/captureDates.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { designerSession, setDesignerSource } from '#lib/stores/designerSession.svelte.js';
    import { trashStore, type DeletionRef } from '#lib/stores/trash.svelte.js';
    import { uiScale } from '#lib/stores/uiScale.svelte.js';
    import { interfaceZoom } from '#lib/interfaceScale.js';
    import { clipboardStore } from '#lib/stores/clipboard.svelte.js';
    import { openFromClipboard, openImage } from '#lib/services/open-image.js';
    import { contextMenuStore, type ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { actionBatchRunning } from '#lib/services/action-batch.svelte.js';
    import { filterImages } from '#lib/utils.js';
    import { errorText } from '#lib/errors.js';
    import { copyPathWithToast } from '#lib/services/file-actions.js';
    import {
        setWindowSeeThrough,
        setWindowFullscreen,
        toggleWindowMaximize,
        type FileRevision
    } from '#lib/services/tauri/index.js';
    import { deleteToTrash, restoreDeleted } from '#lib/services/trash.js';
    import { BusyIndicator } from '#lib/components/ui/index.js';
    import { historyStore } from '#lib/stores/history.svelte.js';
    import type GalleryViewComponent from '#lib/components/gallery/GalleryView.svelte';
    import ImageCanvas from '#lib/components/viewer/ImageCanvas.svelte';
    import ImageControls from '#lib/components/viewer/ImageControls.svelte';
    import { searchMatchAfter } from '#lib/components/viewer/searchMatch.js';
    import FrameBar from '#lib/components/viewer/FrameBar.svelte';
    import MarksBar from '#lib/components/viewer/MarksBar.svelte';
    import NavigationOverlay from '#lib/components/viewer/NavigationOverlay.svelte';
    import { ThumbnailStrip } from '#lib/components/thumbnails/index.js';
    import {
        ConfirmHost,
        FileTransferHost,
        ToastContainer,
        UnifiedContextMenu,
        SearchBar,
        Breadcrumbs
    } from '#lib/components/ui/index.js';
    import {
        buildViewerMenu,
        type ViewerMenuActions
    } from '#lib/components/viewer/viewerContextMenu.js';
    import KeyboardManager from '#lib/components/viewer/KeyboardManager.svelte';
    import type { ShortcutAction } from '#lib/services/keyboard/index.js';
    import DragDropHandler from '#lib/components/viewer/DragDropHandler.svelte';
    import ModalManager from '#lib/components/viewer/ModalManager.svelte';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import SidebarDragManager from '#lib/components/viewer/SidebarDragManager.svelte';

    let showSidebar = $state(false);
    let showThumbnails = $state(true);
    let showGallery = $derived(settingsStore.state.viewMode === 'gallery');
    let showSortMenu = $state(false);
    let batchSelectedPaths = $state<string[]>([]);
    let printPaths = $state<string[]>([]);

    const showLayer = (id: string) => overlayStore.set(id, true);

    let initializedFromSettings = $state(false);
    let isWindowFocused = $state(true);
    let isMaximized = $state(false);
    let isFullscreen = $state(false);
    /** Title buttons are larger at the screen edge, where they are harder to hit. */
    const windowFillsScreen = $derived(isMaximized || isFullscreen);
    let isDialogOpen = $state(false);
    let colorPickerActive = $state(false);
    let histogramActive = $state(false);
    let magnifierActive = $state(false);
    let cropActive = $state(false);
    /** Without a label a spinner is shown; with a label and counts, a progress bar. */
    let busy = $state<{ label?: string; done?: number; total?: number } | null>(null);

    let isDragOver = $state(false);
    let isDragOverThumbnails = $state(false);
    let thumbnailsElement = $state<HTMLElement | null>(null);

    let searchVisible = $state(false);
    let searchQuery = $state('');
    let searchBarRef: ReturnType<typeof SearchBar> | undefined = $state();
    let gallerySearchTrigger = $state(0);
    let renameRequest = $state<string | null>(null);
    let customizingToolbar = $state(false);

    let keyboardManagerRef: ReturnType<typeof KeyboardManager> | undefined = $state();

    /** The type filter also limits arrow-key navigation, so it lives in the store. */
    let typeFilter = $derived(galleryStore.state.typeFilter);

    /** Archives appear in the gallery grid but not in the strip, and navigation skips them. */
    let filteredImages = $derived.by(() => {
        return filterImages(galleryStore.state.images, { typeFilter, searchQuery }).filter(
            (image) => !image.isArchive
        );
    });

    let navigable = $derived(galleryStore.navigable);

    /** Separate chunk so single-image viewing does not parse the gallery. */
    let LazyGalleryView = $state<typeof GalleryViewComponent | null>(null);
    $effect(() => {
        if (showGallery && !LazyGalleryView) {
            import('#lib/components/gallery/GalleryView.svelte').then((m) => {
                LazyGalleryView = m.default;
            });
        }
    });

    function getInitialThumbnailsVisibility(): boolean {
        const setting = settingsStore.state.appearance.showThumbnailsDefault;
        if (setting === 'yes') return true;
        if (setting === 'no') return false;
        return settingsStore.state.appearance.lastThumbnailsVisible;
    }

    function toggleThumbnails() {
        showThumbnails = !showThumbnails;
        if (settingsStore.state.appearance.showThumbnailsDefault === 'auto') {
            settingsStore.updateAppearance({ lastThumbnailsVisible: showThumbnails });
        }
    }

    function shouldHideOnFocusLoss(): boolean {
        if (isDialogOpen) return false;
        const setting = settingsStore.state.behavior.hideOnFocusLoss;
        if (setting === 'no') return false;
        if (setting === 'yes') return true;
        return isFullscreen;
    }

    function openGalleryView() {
        settingsStore.setViewMode('gallery');
    }

    function closeGalleryView() {
        settingsStore.setViewMode('viewer');
    }

    function handleGalleryImageSelect() {
        closeGalleryView();
    }

    async function openSearch(): Promise<boolean> {
        if (showGallery) {
            gallerySearchTrigger++;
            return true;
        }
        searchVisible = !searchVisible;
        if (searchVisible) {
            await tick();
            searchBarRef?.focus();
        } else {
            searchQuery = '';
        }
        return true;
    }

    function closeSearch() {
        searchVisible = false;
        searchQuery = '';
    }

    /** Enter after a changed query opens the first match, not the one after the current file. */
    let searchStepped = false;

    function handleSearchInput(value: string) {
        searchQuery = value;
        searchStepped = false;
    }

    function openSearchMatch(step: 1 | -1) {
        if (!searchQuery) return;
        const paths = filteredImages.map((image) => image.path);
        const current = paths.indexOf(galleryStore.currentImage?.path ?? '');
        const target = searchMatchAfter(current, paths.length, step, searchStepped);
        if (target === null) return;
        searchStepped = true;
        openImage(paths[target]);
    }

    /** Opens only on the frame of the selected file. A frame still loading may belong to another. */
    function openDesignerMode() {
        const currentImage = galleryStore.currentImage;
        const shown = imageStore.state;
        if (!currentImage || !shown.data || !imageStore.shows(currentImage.path)) return;
        if (actionBatchRunning()) {
            toast.info($t('batchAction.designerTaken'));
            return;
        }
        setDesignerSource({
            data: shown.data,
            path: currentImage.path,
            name: currentImage.name,
            width: shown.width,
            height: shown.height,
            readOnly: galleryStore.readOnly
        });
        showLayer('designer');
    }

    async function handleOpenFile() {
        isDialogOpen = true;
        try {
            const selected = await open({
                multiple: false,
                filters: await openImageFilters($t('common.images'))
            });
            if (selected) await galleryStore.openFile(selected as string);
        } finally {
            isDialogOpen = false;
        }
    }

    async function performDelete(path: string, expected?: FileRevision): Promise<DeletionRef> {
        const info = await deleteToTrash(path, { expected });

        galleryStore.removeImage(path);
        const newCurrentImage = galleryStore.currentImage;
        if (newCurrentImage) {
            await imageStore.load(newCurrentImage.path);
        } else {
            imageStore.clear();
        }

        return info;
    }

    async function handleDelete() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;

        busy = { label: $t('toast.deleting') };
        try {
            const path = currentImage.path;
            // Redo deletes only the file undo restored, and the next undo restores that deletion.
            let deletion = await performDelete(path);
            let restored: FileRevision | null = null;

            const historyId = historyStore.push({
                type: 'delete',
                undo: async () => {
                    restored = await restoreDeleted(deletion);
                },
                redo: async () => {
                    try {
                        deletion = await performDelete(path, restored ?? undefined);
                    } catch (e) {
                        toast.error(`${$t('toast.deleteFailed')}: ${errorText(e)}`);
                        throw e;
                    }
                }
            });

            toast.success($t('toast.movedToTrash'), {
                action: {
                    icon: 'undo',
                    label: $t('actions.undo'),
                    run: async () => {
                        await historyStore.undoEntry(historyId);
                    }
                }
            });
        } catch (e) {
            toast.error(`${$t('toast.deleteFailed')}: ${errorText(e)}`);
        } finally {
            busy = null;
        }
    }

    async function handleChangeFolder() {
        isDialogOpen = true;
        try {
            const selected = await open({ directory: true, multiple: false });
            if (selected) {
                await galleryStore.openDirectory(selected as string);
                const currentImage = galleryStore.currentImage;
                if (currentImage) {
                    await imageStore.load(currentImage.path);
                }
            }
        } finally {
            isDialogOpen = false;
        }
    }

    async function handleMinimize() {
        const appWindow = getCurrentWindow();
        await appWindow.minimize();
    }

    async function handleMaximize() {
        isMaximized = await toggleWindowMaximize();
        isFullscreen = false;
    }

    async function handleClose() {
        const appWindow = getCurrentWindow();
        await appWindow.close();
    }

    async function handleInvertColors() {
        await imageStore.invert();
    }

    /** Reloads the list from the backend on each open; it survives restarts. */
    function openTrashHistory() {
        void trashStore.refresh().catch((e) => {
            console.error('Failed to load deleted items:', e);
        });
        showLayer('restoreTrash');
    }

    /** The name field lives in the details panel, so the panel opens. */
    function startRename() {
        if (!galleryStore.currentImage) return;
        showSidebar = true;
        renameRequest = galleryStore.currentImage.path;
    }

    /** IDs match the hotkeys, so a button and its key share one handler. */
    const TOOLBAR_FROM_SHORTCUTS: ShortcutAction[] = [
        'openFile',
        'changeFolder',
        'saveAs',
        'copy',
        'copyPath',
        'openInExplorer',
        'rename',
        'miniMap',
        'delete',
        'restoreLast',
        'print',
        'prev',
        'next',
        'first',
        'last',
        'search',
        'info',
        'toggleThumbnails',
        'fullscreen',
        'slideshow',
        'compare',
        'rotateLeft',
        'rotateRight',
        'flipHorizontal',
        'flipVertical',
        'settings',
        'designer',
        'removeBackground',
        'findDuplicates',
        'undo',
        'redo',
        'zoomIn',
        'zoomOut',
        'zoomActual',
        'zoomReset',
        'fitMode'
    ];

    let toolbarActions = $derived.by(() => {
        const handlers = keyboardManagerRef?.getShortcutHandlers() ?? {};
        const map: Record<string, () => void> = {};

        for (const id of TOOLBAR_FROM_SHORTCUTS) {
            const fn = handlers[id];
            if (fn) {
                map[id] = () => {
                    void fn();
                };
            }
        }

        map.save = () => {
            void keyboardManagerRef?.handleSave();
        };
        map.gallery = openGalleryView;
        map.trashHistory = openTrashHistory;
        map.sort = () => {
            showSortMenu = !showSortMenu;
            contextMenuStore.close();
        };
        map.magnifier = () => {
            magnifierActive = !magnifierActive;
        };
        map.colorPicker = () => {
            colorPickerActive = !colorPickerActive;
        };
        map.histogram = () => {
            histogramActive = !histogramActive;
        };
        map.crop = () => {
            cropActive = !cropActive;
        };
        map.convert = () => {
            showLayer('convert');
        };
        map.resize = () => {
            showLayer('resize');
        };
        map.invertColors = () => {
            void handleInvertColors();
        };

        return map;
    });

    let toolbarAtTop = $derived(settingsStore.state.toolbar.position === 'top');
    let toolbarAutoHide = $derived(
        settingsStore.state.toolbar.autoHide ||
            (isFullscreen && settingsStore.state.window.autoHidePanelInFullscreen)
    );
    /** A floating panel reserves no space; at the top it is 40 (drag-region) + 52 (panel). */
    let panelTopSpace = $derived(toolbarAtTop && !toolbarAutoHide ? '92px' : '0px');
    let panelBottomSpace = $derived(
        !toolbarAtTop && !toolbarAutoHide ? 'var(--chrome-bar-height)' : '0px'
    );

    /** Sort stays highlighted with the menu closed while the type filter excludes something. */
    let toolbarActiveStates = $derived({
        sort: showSortMenu || typeFilter.types.size > 0,
        toggleThumbnails: showThumbnails,
        info: showSidebar,
        magnifier: magnifierActive,
        colorPicker: colorPickerActive,
        histogram: histogramActive,
        crop: cropActive,
        miniMap: settingsStore.state.miniMap.enabled
    });

    function handleContextMenu(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();

        if (cropActive || showGallery) {
            contextMenuStore.close();
            return;
        }

        const target = e.target as HTMLElement;
        const isOnImage = target.closest('.image') && galleryStore.currentImage;
        const isOnControls =
            target.closest('.bottom-controls') ||
            target.closest('.floating-sidebar') ||
            target.closest('.floating-thumbnails') ||
            target.closest('.window-controls');

        if (isOnControls) {
            contextMenuStore.close();
            return;
        }

        showSortMenu = false;
        contextMenuStore.open(
            e.clientX,
            e.clientY,
            buildViewerMenu(isOnImage ? 'image' : 'empty', viewerMenuActions()),
            'viewer'
        );
    }

    function viewerMenuActions(): ViewerMenuActions {
        return {
            onOpenFile: handleOpenFile,
            onOpenFolder: handleChangeFolder,
            onCopy: () => keyboardManagerRef?.handleCopy(),
            onCopyAsFile: () => keyboardManagerRef?.handleCopyAsFile(),
            onCutFile: () => keyboardManagerRef?.handleCutFile(),
            onTrashHistory: openTrashHistory,
            onCopyPath: async () => {
                const currentImage = galleryStore.currentImage;
                if (currentImage) await copyPathWithToast(currentImage.path);
            },
            onPaste: () => void openFromClipboard(),
            canPaste: clipboardStore.hasImage,
            onSave: () => keyboardManagerRef?.handleSave(),
            onSaveAs: () => keyboardManagerRef?.handleSaveAs(),
            onResize: () => {
                showLayer('resize');
            },
            onConvert: () => {
                showLayer('convert');
            },
            onOpenWith: () => keyboardManagerRef?.handleOpenWith(),
            onOpenInExplorer: () => keyboardManagerRef?.handleOpenInExplorer(),
            onDelete: handleDelete,
            readOnly: galleryStore.readOnly,
            onInvertColors: handleInvertColors,
            onToggleDetails: () => {
                showSidebar = !showSidebar;
            },
            onToggleThumbnails: toggleThumbnails,
            onSwitchToGallery: openGalleryView,
            showDetails: showSidebar,
            showThumbnails,
            path: galleryStore.currentImage?.path
        };
    }

    /**
     * Closes the topmost open item: first what is not an overlay (fullscreen, panel setup,
     * menus, tools), then the top `overlayStore` layer. `false` means nothing was open.
     */
    function handleEscape(): boolean {
        if (showGallery) return true;

        if (isFullscreen) {
            void setWindowFullscreen(false);
            isFullscreen = false;
            return true;
        }

        if (customizingToolbar) {
            customizingToolbar = false;
            return true;
        }
        if (contextMenuStore.state.visible) {
            contextMenuStore.close();
            return true;
        }
        if (showSortMenu) {
            showSortMenu = false;
            return true;
        }
        if (cropActive) {
            cropActive = false;
            return true;
        }
        if (colorPickerActive) {
            colorPickerActive = false;
            return true;
        }
        if (magnifierActive) {
            magnifierActive = false;
            return true;
        }
        if (searchVisible) {
            closeSearch();
            return true;
        }
        // The layer closes itself; this only keeps Escape from closing the window.
        return overlayStore.anyOpen;
    }

    function handleToolbarContextMenu(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();

        const items: ContextMenuEntry[] = [
            {
                id: 'customize',
                label: customizingToolbar
                    ? $t('toolbar.customizeDone')
                    : $t('toolbar.customizeStart'),
                icon: 'sliders',
                action: () => (customizingToolbar = !customizingToolbar)
            },
            { type: 'divider' },
            {
                id: 'toolbarSettings',
                label: $t('toolbar.openSettings'),
                icon: 'settings',
                action: () => {
                    customizingToolbar = false;
                    showLayer('settings');
                }
            }
        ];

        contextMenuStore.open(e.clientX, e.clientY, items, 'toolbar');
    }

    function handleTitleBarContextMenu(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();

        const items: ContextMenuEntry[] = [
            {
                id: 'minimize',
                label: $t('window.minimize'),
                icon: 'minimize',
                action: handleMinimize
            },
            {
                id: 'maximize',
                label: windowFillsScreen ? $t('window.restore') : $t('window.maximize'),
                icon: windowFillsScreen ? 'fullscreen' : 'square',
                action: handleMaximize
            },
            { type: 'divider' },
            {
                id: 'close',
                label: $t('window.close'),
                icon: 'close',
                shortcut: 'Alt+F4',
                danger: true,
                action: handleClose
            }
        ];

        contextMenuStore.open(e.clientX, e.clientY, items, 'titlebar');
    }

    async function handleCropApply(
        x: number,
        y: number,
        width: number,
        height: number,
        straightenAngle: number
    ) {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;
        const { rotation, flipHorizontal, flipVertical, inverted, frameIndex } = imageStore.state;
        busy = { label: $t('toast.cropping') };
        try {
            const path = currentImage.path;
            // Crop has no undo; without destPath the backend writes a sibling copy.
            const destPath = settingsStore.state.crop?.overwriteOriginal ? path : null;
            const { invoke } = await import('@tauri-apps/api/core');
            const savedPath = await invoke<string>('crop_image', {
                path,
                x,
                y,
                width,
                height,
                rotation,
                flipHorizontal,
                flipVertical,
                invert: inverted,
                destPath,
                frame: frameIndex,
                straighten: straightenAngle === 0 ? null : straightenAngle
            });

            imageStore.invalidateCache(savedPath);
            await galleryStore.syncDirectory([savedPath]);
            cropActive = false;

            if (savedPath === path) {
                // Rereads the file only while it is still shown.
                imageStore.contentChanged(path);
                toast.success($t('toast.imageCropped'));
            } else {
                // The copy may be missing while the directory syncs; stay on the original.
                const index = galleryStore.state.images.findIndex((img) => img.path === savedPath);
                const savedName = index >= 0 ? galleryStore.state.images[index].name : savedPath;
                if (index >= 0) galleryStore.goTo(index);
                toast.success($t('toast.imageCroppedToCopy', { values: { name: savedName } }));
            }
        } catch (e) {
            toast.error(`${$t('toast.cropFailed')}: ${errorText(e)}`);
        } finally {
            busy = null;
        }
    }

    /** Declared before the current-file load effect: the ratings reset must run first. */
    $effect(() => {
        void galleryStore.state.directory;
        marksStore.reset();
    });

    /** Rating sort is also available from the viewer, where folder ratings are not loaded yet. */
    $effect(() => {
        if (galleryStore.state.sortBy !== 'rating') return;
        marksStore.loadDirectory(galleryStore.state.directory, galleryStore.state.images);
    });

    /**
     * Marks arrive in batches after sorting, so the order is re-sorted as they land.
     * Runs under untrack because it writes the list it reads.
     */
    $effect(() => {
        void marksStore.ratingRevision;
        if (galleryStore.state.sortBy === 'rating') untrack(() => galleryStore.resort());
    });

    /** Capture date sort, like the rating sort, is also available from the viewer. */
    $effect(() => {
        if (galleryStore.effectiveSortBy !== 'taken') {
            captureDatesStore.stop('sort');
            return;
        }
        captureDatesStore.load('sort', galleryStore.state.directory, galleryStore.state.images);
    });

    $effect(() => {
        void captureDatesStore.revision;
        if (galleryStore.state.sortBy === 'taken') untrack(() => galleryStore.resort());
    });

    /**
     * One prefetch run per transition. Navigation calls load synchronously, so comparing with
     * requestedPath would skip it, and repeats would skew navigation statistics.
     */
    let lastPrefetchPath: string | null = null;

    $effect(() => {
        const currentImage = galleryStore.currentImage;
        const path = currentImage?.path ?? galleryStore.state.pendingPath;
        if (!path) return;

        // Not state.path: it changes only on completion, so load would repeat mid-load.
        if (path !== imageStore.requestedPath) {
            imageStore.load(path);
        }

        // One file only: scanning the folder for ratings would take disk time from thumbnails.
        marksStore.ensure(path);

        // Neighbors are known only in final order, after the listing.
        if (!currentImage || galleryStore.state.loading) return;

        if (currentImage.path !== lastPrefetchPath) {
            lastPrefetchPath = currentImage.path;
            // Navigation neighbors: arrow keys do not open filtered-out files.
            const { position } = navigable;
            if (position > 0) {
                imageStore.preloadAdaptive(galleryStore.navigableImages, position - 1);
            }
        }
    });

    /** The desktop shows through a translucent designer; a viewer frame would look like content. */
    const designerSeeThrough = $derived(
        designerSession.active && settingsStore.state.designer.workspaceOpacity < 100
    );

    /** CSS draws the opacity; Rust needs it so windows beneath do not freeze. */
    $effect(() => {
        const opacity = settingsStore.state.appearance.windowOpacity;
        document.documentElement.style.setProperty('--window-opacity', `${opacity / 100}`);
        setWindowSeeThrough(opacity < 100 || designerSeeThrough).catch(() => {});
    });

    $effect(() => {
        document.documentElement.dataset.windowControls =
            !isWindowFocused && shouldHideOnFocusLoss()
                ? 'hidden'
                : windowFillsScreen
                  ? 'large'
                  : 'compact';
    });

    $effect(() => {
        uiScale.setMode(designerSession.active ? 'designer' : showGallery ? 'gallery' : 'viewer');
    });

    /** Until settings load, the zoom Rust set at startup stays; defaults would reset it. */
    $effect(() => {
        if (!settingsStore.loaded) return;
        void uiScale.apply(interfaceZoom(settingsStore.state.appearance, uiScale.mode));
    });

    /** Drag strips outside the page (dialog dimming) also hide in fullscreen. */
    $effect(() => {
        document.documentElement.toggleAttribute('data-window-fullscreen', isFullscreen);
    });

    $effect(() => {
        if (settingsStore.loaded && !initializedFromSettings) {
            showThumbnails = getInitialThumbnailsVisibility();
            initializedFromSettings = true;
        }
    });

    onMount(() => {
        const appWindow = getCurrentWindow();
        clipboardStore.ensureWatching();

        appWindow
            .isMaximized()
            .then((value) => (isMaximized = value))
            .catch(() => {});
        appWindow
            .isFullscreen()
            .then((value) => (isFullscreen = value))
            .catch(() => {});

        const unlistenFocus = appWindow.onFocusChanged(({ payload: focused }) => {
            isWindowFocused = focused;
        });

        // Debounced: onResized fires on every frame of a border drag.
        let maximizedTimer: ReturnType<typeof setTimeout> | null = null;
        const unlistenResize = appWindow.onResized(() => {
            if (maximizedTimer) clearTimeout(maximizedTimer);
            maximizedTimer = setTimeout(async () => {
                maximizedTimer = null;
                isMaximized = await appWindow.isMaximized();
                // Fullscreen has no event of its own, but entering it always resizes the window.
                isFullscreen = await appWindow.isFullscreen();
            }, 120);
        });

        return () => {
            if (maximizedTimer) clearTimeout(maximizedTimer);
            unlistenFocus.then((fn) => fn()).catch(() => {});
            unlistenResize.then((fn) => fn()).catch(() => {});
        };
    });
</script>

<svelte:head>
    <title>Rinva</title>
</svelte:head>

<KeyboardManager
    bind:this={keyboardManagerRef}
    onToggleSettings={(v) => {
        overlayStore.set('settings', v);
    }}
    onEscape={handleEscape}
    onToggleSidebar={() => {
        showSidebar = !showSidebar;
    }}
    onToggleThumbnails={toggleThumbnails}
    onOpenSearch={openSearch}
    onOpenDesigner={openDesignerMode}
    onShowSlideshow={(v) => {
        overlayStore.set('slideshow', v);
    }}
    onShowCompare={(v) => {
        overlayStore.set('compare', v);
    }}
    onShowPrintDialog={(v) => {
        printPaths = [];
        overlayStore.set('print', v);
    }}
    onRemoveBackground={() => {
        showLayer('removeBg');
    }}
    onChangeFolder={handleChangeFolder}
    onOpenFile={handleOpenFile}
    onDelete={handleDelete}
    onFindDuplicates={() => {
        openGalleryView();
        overlayStore.set('duplicates', true);
    }}
    onFileOperationProgress={(v) => {
        busy = v ? {} : null;
    }}
    onDialogOpen={(v) => {
        isDialogOpen = v;
    }}
    onRename={startRename}
/>

<DragDropHandler
    {showThumbnails}
    {thumbnailsElement}
    onDragOverChange={(v) => {
        isDragOver = v;
    }}
    onDragOverThumbnailsChange={(v) => {
        isDragOverThumbnails = v;
    }}
/>

<div
    class="window-controls"
    class:maximized={windowFillsScreen}
    class:hidden={!isWindowFocused && shouldHideOnFocusLoss()}
>
    <IconButton
        size={windowFillsScreen ? 36 : 28}
        class="window-btn"
        onclick={handleMinimize}
        title={$t('window.minimize')}
    >
        <svg width="12" height="12" viewBox="0 0 12 12">
            <rect x="2" y="5.5" width="8" height="1" fill="currentColor" />
        </svg>
    </IconButton>
    <IconButton
        size={windowFillsScreen ? 36 : 28}
        class="window-btn"
        onclick={handleMaximize}
        title={windowFillsScreen ? $t('window.restore') : $t('window.maximize')}
    >
        <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linejoin="round"
            stroke-linecap="round"
        >
            {#if windowFillsScreen}
                <rect x="2" y="4" width="6" height="6" />
                <path d="M4 4V2h6v6h-2" />
            {:else}
                <rect x="2" y="2" width="8" height="8" />
            {/if}
        </svg>
    </IconButton>
    <IconButton
        size={windowFillsScreen ? 36 : 28}
        class="window-btn close-btn"
        onclick={handleClose}
        title={$t('window.close')}
    >
        <svg width="12" height="12" viewBox="0 0 12 12">
            <path
                d="M2 2l8 8M10 2l-8 8"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
            />
        </svg>
    </IconButton>
</div>

<div
    class="rinva-app"
    role="none"
    class:drag-over={isDragOver}
    class:window-unfocused={!isWindowFocused && shouldHideOnFocusLoss()}
    class:under-designer={designerSeeThrough}
    class:maximized={isMaximized}
    style:--panel-top={panelTopSpace}
    style:--panel-bottom={panelBottomSpace}
    oncontextmenu={handleContextMenu}
>
    <!-- Dragging a monitor-sized fullscreen window would move it off screen. -->
    <div
        class="drag-region"
        class:gallery-mode={showGallery}
        role="none"
        data-tauri-drag-region={isFullscreen ? undefined : true}
        oncontextmenu={handleTitleBarContextMenu}
        style:--drag-region-opacity={showGallery
            ? settingsStore.state.gallery.backgroundOpacity / 100
            : 'var(--window-opacity)'}
    >
        {#if showGallery}
            <IconButton
                size={28}
                class="gallery-back-button"
                onclick={closeGalleryView}
                title={$t('gallery.backToViewer')}
            >
                <Icon name="prev" size={16} strokeWidth={2.5} />
            </IconButton>
        {/if}
        <Breadcrumbs showBackButton={showGallery} />
    </div>

    {#if showGallery}
        {#if LazyGalleryView}
            {@const GalleryView = LazyGalleryView}
            <div class="gallery-wrapper" transition:fade={{ duration: motionDuration(150) }}>
                <GalleryView
                    onClose={closeGalleryView}
                    onImageSelect={handleGalleryImageSelect}
                    onOpenSettings={() => {
                        showLayer('settings');
                    }}
                    onOpenFolder={handleChangeFolder}
                    onTrashHistory={openTrashHistory}
                    triggerSearch={gallerySearchTrigger}
                    onBatchConvert={(paths) => {
                        batchSelectedPaths = paths;
                        showLayer('batchConvert');
                    }}
                    onBatchResize={(paths) => {
                        batchSelectedPaths = paths;
                        showLayer('batchResize');
                    }}
                    onBatchRename={(paths) => {
                        batchSelectedPaths = paths;
                        showLayer('batchRename');
                    }}
                    onBatchMetadata={(paths) => {
                        batchSelectedPaths = paths;
                        showLayer('batchMetadata');
                    }}
                    onBatchDate={(paths) => {
                        batchSelectedPaths = paths;
                        showLayer('batchDate');
                    }}
                    onBatchPrint={(paths) => {
                        printPaths = paths;
                        showLayer('print');
                    }}
                />
            </div>
        {/if}
    {:else}
        <div class="viewer-area" transition:fade={{ duration: motionDuration(150) }}>
            <ImageCanvas
                {isMaximized}
                bind:colorPickerActive
                bind:histogramActive
                bind:magnifierActive
                bind:cropActive
                onCropApply={handleCropApply}
                onCropCancel={() => {
                    cropActive = false;
                }}
                thumbnailsVisible={showThumbnails}
                {searchVisible}
            />
            <NavigationOverlay />
            <FrameBar />
        </div>
    {/if}

    <SidebarDragManager
        {showSidebar}
        {isMaximized}
        {renameRequest}
        onRenameTaken={() => (renameRequest = null)}
        onClose={() => {
            showSidebar = false;
        }}
    />

    {#if showThumbnails && !cropActive && !showGallery}
        <div
            bind:this={thumbnailsElement}
            class="floating-thumbnails"
            class:drag-over-thumbnails={isDragOverThumbnails}
            role="navigation"
            aria-label={$t('aria.thumbnailStrip')}
            tabindex="-1"
        >
            {#if searchVisible}
                <div class="viewer-search-bar">
                    <SearchBar
                        bind:this={searchBarRef}
                        value={searchQuery}
                        onInput={handleSearchInput}
                        onStep={openSearchMatch}
                        onClose={closeSearch}
                        placeholder={$t('search.placeholder')}
                    />
                    {#if searchQuery}
                        <span class="search-count">
                            {filteredImages.length} / {galleryStore.state.images.length}
                        </span>
                    {/if}
                </div>
            {/if}
            <ThumbnailStrip onExpandToGallery={openGalleryView} images={filteredImages} />
        </div>
    {:else if searchVisible && !showGallery}
        <div class="viewer-search-bar standalone">
            <SearchBar
                bind:this={searchBarRef}
                value={searchQuery}
                onInput={handleSearchInput}
                onStep={openSearchMatch}
                onClose={closeSearch}
                placeholder={$t('search.placeholder')}
            />
            {#if searchQuery}
                <span class="search-count">
                    {filteredImages.length} / {galleryStore.state.images.length}
                </span>
            {/if}
        </div>
    {/if}

    {#if galleryStore.currentImage && !(showSidebar && settingsStore.state.appearance.detailsPanelPosition === 'bottom-left') && !showGallery}
        <div class="image-info">
            <MarksBar path={galleryStore.currentImage.path} />
            <div class="info-row">
                <span class="info-name">{galleryStore.currentImage.name}</span>
                {#if imageStore.state.width && imageStore.state.height}
                    <span class="info-resolution">
                        ({imageStore.state.width}x{imageStore.state.height})
                    </span>
                {/if}
            </div>
            <div class="info-row">
                <span class="info-position">
                    {$t('status.image')}: {navigable.position || '–'}/{navigable.count}
                </span>
            </div>
        </div>
    {/if}

    {#if !showGallery}
        {#if toolbarAutoHide}
            <div class="controls-hover-zone" class:at-top={toolbarAtTop}></div>
        {/if}
        <!-- role="toolbar" is set inside ImageControls; nested toolbars break ARIA. -->
        <div
            class="bottom-controls"
            class:at-top={toolbarAtTop}
            class:auto-hide={toolbarAutoHide}
            class:customizing={customizingToolbar}
            role="none"
            oncontextmenu={handleToolbarContextMenu}
        >
            <ImageControls
                actions={toolbarActions}
                activeStates={toolbarActiveStates}
                hasImage={Boolean(galleryStore.currentImage)}
                customizing={customizingToolbar}
                onCustomizeDone={() => (customizingToolbar = false)}
            />
        </div>
    {/if}
</div>

<ModalManager
    {batchSelectedPaths}
    {printPaths}
    onCloseDesigner={() => {
        overlayStore.set('designer', false);
        setDesignerSource(null);
    }}
/>

<ToastContainer />
<UnifiedContextMenu />
<ConfirmHost />
<FileTransferHost />

{#if showSortMenu && !showGallery}
    {#await import('#lib/components/viewer/SortFilterMenu.svelte') then { default: SortFilterMenu }}
        <SortFilterMenu
            sortBy={galleryStore.effectiveSortBy}
            contentUnread={galleryStore.extractsPagesLazily}
            sortOrder={galleryStore.state.sortOrder}
            groupBy={galleryStore.state.groupBy}
            groupOrder={galleryStore.state.groupOrder}
            {typeFilter}
            onTypeFilterChange={(value) => galleryStore.setTypeFilter(value)}
            onSortByChange={(v) => galleryStore.setSortBy(v)}
            onSortOrderChange={(v) => galleryStore.setSortOrder(v)}
            onGroupByChange={(v) => galleryStore.setGroupBy(v)}
            onGroupOrderChange={(v) => galleryStore.setGroupOrder(v)}
            onClose={() => {
                showSortMenu = false;
            }}
        />
    {/await}
{/if}

{#if busy}
    <BusyIndicator label={busy.label} done={busy.done} total={busy.total} />
{/if}

<style>
    .rinva-app {
        position: fixed;
        inset: 0;
        background: rgba(var(--fullscreen-bg), var(--window-opacity, 0.85));
        display: flex;
        flex-direction: column;
        transform: translateZ(0);
        will-change: contents;
        contain: layout style;
    }

    .rinva-app.under-designer {
        visibility: hidden;
    }

    .rinva-app.drag-over::after {
        content: '';
        position: absolute;
        inset: 0;
        background: rgba(var(--accent-rgb), 0.1);
        border: 3px dashed var(--accent);
        border-radius: var(--radius-lg);
        pointer-events: none;
        z-index: var(--z-drag-selection);
    }

    .rinva-app.window-unfocused .bottom-controls,
    .rinva-app.window-unfocused :global(.draggable-panel),
    .rinva-app.window-unfocused .floating-thumbnails,
    .rinva-app.window-unfocused .image-info,
    .rinva-app.window-unfocused :global(.frame-bar) {
        opacity: 0;
        pointer-events: none;
    }

    .rinva-app.window-unfocused .viewer-area {
        bottom: 0;
    }

    .window-controls.hidden {
        opacity: 0;
        pointer-events: none;
    }

    .drag-region {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        height: 40px;
        z-index: var(--z-titlebar);
        -webkit-app-region: drag;
        display: flex;
        align-items: center;
        padding-left: var(--space-md);
    }

    .drag-region.gallery-mode {
        background: rgba(var(--fullscreen-bg), var(--drag-region-opacity, 0.85));
        backdrop-filter: blur(10px);
    }

    .drag-region :global(.gallery-back-button) {
        --icon-btn-radius: var(--radius-round);
        --icon-btn-bg-hover: var(--overlay-hover);

        -webkit-app-region: no-drag;
    }

    .window-controls {
        position: fixed;
        top: 8px;
        right: 8px;
        display: flex;
        gap: var(--space-2xs);
        z-index: var(--z-window-controls);
        -webkit-app-region: no-drag;
        user-select: none;
        -webkit-user-select: none;
    }

    .window-controls :global(.window-btn) {
        --icon-btn-radius: 0;
        --icon-btn-fg: var(--fullscreen-text-muted);
        --icon-btn-fg-hover: var(--fullscreen-text);
        --icon-btn-bg-hover: transparent;

        transition:
            color var(--duration-base),
            filter var(--duration-base);
    }

    .window-controls :global(.window-btn:hover) {
        filter: drop-shadow(0 0 4px var(--glow)) drop-shadow(0 0 9px var(--glow));
    }

    .window-controls :global(.window-btn.close-btn) {
        --icon-btn-fg-hover: var(--glow-danger);
    }

    .window-controls :global(.window-btn.close-btn:hover) {
        filter: drop-shadow(0 0 4px var(--glow-danger)) drop-shadow(0 0 10px var(--glow-danger));
    }

    @media (prefers-reduced-motion: reduce) {
        .window-controls :global(.window-btn) {
            transition: none;
        }
    }

    .window-controls.maximized {
        top: 12px;
        right: 12px;
        gap: var(--space-xs);
    }

    .window-controls.maximized :global(.window-btn svg) {
        width: 16px;
        height: 16px;
    }

    .gallery-wrapper {
        position: absolute;
        inset: 0;
    }

    .viewer-area {
        position: absolute;
        top: var(--panel-top, 0px);
        left: 0;
        right: 0;
        bottom: var(--panel-bottom, var(--chrome-bar-height));
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
    }

    .viewer-area :global(.image-canvas) {
        width: 100%;
        height: 100%;
    }

    .bottom-controls {
        position: absolute;
        bottom: 0;
        left: 0;
        right: 0;
        height: var(--chrome-bar-height);
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(10px);
        border-top: 1px solid var(--fullscreen-panel-border);
        z-index: var(--z-controls);
        overflow: hidden;
        transition:
            opacity var(--duration-slow),
            transform var(--duration-slow);
    }

    .bottom-controls.at-top {
        bottom: auto;
        top: 40px;
        border-top: none;
        border-bottom: 1px solid var(--fullscreen-panel-border);
    }

    .bottom-controls.auto-hide {
        transform: translateY(100%);
    }

    .bottom-controls.auto-hide.at-top {
        transform: translateY(calc(-100% - 40px));
    }

    .controls-hover-zone:hover + .bottom-controls.auto-hide,
    .bottom-controls.auto-hide:hover,
    .bottom-controls.auto-hide:focus-within {
        transform: translateY(0);
    }

    .controls-hover-zone {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 12px;
        z-index: var(--z-controls);
    }

    .controls-hover-zone.at-top {
        bottom: auto;
        top: 40px;
    }

    @media (prefers-reduced-motion: reduce) {
        .bottom-controls {
            transition: none;
        }
    }

    .bottom-controls :global(.controls) {
        background: transparent;
        border-bottom: none;
    }

    .bottom-controls :global(.icon-btn) {
        background: transparent !important;
        color: var(--fullscreen-text-muted);
        transition:
            color var(--duration-base),
            filter var(--duration-base);
    }

    .bottom-controls :global(.icon-btn:hover:not(:disabled)) {
        background: transparent !important;
        color: var(--fullscreen-text);
        filter: drop-shadow(0 0 5px var(--glow));
    }

    .bottom-controls :global(.icon-btn.active) {
        background: transparent !important;
        color: var(--fullscreen-text);
        font-weight: var(--weight-bold);
    }

    .bottom-controls :global(.icon-btn.active svg) {
        stroke-width: 2.5;
    }

    @media (prefers-reduced-motion: reduce) {
        .bottom-controls :global(.icon-btn) {
            transition: none;
        }
    }

    .floating-thumbnails {
        position: absolute;
        bottom: var(--panel-bottom, var(--chrome-bar-height));
        right: 8px;
        background: transparent;
        z-index: var(--z-floating);
        max-width: 65%;
        transition:
            background-color var(--duration-slow),
            box-shadow var(--duration-slow);
        border-radius: var(--radius-lg);
    }

    .floating-thumbnails.drag-over-thumbnails {
        background: rgba(var(--accent-rgb), 0.15);
        box-shadow:
            0 0 0 2px var(--accent),
            0 0 20px rgba(var(--accent-rgb), 0.3);
    }

    .floating-thumbnails :global(.thumbnail-strip) {
        background: transparent;
        border-top: none;
        justify-content: flex-end;
    }

    .floating-thumbnails :global(.thumbnail-container) {
        justify-content: flex-end;
    }

    .viewer-search-bar {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        min-width: 200px;
        max-width: 350px;
        margin-bottom: var(--space-2xs);
        margin-left: auto;
        animation: fadeInUp 0.15s ease;
    }

    @keyframes fadeInUp {
        from {
            opacity: 0;
            transform: translateY(8px);
        }
        to {
            opacity: 1;
            transform: translateY(0);
        }
    }

    .viewer-search-bar.standalone {
        position: absolute;
        bottom: var(--panel-bottom, var(--chrome-bar-height));
        right: 8px;
        z-index: var(--z-controls);
    }

    .viewer-search-bar :global(.search-bar) {
        flex: 1;
    }

    .search-count {
        font-size: var(--font-sm);
        color: var(--text-muted);
        white-space: nowrap;
    }

    .image-info {
        position: absolute;
        left: 16px;
        bottom: 60px;
        max-width: 400px;
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        color: var(--fullscreen-text-muted);
        font-size: var(--font-md);
        line-height: 1.4;
        z-index: var(--z-floating);
        pointer-events: none;
        text-shadow: 0 1px 3px var(--shadow);
        transition: opacity var(--duration-slow);
    }

    /* Clip per row, not on the block, or the label's ring shadow would be cut. */
    .image-info .info-row {
        display: flex;
        gap: var(--space-2xs);
        overflow: hidden;
        white-space: nowrap;
    }

    .image-info .info-name {
        color: var(--fullscreen-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .image-info .info-resolution {
        color: var(--fullscreen-text-muted);
        flex-shrink: 0;
    }

    .image-info .info-position {
        color: var(--fullscreen-text-muted);
    }
</style>
