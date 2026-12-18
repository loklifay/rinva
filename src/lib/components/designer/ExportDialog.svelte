<script lang="ts">
    import {
        Button,
        Modal,
        NumberField,
        Slider,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import {
        measureDesignerImage,
        releaseDesignerMeasure,
        type CarriedMetadata,
        type MeasurePayload
    } from '#lib/services/tauri/index.js';
    import { logWarning } from '#lib/services/diagnostics.js';
    import { formatFileSize } from '#lib/utils.js';
    import type { PngBytes } from '#lib/types/designer.js';
    import { untrack } from 'svelte';
    import {
        EXPORT_FORMATS,
        defaultExportOptions,
        exportQuality,
        exportSize,
        usesQuality,
        type CompositeSnapshot,
        type ExportFormat,
        type ExportOptions
    } from './exportImage';

    interface Props {
        open?: boolean;
        width: number;
        height: number;
        /** Flattened document at the export size; the export is written from it. */
        getPng: (size: { width: number; height: number }) => Promise<PngBytes>;
        /** Document revision; a flatten of another revision describes a different document. */
        revision: number;
        /** Metadata carried into the export; the size estimate includes it. */
        metadata?: CarriedMetadata;
        /** Options the dialog opens with (an action step). */
        initial?: ExportOptions | null;
        /**
         * `snapshot` is the flatten used by the last measurement, if it has the same size; the
         * write reuses it until the document revision changes.
         */
        onexport: (
            options: ExportOptions,
            size: { width: number; height: number },
            snapshot: CompositeSnapshot | null
        ) => void;
    }

    let {
        open = $bindable(false),
        width,
        height,
        getPng,
        revision,
        metadata = {},
        initial = null,
        onexport
    }: Props = $props();

    const uid = $props.id();

    let options = $state<ExportOptions>(defaultExportOptions());
    let scaleInput = $state('100');
    let estimate = $state<{ bytes: number } | { failed: true } | null>(null);

    const scale = $derived(Number(scaleInput));
    const size = $derived(exportSize(width, height, { ...options, scale }));

    /**
     * Flatten for the last size; a quality or format change only re-encodes. Only one size is
     * kept to bound memory. Failures are not cached.
     */
    let lastPng: { key: string; snapshot: CompositeSnapshot } | null = null;
    let measureTimer: ReturnType<typeof setTimeout> | null = null;
    /** Sequence number of the latest measurement; stale responses are dropped. */
    let measureTicket = 0;
    /**
     * Measurement in flight. The next one waits, since the backend encoder cannot be cancelled.
     */
    let measuring: Promise<unknown> = Promise.resolve();
    /** Distinguishes the flattens of this opening from those of earlier ones in backend keys. */
    let opening = '';
    /** Key of the flatten the backend keeps decoded. Measuring it again sends no bytes. */
    let sentKey: string | null = null;

    const FORMAT_LABELS: Record<ExportFormat, string> = { png: 'PNG', jpg: 'JPEG', webp: 'WebP' };

    $effect(() => {
        if (!open) return;
        untrack(() => {
            if (initial) options = { ...initial };
            scaleInput = String(options.scale);
        });
        opening = crypto.randomUUID();
        return () => {
            lastPng = null;
            sentKey = null;
            if (measureTimer) clearTimeout(measureTimer);
            measureTicket += 1;
            // After the measurement in flight, which would otherwise keep its image again.
            measuring = measuring
                .then(() => releaseDesignerMeasure())
                .catch((error: unknown) => logWarning('Export measurement release failed', error));
        };
    });

    function snapshotKey(target: { width: number; height: number }, at: number): string {
        return `${at}:${target.width}x${target.height}`;
    }

    function pngFor(target: { width: number; height: number }, at: number): Promise<PngBytes> {
        const key = snapshotKey(target, at);
        if (lastPng?.key === key) return lastPng.snapshot.png;
        const png = getPng(target);
        const entry = { key, snapshot: { revision: at, png } };
        lastPng = entry;
        png.catch(() => {
            if (lastPng === entry) lastPng = null;
        });
        return png;
    }

    async function measure(
        target: { width: number; height: number },
        args: MeasurePayload
    ): Promise<number> {
        const at = untrack(() => revision);
        const key = `${opening}:${snapshotKey(target, at)}`;
        if (sentKey === key) {
            const bytes = await measureDesignerImage({ key, png: null }, args);
            if (bytes !== null) return bytes;
        }
        const bytes = await measureDesignerImage({ key, png: await pngFor(target, at) }, args);
        if (bytes === null) throw new Error('The backend did not measure the sent flatten');
        sentKey = key;
        return bytes;
    }

    /**
     * The backend measures the file size with the same encoder that writes it. Debounced by
     * 250 ms because the quality slider fires on every move.
     */
    $effect(() => {
        if (!open) return;
        const target = size;
        const format = options.format;
        const quality = exportQuality(options);
        const carried = metadata;
        if (measureTimer) clearTimeout(measureTimer);
        estimate = null;
        if (!target) return;
        const ticket = ++measureTicket;
        measureTimer = setTimeout(async () => {
            await measuring;
            if (ticket !== measureTicket) return;
            const run = (async () => {
                try {
                    const bytes = await measure(target, { format, quality, ...carried });
                    if (ticket === measureTicket) estimate = { bytes };
                } catch (error) {
                    logWarning('Export size estimate failed', error);
                    if (ticket === measureTicket) estimate = { failed: true };
                }
            })();
            measuring = run;
            await run;
        }, 250);
    });

    const estimateText = $derived(
        estimate === null
            ? $t('designer.export.measuring')
            : 'bytes' in estimate
              ? formatFileSize(estimate.bytes, $locale ?? undefined)
              : $t('designer.export.measureFailed')
    );

    function submit() {
        if (!size) return;
        options.scale = scale;
        const snapshot = lastPng?.key === snapshotKey(size, revision) ? lastPng.snapshot : null;
        onexport({ ...options }, size, snapshot);
        open = false;
    }
</script>

<Modal bind:open title={$t('designer.export.title')} icon="download">
    <div class="export-form">
        <div class="row">
            <span class="row-label">{$t('designer.export.format')}</span>
            <ToggleGroup
                value={options.format}
                onchange={(format) => (options.format = format)}
                label={$t('designer.export.format')}
            >
                {#each EXPORT_FORMATS as format (format)}
                    <ToggleOption value={format}>{FORMAT_LABELS[format]}</ToggleOption>
                {/each}
            </ToggleGroup>
        </div>

        {#if options.format === 'webp'}
            <label class="checkbox-row" for="{uid}-lossless">
                <input id="{uid}-lossless" type="checkbox" bind:checked={options.lossless} />
                <span>{$t('designer.export.lossless')}</span>
            </label>
        {/if}

        {#if usesQuality(options)}
            <Slider
                value={options.quality}
                min={1}
                max={100}
                label={$t('designer.export.quality')}
                showValue
                onchange={(value) => (options.quality = value)}
            />
        {/if}

        <NumberField
            label={$t('designer.export.scale')}
            value={scaleInput}
            min={1}
            onchange={(value) => (scaleInput = value)}
        />

        <dl class="summary">
            <dt>{$t('designer.export.size')}</dt>
            <dd>
                {size
                    ? $t('designer.export.pixels', {
                          values: { width: size.width, height: size.height }
                      })
                    : $t('designer.export.scaleInvalid')}
            </dd>
            <dt>{$t('designer.export.fileSize')}</dt>
            <dd aria-live="polite">{size ? estimateText : '—'}</dd>
        </dl>
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="saveAs" disabled={!size} onclick={submit}>
            {$t('designer.export.submit')}
        </Button>
    {/snippet}
</Modal>

<style>
    .export-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 340px;
    }

    .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
    }

    .row-label {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .checkbox-row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        color: var(--text-primary);
        cursor: pointer;
    }

    .summary {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: var(--space-2xs) var(--space-md);
        margin: 0;
        font-size: var(--font-sm);
    }

    .summary dt {
        color: var(--text-secondary);
    }

    .summary dd {
        margin: 0;
        color: var(--text-primary);
        font-variant-numeric: tabular-nums;
    }
</style>
