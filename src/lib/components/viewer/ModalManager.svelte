<script lang="ts">
    import { onMount, untrack, type Component } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import type { PrintItem } from '#lib/services/tauri/index.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { overlayLayer } from '#lib/stores/overlay.svelte.js';
    import { designerSession } from '#lib/stores/designerSession.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { actionBatchRequest } from '#lib/services/action-batch.svelte.js';
    import { lazyComponent, type LazyComponent } from './lazyComponent.svelte';

    interface Props {
        batchSelectedPaths: string[];
        /** Images selected for printing in the gallery; empty means print the open one. */
        printPaths: string[];
        onCloseDesigner: () => void;
    }

    let { batchSelectedPaths, printPaths, onCloseDesigner }: Props = $props();

    interface PrintJob {
        items: PrintItem[];
        previewData: string | null;
        width: number;
        height: number;
    }

    function currentPrintJob(): PrintJob | null {
        if (printPaths.length > 0) {
            const items = printPaths.map((path) => ({ path }));
            return { items, previewData: null, width: 0, height: 0 };
        }
        const current = galleryStore.currentImage;
        if (!current) return null;
        const view = imageStore.state;
        if (!imageStore.shows(current.path)) {
            return { items: [{ path: current.path }], previewData: null, width: 0, height: 0 };
        }
        const { rotation, flipHorizontal, flipVertical, inverted } = imageStore.shownTransform;
        const item = {
            path: current.path,
            rotation,
            flipHorizontal,
            flipVertical,
            invert: inverted,
            frame: view.frameIndex,
            revision: imageStore.shownRevision ?? undefined
        };
        return {
            items: [item],
            previewData: view.data,
            width: view.width,
            height: view.height
        };
    }

    const batchConvert = overlayLayer('batchConvert');
    const batchResize = overlayLayer('batchResize');
    const batchRename = overlayLayer('batchRename');
    const batchMetadata = overlayLayer('batchMetadata');
    const batchDate = overlayLayer('batchDate');
    const batchAction = overlayLayer('batchAction');
    const print = overlayLayer('print');
    const compare = overlayLayer('compare');
    const slideshow_ = overlayLayer('slideshow');
    const designer = overlayLayer('designer');

    /**
     * Kept until the next opening: the open image can be replaced under the dialog when its file
     * disappears.
     */
    let printJob = $state.raw<PrintJob | null>(null);
    const printOpen = $derived(print.open);
    $effect.pre(() => {
        if (printOpen) printJob = untrack(currentPrintJob);
    });

    type PlainWindow = Component<{ open?: boolean }, Record<string, never>, 'open'>;

    function plainWindow(id: string, loader: () => Promise<{ default: PlainWindow }>) {
        return { id, layer: overlayLayer(id), modal: lazyComponent(loader) };
    }

    /** Windows needing only `bind:open`; their layer, chunk and markup are identical. */
    const plainWindows = [
        plainWindow('settings', () => import('#lib/components/settings/SettingsModal.svelte')),
        plainWindow('resize', () => import('#lib/components/settings/ResizeModal.svelte')),
        plainWindow('convert', () => import('#lib/components/settings/ConvertModal.svelte')),
        plainWindow('removeBg', () => import('#lib/components/settings/RemoveBgModal.svelte')),
        plainWindow('restoreTrash', () => import('#lib/components/ui/RestoreTrashModal.svelte')),
        plainWindow(
            'cheatSheet',
            () => import('#lib/components/viewer/ShortcutsCheatSheet.svelte')
        ),
        plainWindow('about', () => import('#lib/components/settings/AboutModal.svelte')),
        plainWindow('update', () => import('#lib/components/settings/UpdateModal.svelte'))
    ];

    const batchConvertModal = lazyComponent(
        () => import('#lib/components/settings/BatchConvertModal.svelte')
    );
    const batchResizeModal = lazyComponent(
        () => import('#lib/components/settings/BatchResizeModal.svelte')
    );
    const batchRenameModal = lazyComponent(
        () => import('#lib/components/settings/BatchRenameModal.svelte')
    );
    const batchMetadataModal = lazyComponent(
        () => import('#lib/components/settings/BatchMetadataModal.svelte')
    );
    const batchDateModal = lazyComponent(
        () => import('#lib/components/settings/BatchDateModal.svelte')
    );
    const batchActionModal = lazyComponent(
        () => import('#lib/components/settings/BatchActionModal.svelte')
    );
    const printDialog = lazyComponent(() => import('#lib/components/viewer/PrintDialog.svelte'));
    const compareView = lazyComponent(() => import('#lib/components/viewer/CompareView.svelte'));
    const slideshow = lazyComponent(() => import('#lib/components/slideshow/Slideshow.svelte'));
    const designerMode = lazyComponent(
        () => import('#lib/components/designer/DesignerMode.svelte')
    );

    /** A layer and its window chunk, used for warm-up and for loading on open. */
    const lazyLayers: readonly (readonly [{ open: boolean }, LazyComponent<unknown>])[] = [
        ...plainWindows.map((entry) => [entry.layer, entry.modal] as const),
        [batchConvert, batchConvertModal],
        [batchResize, batchResizeModal],
        [batchRename, batchRenameModal],
        [batchMetadata, batchMetadataModal],
        [batchDate, batchDateModal],
        [batchAction, batchActionModal],
        [print, printDialog],
        [compare, compareView],
        [slideshow_, slideshow],
        [designer, designerMode]
    ];

    /**
     * When the chunk fails to load, the layer is closed; left open it would mute viewer hotkeys
     * with no window. The next open retries the load.
     */
    function ensureOpen(layer: { open: boolean }, modal: LazyComponent<unknown>) {
        if (!layer.open) return;
        void modal.ensure().then((loaded) => {
            if (loaded || !layer.open) return;
            layer.open = false;
            toast.error($t('toast.windowLoadFailed'));
        });
    }

    $effect(() => {
        for (const [layer, modal] of lazyLayers) ensureOpen(layer, modal);
    });

    /**
     * Taken once at opening, so the pane keeps its file when the gallery selects another one, as
     * after an external deletion.
     */
    let comparedFrame = $state.raw<{ path: string; data: string } | null>(null);

    // Derived, so that another layer opening above does not take the frame again.
    const comparing = $derived(compare.open);

    $effect(() => {
        const open = comparing;
        untrack(() => {
            const path = galleryStore.currentImage?.path;
            const { data } = imageStore.state;
            comparedFrame = open && path && data && imageStore.shows(path) ? { path, data } : null;
            if (open && !comparedFrame) compare.open = false;
        });
    });

    /** With its last file gone, a layer has no window but would keep muting the viewer hotkeys. */
    $effect(() => {
        if (galleryStore.state.loading) return;
        if (galleryStore.state.images.length === 0) slideshow_.open = false;
        if (galleryStore.currentImage) return;
        compare.open = false;
        if (printPaths.length === 0) print.open = false;
    });

    onMount(() => {
        const timeout = setTimeout(() => {
            const idle =
                'requestIdleCallback' in window
                    ? window.requestIdleCallback
                    : (cb: () => void) => setTimeout(cb, 0);
            idle(() => lazyLayers.forEach(([, modal]) => void modal.ensure()));
        }, 3000);
        return () => clearTimeout(timeout);
    });
