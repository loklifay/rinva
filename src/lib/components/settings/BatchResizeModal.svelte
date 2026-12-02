<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Modal, Button } from '#lib/components/ui/index.js';
    import { resizeImage } from '#lib/services/tauri/index.js';
    import { announceBatchSummary } from '#lib/services/batch-summary.js';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { errorText } from '#lib/errors.js';
    import { MAX_IMAGE_SIDE } from '#lib/limits.js';
    import { BatchRun } from '#lib/services/batch-run.svelte.js';
    import DimensionFields from './DimensionFields.svelte';

    interface Props {
        open?: boolean;
        selectedPaths: string[];
        onComplete?: () => void;
    }

    let { open = $bindable(false), selectedPaths, onComplete }: Props = $props();

    let width = $state(1920);
    let height = $state(1080);
    let maintainAspect = $state(true);
    const run = new BatchRun();

    let tooLarge = $derived(width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE);
    let invalidSize = $derived(!width || width <= 0 || !height || height <= 0 || tooLarge);

    /**
     * Paths and sizes are captured before the first file. The batch overwrites originals, so a
     * field edit mid-batch must not resize the rest differently.
     */
    async function handleResize() {
        if (invalidSize) return;
        const paths = [...selectedPaths];
        const target = { width, height, maintainAspect };

        const confirmed = await confirm({
            title: $t('dialogs.resizeOverwriteTitle'),
            message: $t('dialogs.resizeOverwriteMessage', {
                values: { count: paths.length }
            }),
            confirmLabel: $t('dialogs.confirmOverwrite')
        });
        if (!confirmed) return;

        run.start(paths.length, $t('resize.resizing'));
        open = false;

        try {
            for (const path of paths) {
                if (run.cancelled) break;
                try {
                    await resizeImage(
                        path,
                        path,
                        'overwrite',
                        target.width,
                        target.height,
                        target.maintainAspect
                    );
                    run.succeeded++;
                } catch (e) {
                    logError(`batch resize failed for ${path}: ${errorText(e)}`);
                    run.failed++;
                }
                run.progress++;
            }
        } finally {
            run.finish();
        }

        announceBatchSummary({ done: run.succeeded, failed: run.failed });
        onComplete?.();
    }
</script>

<Modal bind:open title={$t('batch.resize')} icon="resize">
    <div class="batch-resize">
        <p class="batch-info">
            {selectedPaths.length}
            {$t('status.images', { values: { count: selectedPaths.length } })}
        </p>

        <fieldset class="settings" disabled={run.running}>
            <!-- The lock does not derive the second side: each file has its own aspect ratio
                 and is fitted into the frame. -->
            <DimensionFields
                {width}
                {height}
                linked={maintainAspect}
                max={MAX_IMAGE_SIDE}
                onwidth={(value) => (width = value)}
                onheight={(value) => (height = value)}
                onlink={(linked) => (maintainAspect = linked)}
            />
        </fieldset>

        {#if tooLarge}
            <p class="overwrite-warning">
                {$t('resize.tooLarge', { values: { max: MAX_IMAGE_SIDE } })}
            </p>
        {/if}
        <p class="overwrite-warning">{$t('batch.overwriteWarning')}</p>
    </div>

    {#snippet footer()}
        <Button variant="secondary" icon="close" onclick={() => (open = false)}>
            {$t('common.cancel')}
        </Button>
        <Button
            variant="primary"
            icon="resize"
            onclick={handleResize}
            disabled={run.running || invalidSize}
        >
            {$t('batch.resize')}
        </Button>
    {/snippet}
</Modal>

<style>
    .batch-resize {
        min-width: 350px;
    }

    .settings {
        min-width: 0;
        margin: 0 0 var(--space-lg);
        padding: 0;
        border: 0;
    }

    .batch-info {
        margin: 0 0 var(--space-lg);
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    .overwrite-warning {
        margin: 0 0 var(--space-lg);
        padding: var(--space-sm) var(--space-sm);
        font-size: var(--font-sm);
        color: var(--warning);
        background: color-mix(in srgb, var(--warning) 10%, transparent);
        border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
        border-radius: var(--radius-md);
    }
</style>
