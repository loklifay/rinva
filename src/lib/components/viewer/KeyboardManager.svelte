<script lang="ts">
    import { onMount } from 'svelte';
    import { getCurrentWindow } from '@tauri-apps/api/window';
    import { saveImageFilters } from '#lib/services/extensions.js';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { marksStore } from '#lib/stores/marks.svelte.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import { FIT_MODE_LABEL_KEYS, nextFitMode } from './fit';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { historyStore } from '#lib/stores/history.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { trashStore } from '#lib/stores/trash.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText } from '#lib/errors.js';
    import { initKeyboardShortcuts, type ShortcutHandlers } from '#lib/services/keyboard/index.js';
    import {
        saveImageAs,
        toggleWindowFullscreen,
        toggleWindowMaximize
    } from '#lib/services/tauri/index.js';
    import {
        besideCurrentImage,
        copyFileWithToast,
        copyImageWithToast,
        copyPathWithToast,
        cutFilesWithToast,
        openWithChooserReporting,
        revealInExplorerReporting
    } from '#lib/services/file-actions.js';
    import {
        chooseSaveTarget,
        duplicateFiles,
        writeResolvingConflict
    } from '#lib/services/file-transfer.svelte.js';
    import { openFromClipboard } from '#lib/services/open-image.js';
    import { rateViewerFile } from '../gallery/gridRating';

    interface Props {
        onToggleSettings: (v: boolean) => void;
        /** Closes the topmost open layer; `false` means nothing to close, so dismiss the window. */
        onEscape: () => boolean;
        onToggleSidebar: () => void;
        onToggleThumbnails: () => void;
        /** Returns a promise because the search bar focuses after the field is rendered. */
        onOpenSearch: () => boolean | Promise<boolean>;
        onOpenDesigner: () => void;
        onShowSlideshow: (v: boolean) => void;
        onShowCompare: (v: boolean) => void;
        onShowPrintDialog: (v: boolean) => void;
        onRemoveBackground: () => void;
        onChangeFolder: () => Promise<void>;
        onOpenFile: () => Promise<void>;
        onDelete: () => Promise<void>;
        onFindDuplicates: () => void;
        onFileOperationProgress: (v: boolean) => void;
        onDialogOpen: (v: boolean) => void;
        onRename: () => void;
    }

    let {
        onToggleSettings,
        onEscape,
        onToggleSidebar,
        onToggleThumbnails,
        onOpenSearch,
        onOpenDesigner,
        onShowSlideshow,
        onShowCompare,
        onShowPrintDialog,
        onRemoveBackground,
        onChangeFolder,
        onOpenFile,
        onDelete,
        onFindDuplicates,
        onFileOperationProgress,
        onDialogOpen,
        onRename
    }: Props = $props();

    let cleanupKeyboard: (() => void) | null = null;

    /**
     * The view of `path`, taken before any wait. A file still loading opens untransformed.
     */
    function viewOf(path: string) {
        if (!imageStore.shows(path)) {
            return {
                rotation: 0,
                flipHorizontal: false,
                flipVertical: false,
                inverted: false,
                frameIndex: 0
            };
        }
        const { rotation, flipHorizontal, flipVertical, inverted, frameIndex } = imageStore.state;
        return { rotation, flipHorizontal, flipVertical, inverted, frameIndex };
    }

    async function handleSave() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;
        const path = currentImage.path;
        const view = viewOf(path);

        if (view.rotation === 0 && !view.flipHorizontal && !view.flipVertical && !view.inverted) {
            toast.info($t('toast.noChangesToSave'));
            return;
        }

        try {
            await saveImageAs(
                path,
                path,
                'overwrite',
                view.rotation,
                view.flipHorizontal,
                view.flipVertical,
                view.inverted,
                view.frameIndex
            );
            // Rereads the file only while it is still shown: the WebView keeps a cached version.
            imageStore.contentChanged(path);
            toast.success($t('toast.imageSaved'));
        } catch (e) {
            toast.error(`${$t('toast.saveFailed')}: ${errorText(e)}`);
        }
    }

    async function handleSaveAs() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;
        const source = currentImage.path;
        const view = viewOf(source);

        onDialogOpen(true);
        try {
            const destination = await chooseSaveTarget({
                defaultPath: besideCurrentImage(currentImage.name),
                filters: await saveImageFilters($t('common.images'))
            });

            if (destination) {
                onFileOperationProgress(true);
                const saved = await writeResolvingConflict(
                    source,
                    destination,
                    (target, existing) =>
                        saveImageAs(
                            source,
                            target,
                            existing,
                            view.rotation,
                            view.flipHorizontal,
                            view.flipVertical,
                            view.inverted,
                            view.frameIndex
                        )
                );
                if (saved) toast.success($t('toast.imageSaved'));
            }
        } catch (e) {
            toast.error(`${$t('toast.saveFailed')}: ${errorText(e)}`);
        } finally {
            onDialogOpen(false);
            onFileOperationProgress(false);
        }
    }

    /** Busy indicator; putting a large frame's raster on the clipboard takes seconds. */
    async function copyCurrent(copy: (path: string) => Promise<void>): Promise<void> {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;

        onFileOperationProgress(true);
        try {
            await copy(currentImage.path);
        } finally {
            onFileOperationProgress(false);
        }
    }

    /** The toast names the mode; fit by width and by height look the same on a square frame. */
    function cycleFitMode() {
        const mode = nextFitMode(imageStore.state.fitMode);
        imageStore.setFitMode(mode);
        toast.info($t('toast.fitMode', { values: { mode: $t(FIT_MODE_LABEL_KEYS[mode]) } }));
    }

    async function handleCopy() {
        await copyCurrent(copyImageWithToast);
    }

    async function handleCopyAsFile() {
        await copyCurrent(copyFileWithToast);
    }

    /**
     * In the gallery the gallery handles the shortcut itself, by selection and not by the viewer
     * file, which is not visible there.
     */
    async function handleDelete() {
        if (settingsStore.state.viewMode === 'gallery') return;
        await onDelete();
    }

    /** Same rule as [`handleDelete`]. */
    async function handleCutFile() {
        if (settingsStore.state.viewMode === 'gallery' || galleryStore.readOnly) return;
        const currentImage = galleryStore.currentImage;
        if (currentImage) await cutFilesWithToast([currentImage.path]);
    }

    /** Same rule as [`handleDelete`]. */
    async function handleDuplicate() {
        if (settingsStore.state.viewMode === 'gallery' || galleryStore.readOnly) return;
        const currentImage = galleryStore.currentImage;
        if (currentImage) await duplicateFiles([currentImage.path]);
    }

    async function handleOpenInExplorer() {
        const currentImage = galleryStore.currentImage;
        if (currentImage) await revealInExplorerReporting(currentImage.path);
    }

    /** The history step reports its own failure, since only it knows what went wrong. */
    async function handleUndo() {
        if (historyStore.canUndo && (await historyStore.undo())) {
            toast.info($t('toast.undone'));
        }
    }

    async function handleRestoreLast() {
        if (!trashStore.hasItems) {
            toast.info($t('trash.empty'));
            return;
        }

        try {
            const restoredItem = await trashStore.restoreLast();
            if (restoredItem) {
                toast.success($t('trash.restored'));
                await galleryStore.syncDirectory();
            }
        } catch (e) {
            toast.error($t('trash.restoreFailed'));
            console.error('Restore failed:', e);
        }
    }

    /** Same rule as [`handleDelete`]. */
    function handlePrint() {
        if (settingsStore.state.viewMode === 'gallery') return;
        const currentImage = galleryStore.currentImage;
        if (!currentImage || !imageStore.shows(currentImage.path)) return;
        onShowPrintDialog(true);
    }

    async function handleOpenWith() {
        const currentImage = galleryStore.currentImage;
        if (currentImage) await openWithChooserReporting(currentImage.path);
    }

    async function handleMaximize() {
        await toggleWindowMaximize();
    }

    async function handleFullscreen() {
        await toggleWindowFullscreen();
    }

    function rateCurrent(rating: number) {
        rateViewerFile(
            settingsStore.state.viewMode,
            galleryStore.currentImage?.path,
            rating,
            (path, value) => void marksStore.applyRating(path, value)
        );
    }

    const shortcutHandlers: ShortcutHandlers = {
        next: () => {
            galleryStore.next(settingsStore.state.behavior.loopGallery);
            const currentImage = galleryStore.currentImage;
            if (currentImage) imageStore.load(currentImage.path);
        },
        prev: () => {
            galleryStore.prev(settingsStore.state.behavior.loopGallery);
            const currentImage = galleryStore.currentImage;
            if (currentImage) imageStore.load(currentImage.path);
        },
        first: () => {
            galleryStore.goToFirst();
            const currentImage = galleryStore.currentImage;
            if (currentImage) imageStore.load(currentImage.path);
        },
        last: () => {
            galleryStore.goToLast();
            const currentImage = galleryStore.currentImage;
            if (currentImage) imageStore.load(currentImage.path);
        },
        rating0: () => rateCurrent(0),
        rating1: () => rateCurrent(1),
        rating2: () => rateCurrent(2),
        rating3: () => rateCurrent(3),
        rating4: () => rateCurrent(4),
        rating5: () => rateCurrent(5),
        help: () => overlayStore.set('cheatSheet', true),
        nextFrame: () => imageStore.nextFrame(),
        prevFrame: () => imageStore.prevFrame(),
        zoomIn: () => imageStore.zoomIn(),
        zoomOut: () => imageStore.zoomOut(),
        zoomReset: () => imageStore.resetZoom(),
        zoomActual: () => imageStore.setZoom(1),
        fitMode: cycleFitMode,
        rotateRight: () => imageStore.rotate(90),
        rotateLeft: () => imageStore.rotate(-90),
        flipHorizontal: () => imageStore.flipH(),
        flipVertical: () => imageStore.flipV(),
        saveAs: handleSaveAs,
        copy: handleCopy,
        copyAsFile: handleCopyAsFile,
        cutFile: handleCutFile,
        paste: () => openFromClipboard(),
        duplicateFile: handleDuplicate,
        delete: handleDelete,
        openInExplorer: handleOpenInExplorer,
        undo: handleUndo,
        redo: async () => {
            if (historyStore.canRedo) {
                await historyStore.redo();
            }
        },
        maximize: handleMaximize,
        fullscreen: handleFullscreen,
        search: () => onOpenSearch(),
        settings: () => {
            onToggleSettings(true);
        },
        closeApp: async () => {
            if (onEscape()) return;
            const appWindow = getCurrentWindow();
            await appWindow.close();
        },
        openFile: () => onOpenFile(),
        info: () => onToggleSidebar(),
        toggleThumbnails: () => onToggleThumbnails(),
        copyPath: async () => {
            const currentImage = galleryStore.currentImage;
            if (currentImage) await copyPathWithToast(currentImage.path);
        },
        changeFolder: () => onChangeFolder(),
        rename: () => {
            if (galleryStore.currentImage) onRename();
        },
        miniMap: () => settingsStore.toggleMiniMap(),
        restoreLast: handleRestoreLast,
        findDuplicates: () => onFindDuplicates(),
        designer: () => onOpenDesigner(),
        print: handlePrint,
        compare: () => {
            if (galleryStore.currentImage && imageStore.state.data) {
                onShowCompare(true);
            }
        },
        slideshow: () => {
            if (galleryStore.state.images.length > 0) {
                onShowSlideshow(true);
            }
        },
        removeBackground: () => {
            if (galleryStore.currentImage && imageStore.state.data) {
                onRemoveBackground();
            }
        }
    };

    export function getShortcutHandlers(): ShortcutHandlers {
        return shortcutHandlers;
    }

    export {
        handleSave,
        handleSaveAs,
        handleCopy,
        handleCopyAsFile,
        handleCutFile,
        handleOpenInExplorer,
        handleOpenWith,
        handleRestoreLast,
        handlePrint
    };

    onMount(() => {
        cleanupKeyboard = initKeyboardShortcuts(shortcutHandlers);
        return () => {
            cleanupKeyboard?.();
        };
    });
</script>