</script>

{#each plainWindows as entry (entry.id)}
    {#if entry.modal.component}
        {@const Window = entry.modal.component}
        <Window bind:open={entry.layer.open} />
    {/if}
{/each}
{#if batchConvertModal.component}
    {@const BatchConvertModal = batchConvertModal.component}
    <BatchConvertModal
        bind:open={batchConvert.open}
        selectedPaths={batchSelectedPaths}
        onComplete={() => galleryStore.syncDirectory()}
    />
{/if}
{#if batchResizeModal.component}
    {@const BatchResizeModal = batchResizeModal.component}
    <BatchResizeModal
        bind:open={batchResize.open}
        selectedPaths={batchSelectedPaths}
        onComplete={() => galleryStore.syncDirectory()}
    />
{/if}
{#if batchRenameModal.component}
    {@const BatchRenameModal = batchRenameModal.component}
    <BatchRenameModal
        bind:open={batchRename.open}
        selectedPaths={batchSelectedPaths}
        onComplete={() => galleryStore.syncDirectory()}
    />
{/if}
{#if batchMetadataModal.component}
    {@const BatchMetadataModal = batchMetadataModal.component}
    <BatchMetadataModal bind:open={batchMetadata.open} selectedPaths={batchSelectedPaths} />
{/if}
{#if batchDateModal.component}
    {@const BatchDateModal = batchDateModal.component}
    <BatchDateModal bind:open={batchDate.open} selectedPaths={batchSelectedPaths} />
{/if}
{#if batchActionModal.component}
    {@const BatchActionModal = batchActionModal.component}
    <BatchActionModal
        bind:open={batchAction.open}
        selectedPaths={actionBatchRequest.paths}
        onComplete={() => galleryStore.syncDirectory()}
    />
{/if}

{#if printDialog.component && printJob}
    {@const PrintDialog = printDialog.component}
    <PrintDialog
        bind:open={print.open}
        items={printJob.items}
        previewData={printJob.previewData}
        imageWidth={printJob.width}
        imageHeight={printJob.height}
    />
{/if}

{#if compare.open && compareView.component && comparedFrame}
    {@const CompareView = compareView.component}
    <CompareView
        leftImagePath={comparedFrame.path}
        leftImageData={comparedFrame.data}
        onClose={() => {
            compare.open = false;
        }}
    />
{/if}

{#if slideshow_.open && slideshow.component && galleryStore.state.images.length > 0}
    {@const Slideshow = slideshow.component}
    <Slideshow
        onExit={() => {
            slideshow_.open = false;
        }}
    />
{/if}

{#if designer.open && designerMode.component && designerSession.source}
    {@const DesignerMode = designerMode.component}
    {@const source = designerSession.source}
    <DesignerMode
        imageData={source.data}
        imagePath={source.path}
        imageRevision={source.revision}
        imageName={source.name}
        readOnly={source.readOnly}
        downscaled={source.downscaled}
        width={source.width}
        height={source.height}
        onExit={onCloseDesigner}
    />
{/if}
