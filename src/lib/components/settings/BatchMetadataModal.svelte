<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Modal, Button, TagInput } from '#lib/components/ui/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { getMetadataBatch, updateMetadata } from '#lib/services/tauri/index.js';
    import { nextBatchId } from '#lib/services/batch-cancel.js';
    import { rankKeywords } from '#lib/services/keyword-dictionary.js';
    import { logError } from '#lib/services/diagnostics.js';
    import BatchFailures from './BatchFailures.svelte';
    import MetadataTextField from './MetadataTextField.svelte';
    import { announceBatchResult, createBatchEditRun } from './batchEditRun.svelte';
    import {
        TEXT_FIELDS,
        buildPatch,
        summarize,
        type BatchSummary,
        type ListField,
        type ListState,
        type TextField
    } from './batchMetadata';

    interface Props {
        open?: boolean;
        selectedPaths: string[];
        onComplete?: () => void;
    }

    let { open = $bindable(false), selectedPaths, onComplete }: Props = $props();

    const edit = createBatchEditRun();

    function emptyText(): Record<TextField, string> {
        return Object.fromEntries(TEXT_FIELDS.map((field) => [field, ''])) as Record<
            TextField,
            string
        >;
    }

    let summary = $state<BatchSummary | null>(null);
    let text = $state(emptyText());
    let lists = $state<Record<ListField, ListState>>({
        creators: { all: [], partial: [] },
        keywords: { all: [], partial: [] }
    });

    let ranked = $derived(
        rankKeywords(settingsStore.state.keywordDictionary, Math.floor(Date.now() / 1000))
    );

    /** Token instead of cancelling the read: a stale response must not fill the new form. */
    let loadToken = 0;

    async function load(paths: string[]) {
        const token = ++loadToken;
        summary = null;
        try {
            const files = await getMetadataBatch(nextBatchId(), paths);
            if (token !== loadToken) return;
            const next = summarize(files);
            summary = next;
            text = Object.fromEntries(
                TEXT_FIELDS.map((field) => [field, next.text[field].value])
            ) as Record<TextField, string>;
            lists = $state.snapshot(next.lists);
        } catch (e) {
            if (token !== loadToken) return;
            logError('Failed to read batch metadata', e);
            toast.error($t('metadata.saveFailed'));
            open = false;
        }
    }

    /**
     * Failures persist while the window is open. It reopens with them after a write and rereads
     * the captions, some of which are already new.
     */
    $effect(() => {
        if (!open) {
            edit.clearFailures();
            return;
        }
        void load(selectedPaths);
    });

    async function save() {
        if (!summary || edit.running) return;
        const patch = buildPatch(summary, $state.snapshot(text), $state.snapshot(lists));
        if (Object.keys(patch).length === 0) {
            toast.info($t('batch.nothingChanged'));
            open = false;
            return;
        }

        open = false;
        const result = await edit.run(selectedPaths, (requestId, chunk) =>
            updateMetadata(requestId, chunk, patch)
        );
        const updated = announceBatchResult(result);
        if (updated > 0 && patch.keywords) settingsStore.rememberKeywords(patch.keywords.add);
        onComplete?.();
        if (result.failures.length > 0) open = true;
    }
</script>

<Modal
    bind:open
    title={$t('batch.metadata')}
    icon="edit"
    busy={summary === null}
    busyLabel={summary === null ? $t('batch.metadataLoading') : undefined}
>
    <div class="batch-metadata">
        <p class="batch-info">
            {selectedPaths.length}
            {$t('status.images', { values: { count: selectedPaths.length } })}
        </p>

        {#if summary}
            {#each TEXT_FIELDS as field (field)}
                <MetadataTextField
                    {field}
                    placeholder={summary.text[field].mixed ? $t('batch.mixed') : ''}
                    bind:value={text[field]}
                />
            {/each}

            <TagInput
                value={lists.creators.all}
                partial={lists.creators.partial}
                label={$t('metadata.creators')}
                placeholder={$t('metadata.tagHint')}
                promoteLabel={$t('batch.makeCommon')}
                onchange={(all, partial) => (lists.creators = { all, partial })}
            />
            <TagInput
                value={lists.keywords.all}
                partial={lists.keywords.partial}
                suggestions={ranked}
                label={$t('metadata.keywords')}
                placeholder={$t('metadata.tagHint')}
                promoteLabel={$t('batch.makeCommon')}
                onchange={(all, partial) => (lists.keywords = { all, partial })}
            />
            {#if lists.creators.partial.length > 0 || lists.keywords.partial.length > 0}
                <p class="hint">{$t('batch.partialHint')}</p>
            {/if}
        {/if}

        <BatchFailures failures={edit.failures} />
    </div>

    {#snippet footer()}
        <Button variant="secondary" icon="close" onclick={() => (open = false)}>
            {$t('common.cancel')}
        </Button>
        <Button
            variant="primary"
            icon="save"
            onclick={save}
            disabled={edit.running || summary === null}
        >
            {$t('metadata.save')}
        </Button>
    {/snippet}
</Modal>

<style>
    .batch-metadata {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        min-width: 420px;
    }

    .batch-info {
        margin: 0 0 var(--space-sm);
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    .hint {
        margin: 0;
        font-size: var(--font-2xs);
        color: var(--text-muted);
    }
</style>
