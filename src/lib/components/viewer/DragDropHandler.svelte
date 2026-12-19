<script lang="ts">
    import { onMount } from 'svelte';
    import { listen } from '@tauri-apps/api/event';
    import { createListeners } from '#lib/services/listeners.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { t } from '#lib/i18n/index.js';
    import { designerSession } from '#lib/stores/designerSession.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import { transferFiles } from '#lib/services/file-transfer.svelte.js';
    import { isDropOver } from '#lib/services/drop-position.js';
    import { openDropped } from '#lib/services/open-dropped.js';

    interface Props {
        showThumbnails: boolean;
        thumbnailsElement: HTMLElement | null;
        onDragOverChange: (isDragOver: boolean) => void;
        onDragOverThumbnailsChange: (isDragOverThumbnails: boolean) => void;
    }

    let { showThumbnails, thumbnailsElement, onDragOverChange, onDragOverThumbnailsChange }: Props =
        $props();

    function isOverThumbnails(position: { x: number; y: number }): boolean {
        return showThumbnails && isDropOver(thumbnailsElement, position);
    }

    async function handleTauriFileDrop(paths: string[], position: { x: number; y: number }) {
        onDragOverChange(false);
        onDragOverThumbnailsChange(false);

        if (paths.length === 0) return;

        if (isOverThumbnails(position)) {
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
            await openDropped(paths);
        }
    }

    function handleTauriDragOver(position: { x: number; y: number }) {
        onDragOverChange(true);
        onDragOverThumbnailsChange(isOverThumbnails(position));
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
