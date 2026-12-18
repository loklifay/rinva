<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { Modal, Button, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { convertImage, suggestFreeName } from '#lib/services/tauri/index.js';
    import { nextBatchId } from '#lib/services/batch-cancel.js';
    import { BatchRun } from '#lib/services/batch-run.svelte.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { runTransfer } from '#lib/services/transfer.js';
    import { replacedFiles, strandedIn } from '#lib/services/file-transfer.svelte.js';
    import { SidecarWarnings } from '#lib/services/sidecar-warnings.js';
    import { errorText } from '#lib/errors.js';
    import { samePath, splitExtension, withFileName } from '#lib/paths.js';
    import { askConflict } from '#lib/stores/conflict.svelte.js';
    import { announceBatchSummary } from '#lib/services/batch-summary.js';
    import CodecFields from './CodecFields.svelte';
    import { BATCH_OUTPUT_FORMATS, codecOptions, type OutputFormat } from './convertFormats.js';

    /**
     * Backend decode and encode are single-threaded and scale almost linearly (1.5 MP PNG to JPEG:
     * 57 ms per file on one thread, 12 ms on six). Half the cores are left for thumbnails and the
     * UI; capped at six because each file holds a full raster.
     */
    const CONCURRENCY = Math.max(
        1,
        Math.min(6, Math.floor((navigator.hardwareConcurrency || 2) / 2))
    );

    interface Props {
        open?: boolean;
        selectedPaths: string[];
        onComplete?: () => void;
    }

    let { open = $bindable(false), selectedPaths, onComplete }: Props = $props();

    let selectedFormat = $state<OutputFormat>('png');
    let jpegQuality = $state(settingsStore.state.convert.jpegQuality);
    let webpQuality = $state(settingsStore.state.convert.webpQuality);
    let pngCompression = $state(settingsStore.state.convert.pngCompression);
    const run = new BatchRun();

    function withExtension(path: string, extension: string): string {
        return withFileName(path, `${splitExtension(path).stem}.${extension}`);
    }

    /** Captured before the first file so edits in a reopened window do not affect the rest. */
    async function handleConvert() {
        const format = selectedFormat;
        const codec = codecOptions(format, { jpegQuality, webpQuality, pngCompression });
        const steps = selectedPaths
            .map((source) => ({ source, target: withExtension(source, format) }))
            .filter((step) => !samePath(step.source, step.target));

        run.start(steps.length, $t('convert.converting'));
        open = false;

        const sidecarWarnings = new SidecarWarnings();
        const replaced = replacedFiles(sidecarWarnings);
        let outcome;
        try {
            outcome = await runTransfer(steps, {
                operation: 'convert',
                perform: async (sourcePath, destPath) => {
                    const requestId = nextBatchId();
                    await run.track(requestId, () =>
                        convertImage(requestId, {
                            sourcePath,
                            destPath,
                            existing: 'refuse',
                            format,
                            ...codec
                        })
                    );
                    run.succeeded++;
                    return destPath;
                },
                suggestName: suggestFreeName,
                ...replaced,
                ask: askConflict,
                stopped: () => run.cancelled,
                onProgress: (done) => {
                    run.progress = done;
                },
                concurrency: CONCURRENCY
            });
        } finally {
            run.finish();
        }

        for (const { source, error } of outcome.failed) {
            logError(`batch convert failed for ${source}: ${errorText(error)}`);
        }
        run.failed = outcome.failed.length;

        announceBatchSummary(
            { done: outcome.done.length, skipped: outcome.skipped, failed: run.failed },
            { sidecarWarnings }
        );
        replaced.offerStranded(strandedIn(outcome.failed));
        onComplete?.();
    }
</script>

<Modal bind:open title={$t('batch.convert')} icon="convert">
    <div class="batch-convert">
        <p class="batch-info">
            {selectedPaths.length}
            {$t('status.images', { values: { count: selectedPaths.length } })}
        </p>

        <fieldset class="settings" disabled={run.running}>
            <div class="field">
                <span class="field-label">{$t('batch.selectFormat')}</span>
                <div class="format-options">
                    <ToggleGroup
                        value={selectedFormat}
                        onchange={(format) => (selectedFormat = format)}
                        label={$t('batch.selectFormat')}
                        variant="bare"
                    >
                        {#each BATCH_OUTPUT_FORMATS as fmt (fmt.value)}
                            <ToggleOption value={fmt.value} class="format-btn">
                                {fmt.label}
                            </ToggleOption>
                        {/each}
                    </ToggleGroup>
                </div>
            </div>

            <CodecFields
                format={selectedFormat}
                bind:jpegQuality
                bind:webpQuality
                bind:pngCompression
            />
        </fieldset>
    </div>

    {#snippet footer()}
        <Button variant="secondary" icon="close" onclick={() => (open = false)}>
            {$t('common.cancel')}
        </Button>
        <Button variant="primary" icon="convert" onclick={handleConvert} disabled={run.running}>
            {$t('batch.convert')}
        </Button>
    {/snippet}
</Modal>

<style>
    .batch-convert {
        min-width: 400px;
    }

    .settings {
        min-width: 0;
        margin: 0;
        padding: 0;
        border: 0;
    }

    .batch-info {
        margin: 0 0 var(--space-lg);
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    .field {
        margin-bottom: var(--space-lg);
    }

    .field .field-label {
        display: block;
        margin-bottom: var(--space-sm);
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .format-options {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-sm);
    }

    .format-options :global(.format-btn) {
        padding: var(--space-sm) var(--space-lg);
        border: none;
        border-radius: var(--radius-md);
        background: transparent;
        color: var(--text-secondary);
        cursor: pointer;
        font-size: var(--font-md);
        transition: color var(--duration-base);
    }

    .format-options :global(.format-btn:hover) {
        color: var(--text-primary);
    }

    .format-options :global(.format-btn.active) {
        color: var(--text-primary);
        font-weight: var(--weight-semibold);
    }
</style>
