<script lang="ts">
    import { onMount } from 'svelte';
    import { listen } from '@tauri-apps/api/event';
    import { createListeners } from '#lib/services/listeners.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { designerSession } from '#lib/stores/designerSession.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import { isDirectory } from '#lib/services/tauri/index.js';
    import { transferFiles } from '#lib/services/file-transfer.svelte.js';
    import { isArchivePath, isReadableExtension } from '#lib/services/extensions.js';

    interface Props {
        showThumbnails: boolean;
        thumbnailsElement: HTMLElement | null;
        onDragOverChange: (isDragOver: boolean) => void;
        onDragOverThumbnailsChange: (isDragOverThumbnails: boolean) => void;
    }

    let { showThumbnails, thumbnailsElement, onDragOverChange, onDragOverThumbnailsChange }: Props =
        $props();

    let thumbnailsRect: DOMRect | null = null;

    function updateThumbnailsRect() {
        if (thumbnailsElement) {
            thumbnailsRect = thumbnailsElement.getBoundingClientRect();
        }
    }

    function isDropInThumbnails(x: number, y: number): boolean {
        if (!thumbnailsRect || !showThumbnails) return false;
        return (
            x >= thumbnailsRect.left &&
            x <= thumbnailsRect.right &&
            y >= thumbnailsRect.top &&
            y <= thumbnailsRect.bottom
        );
    }

    async function handleTauriFileDrop(paths: string[], position: { x: number; y: number }) {
        onDragOverChange(false);
        onDragOverThumbnailsChange(false);

        if (paths.length === 0) return;

        updateThumbnailsRect();
        const inThumbnails = isDropInThumbnails(position.x, position.y);

        if (inThumbnails && showThumbnails) {
            const currentDirectory = galleryStore.state.directory;
            if (!currentDirectory) {
                toast.warning($t('toast.noFolderOpen'));
                return;
            }

            const confirmed = await confirm({
                title: $t('dialogs.moveToFolderTitle'),
                message: $t('dialogs.moveToFolderMessage', { values: { count: paths.length } }),
                confirmLabel: $t('dialogs.confirmMove'),
                icon: 'folder'
            });
            if (!confirmed) return;

            await transferFiles(paths, currentDirectory, 'move');
        } else {
            const path = paths[0];
            const isDir = await isDirectory(path);

            if (!isDir && paths.length > 1) {
                await openDroppedFiles(paths);
                return;
            }

            if (isDir) {
                await galleryStore.openDirectory(path);
                const currentImage = galleryStore.currentImage;
                if (currentImage) {
                    await imageStore.load(currentImage.path);
                }
                toast.success($t('toast.folderOpened'));
            } else {
                const ext = path.split('.').pop()?.toLowerCase() || '';
                if (!(await isReadableExtension(ext)) && !(await isArchivePath(path))) {
                    toast.warning($t('toast.unsupportedFormat', { values: { ext } }));
                    return;
                }
                await galleryStore.openFile(path);
                const currentImage = galleryStore.currentImage;
                if (currentImage) {
                    await imageStore.load(currentImage.path);
                }
            }
        }
    }

    /** Only dropped files are navigable; unsupported ones are dropped silently. */
    async function openDroppedFiles(paths: string[]) {
        const supported: string[] = [];
        for (const candidate of paths) {
            const ext = candidate.split('.').pop()?.toLowerCase() || '';
            if (await isReadableExtension(ext)) supported.push(candidate);
        }

        if (supported.length === 0) {
            toast.warning($t('toast.unsupportedFormat', { values: { ext: '' } }));
            return;
        }

        await galleryStore.openPaths(supported);
        const currentImage = galleryStore.currentImage;
        if (currentImage) {
            await imageStore.load(currentImage.path);
        }
        toast.success($t('toast.filesOpened', { values: { count: supported.length } }));
    }

    function handleTauriDragOver(position: { x: number; y: number }) {
        onDragOverChange(true);
        updateThumbnailsRect();
        onDragOverThumbnailsChange(isDropInThumbnails(position.x, position.y));
    }

    function handleTauriDragLeave() {
        onDragOverChange(false);
        onDragOverThumbnailsChange(false);
    }

    /** While the designer is open, a file dropped on the window belongs to it. */
    onMount(() => {
        const listeners = createListeners();
        const onError = (error: unknown) => logError('Drag and drop listener failed', error);
        void listeners.add(
            () =>
                listen<{ paths: string[]; position: { x: number; y: number } }>(
                    'tauri://drag-drop',
                    (event) => {
                        if (designerSession.active) return;
                        handleTauriFileDrop(event.payload.paths, event.payload.position);
                    }
                ),
            onError
        );
        void listeners.add(
            () =>
                listen<{ position: { x: number; y: number } }>('tauri://drag-over', (event) => {
                    if (designerSession.active) return;
                    handleTauriDragOver(event.payload.position);
                }),
            onError
        );
        void listeners.add(() => listen('tauri://drag-leave', handleTauriDragLeave), onError);

        return () => listeners.dispose();
    });
</script>
