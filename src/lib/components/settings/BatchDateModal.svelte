<script lang="ts">
    import { t, locale } from '#lib/i18n/index.js';
    import {
        Modal,
        Button,
        NumberField,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import {
        previewDateTaken,
        updateDateTaken,
        type DateChange,
        type DatePreview
    } from '#lib/services/tauri/index.js';
    import { logError } from '#lib/services/diagnostics.js';
    import BatchFailures from './BatchFailures.svelte';
    import { announceBatchResult, createBatchEditRun } from './batchEditRun.svelte';
    import { formatExifDate, inputToExif, shiftSeconds } from './batchDate';

    interface Props {
        open?: boolean;
        selectedPaths: string[];
        onComplete?: () => void;
    }

    let { open = $bindable(false), selectedPaths, onComplete }: Props = $props();

    const uid = $props.id();
    const edit = createBatchEditRun();

    type Mode = DateChange['mode'];

    let mode = $state<Mode>('shift');
    let value = $state('');
    let later = $state(true);
    let days = $state('');
    let hours = $state('');
    let minutes = $state('');
    let seconds = $state('');
    let preview = $state<DatePreview | null>(null);

    /** Rule built from the window fields; `null` if there is nothing to apply. */
    let change = $derived.by((): DateChange | null => {
        if (mode === 'fromModified') return { mode };
        if (mode === 'set') {
            const exif = inputToExif(value);
            return exif ? { mode, value: exif } : null;
        }
        const total = shiftSeconds({ later, days, hours, minutes, seconds });
        return total ? { mode, seconds: total } : null;
    });

    /** Failures persist while the window is open; the window reopens with them after a write. */
    $effect(() => {
        if (!open) edit.clearFailures();
    });

    /** Drops a preview response for fields that have since changed. */
    let previewToken = 0;
    $effect(() => {
        const first = selectedPaths[0];
        const rule = change;
        const token = ++previewToken;
        if (!open || !first || !rule) {
            preview = null;
            return;
        }
        previewDateTaken(first, rule)
            .then((result) => {
                if (token === previewToken) preview = result;
            })
            .catch((e) => logError('Failed to preview date taken', e));
    });

    function display(text: string | null): string {
        return text ? formatExifDate(text, $locale ?? undefined) : $t('batch.dateNone');
    }

    async function apply() {
        const rule = change;
        if (!rule || edit.running) return;

        open = false;
        const result = await edit.run(selectedPaths, (requestId, chunk) =>
            updateDateTaken(requestId, chunk, rule)
        );
        announceBatchResult(result);
        onComplete?.();
        if (result.failures.length > 0) open = true;
    }
</script>

<Modal bind:open title={$t('batch.date')} icon="clock">
    <div class="batch-date">
        <p class="batch-info">
            {selectedPaths.length}
            {$t('status.images', { values: { count: selectedPaths.length } })}
        </p>

        <ToggleGroup value={mode} onchange={(next) => (mode = next)} label={$t('batch.date')}>
            <ToggleOption value="set">{$t('batch.dateSet')}</ToggleOption>
            <ToggleOption value="shift">{$t('batch.dateShift')}</ToggleOption>
            <ToggleOption value="fromModified">{$t('batch.dateFromModified')}</ToggleOption>
        </ToggleGroup>

        {#if mode === 'set'}
            <label class="field" for="{uid}-value">
                <span class="modal-caption">{$t('exifEditor.dateTaken')}</span>
                <input
                    id="{uid}-value"
                    class="field-input modal-underline"
                    type="datetime-local"
                    step="1"
                    bind:value
                />
            </label>
        {:else if mode === 'shift'}
            <ToggleGroup
                value={later}
                onchange={(next) => (later = next)}
                label={$t('batch.dateShift')}
            >
                <ToggleOption value={true}>{$t('batch.shiftLater')}</ToggleOption>
                <ToggleOption value={false}>{$t('batch.shiftEarlier')}</ToggleOption>
            </ToggleGroup>
            <NumberField
                label={$t('batch.shiftDays')}
                value={days}
                min={0}
                onchange={(next) => (days = next)}
            />
            <NumberField
                label={$t('batch.shiftHours')}
                value={hours}
                min={0}
                onchange={(next) => (hours = next)}
            />
            <NumberField
                label={$t('batch.shiftMinutes')}
                value={minutes}
                min={0}
                onchange={(next) => (minutes = next)}
            />
            <NumberField
                label={$t('batch.shiftSeconds')}
                value={seconds}
                min={0}
                onchange={(next) => (seconds = next)}
            />
        {:else}
            <p class="hint">{$t('batch.dateFromModifiedHint')}</p>
        {/if}

        {#if preview}
            <p class="preview">
                <span class="preview-label">{$t('batch.datePreview')}:</span>
                {display(preview.before)} → {display(preview.after)}
            </p>
        {/if}
        <p class="hint">{$t('batch.dateFieldsNote')}</p>

        <BatchFailures failures={edit.failures} />
    </div>

    {#snippet footer()}
        <Button variant="secondary" icon="close" onclick={() => (open = false)}>
            {$t('common.cancel')}
        </Button>
        <Button
            variant="primary"
            icon="clock"
            onclick={apply}
            disabled={edit.running || change === null}
        >
            {$t('batch.dateApply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .batch-date {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        min-width: 400px;
    }

    .batch-info {
        margin: 0;
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    .field {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .field-input {
        padding: var(--space-2xs) 0;
        color: var(--text-primary);
        font-size: var(--font-lg);
        font-family: inherit;
        font-variant-numeric: tabular-nums;
    }

    .preview {
        margin: 0;
        color: var(--text-primary);
        font-size: var(--font-md);
    }

    .preview-label {
        color: var(--text-secondary);
    }

    .hint {
        margin: 0;
        font-size: var(--font-xs);
        color: var(--text-muted);
    }
</style>
