<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Modal, Button } from '#lib/components/ui/index.js';
    import {
        batchRename,
        type BatchRenameEntry,
        type FileRevision
    } from '#lib/services/tauri/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { fileNameOf, pathKey, withFileName } from '#lib/paths.js';
    import { SvelteSet } from 'svelte/reactivity';

    interface Props {
        open?: boolean;
        selectedPaths: string[];
        onComplete?: () => void;
    }

    let { open = $bindable(false), selectedPaths, onComplete }: Props = $props();

    /** Label keys are spelled out literally so the unused i18n key check sees them. */
    const TAGS = [
        { tag: '{name}', label: 'batch.tagName' },
        { tag: '{num}', label: 'batch.tagNum' },
        { tag: '{ext}', label: 'batch.tagExt' },
        { tag: '{date}', label: 'batch.tagDate' }
    ] as const;

    let pattern = $state('{name}_{num}.{ext}');
    let patternInput: HTMLInputElement | undefined = $state();
    let startCounter = $state(1);
    let counterPadding = $state(3);
    let loading = $state(false);
    let lastResults = $state<{ oldPath: string; newPath: string; revision: FileRevision }[]>([]);

    function buildNewName(
        filePath: string,
        index: number,
        pat: string,
        start: number,
        padding: number
    ): string {
        const fileName = fileNameOf(filePath);
        const dotIdx = fileName.lastIndexOf('.');
        const name = dotIdx > 0 ? fileName.substring(0, dotIdx) : fileName;
        const ext = dotIdx > 0 ? fileName.substring(dotIdx + 1) : '';

        const safeStart = Number.isFinite(start) ? start : 0;
        const safePad = Number.isFinite(padding) && padding >= 1 ? padding : 1;
        const num = String(safeStart + index).padStart(safePad, '0');
        const now = new Date();
        const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

        const values: Record<string, string> = { name, ext, num, date };
        // A callback keeps `$&` and tags inside the file name literal.
        return pat.replace(/\{(name|ext|num|date)\}/g, (_tag, key: string) => values[key]);
    }

    let countersValid = $derived(
        Number.isFinite(startCounter) && Number.isFinite(counterPadding) && counterPadding >= 1
    );

    let hasCollisions = $derived.by(() => {
        const seen = new SvelteSet<string>();
        for (let i = 0; i < selectedPaths.length; i++) {
            const nn = buildNewName(selectedPaths[i], i, pattern, startCounter, counterPadding);
            const tp = pathKey(withFileName(selectedPaths[i], nn));
            if (seen.has(tp)) return true;
            seen.add(tp);
        }
        return false;
    });

    let previewItems = $derived.by(() => {
        return selectedPaths.slice(0, 10).map((p, i) => ({
            original: fileNameOf(p),
            renamed: buildNewName(p, i, pattern, startCounter, counterPadding)
        }));
    });

    /** Inserts the tag over the selection, or at the end without focus; the caret follows it. */
    function insertTag(tag: string) {
        const input = patternInput;
        const start = input?.selectionStart ?? pattern.length;
        const end = input?.selectionEnd ?? start;
        pattern = pattern.slice(0, start) + tag + pattern.slice(end);
        const caret = start + tag.length;
        requestAnimationFrame(() => {
            input?.focus();
            input?.setSelectionRange(caret, caret);
        });
    }

    async function handleRename() {
        if (!countersValid || hasCollisions) return;
        loading = true;
        lastResults = [];
        let successCount = 0;
        let failCount = 0;

        const entries: BatchRenameEntry[] = selectedPaths.map((p, i) => ({
            path: p,
            new_name: buildNewName(p, i, pattern, startCounter, counterPadding)
        }));

        const results = await batchRename(entries);

        for (const r of results) {
            if (r.success) {
                successCount++;
                if (r.revision) {
                    lastResults.push({
                        oldPath: r.old_path,
                        newPath: r.new_path,
                        revision: r.revision
                    });
                }
            } else {
                failCount++;
            }
        }
        if (lastResults.length < successCount) lastResults = [];

        loading = false;

        if (successCount > 0) {
            toast.success($t('batch.renameComplete', { values: { count: successCount } }));
        }
        if (failCount > 0) {
            toast.error($t('batch.renameFailed', { values: { count: failCount } }));
        }
        onComplete?.();

        if (lastResults.length === 0) open = false;
    }

    /**
     * Sends the inverse permutation as one batch: a swap of names cannot be undone file by file,
     * since every old name is taken. A failed undo keeps the results for another attempt.
     */
    async function handleUndo() {
        if (lastResults.length === 0) return;
        const entries: BatchRenameEntry[] = lastResults.map(({ oldPath, newPath, revision }) => ({
            path: newPath,
            new_name: fileNameOf(oldPath),
            expected: revision
        }));
        loading = true;
        let results;
        try {
            results = await batchRename(entries);
        } finally {
            loading = false;
        }

        const failure = results.find((r) => !r.success);
        if (failure) {
            console.error('Batch rename undo failed:', failure.error);
            toast.error($t('batch.renameFailed', { values: { count: entries.length } }));
            return;
        }
        lastResults = [];
        toast.success($t('batch.renameComplete', { values: { count: entries.length } }));
        onComplete?.();
    }
</script>

<Modal
    bind:open
    title={$t('batch.renameTitle')}
    icon="rename"
    busy={loading}
    busyLabel={$t('batch.renamingBusy')}
>
    <div class="batch-rename">
        <p class="batch-info">
            {selectedPaths.length}
            {$t('status.images', { values: { count: selectedPaths.length } })}
        </p>

        <div class="field">
            <label class="modal-caption" for="rename-pattern">{$t('batch.pattern')}</label>
            <input
                type="text"
                id="rename-pattern"
                bind:this={patternInput}
                bind:value={pattern}
                spellcheck="false"
                class="text-input modal-underline"
            />
            <div class="tag-legend">
                {#each TAGS as { tag, label } (tag)}
                    <button
                        type="button"
                        class="tag-chip"
                        title={$t('batch.insertTag')}
                        onclick={() => insertTag(tag)}
                    >
                        {tag}
                    </button>
                    <span class="tag-label">{$t(label)}</span>
                {/each}
            </div>
        </div>

        <div class="field-row">
            <div class="field">
                <label class="modal-caption" for="start-counter">{$t('batch.startCounter')}</label>
                <input
                    type="number"
                    id="start-counter"
                    bind:value={startCounter}
                    min="0"
                    class="number-input modal-underline"
                />
            </div>
            <div class="field">
                <label class="modal-caption" for="counter-padding">
                    {$t('batch.counterPadding')}
                </label>
                <input
                    type="number"
                    id="counter-padding"
                    bind:value={counterPadding}
                    min="1"
                    max="10"
                    class="number-input modal-underline"
                />
            </div>
        </div>

        <div class="preview-section">
            <span class="modal-caption preview-label">{$t('batch.preview')}</span>
            <div class="preview-list">
                {#each previewItems as item (item.original)}
                    <div class="preview-item">
                        <span class="preview-old">{item.original}</span>
                        <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                        >
                            <path d="M5 12h14M12 5l7 7-7 7" />
                        </svg>
                        <span class="preview-new">{item.renamed}</span>
                    </div>
                {/each}
                {#if selectedPaths.length > 10}
                    <p class="preview-more">... +{selectedPaths.length - 10}</p>
                {/if}
            </div>
        </div>

        {#if !countersValid}
            <p class="rename-warning">{$t('batch.invalidCounter')}</p>
        {:else if hasCollisions}
            <p class="rename-warning">{$t('batch.nameCollision')}</p>
        {/if}
    </div>

    {#snippet footer()}
        {#if lastResults.length > 0}
            <Button variant="secondary" icon="undo" onclick={handleUndo}>
                {$t('batch.undoRename')}
            </Button>
        {/if}
        <Button variant="secondary" disabled={loading} onclick={() => (open = false)} icon="close">
            {lastResults.length > 0 ? $t('common.close') : $t('common.cancel')}
        </Button>
        <Button
            variant="primary"
            onclick={handleRename}
            icon="rename"
            disabled={loading || !pattern || !countersValid || hasCollisions}
        >
            {$t('batch.rename')}
        </Button>
    {/snippet}
</Modal>

<style>
    .batch-rename {
        min-width: 450px;
    }

    .batch-info {
        margin: 0 0 var(--space-lg);
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    .field {
        margin-bottom: var(--space-lg);
    }

    .field .modal-caption {
        display: block;
        margin-bottom: var(--space-xs);
    }

    .tag-legend {
        display: grid;
        grid-template-columns: auto 1fr auto 1fr;
        align-items: center;
        gap: var(--space-xs) var(--space-sm);
        margin-top: var(--space-sm);
    }

    .tag-chip {
        justify-self: start;
        padding: 1px var(--space-xs);
        border: none;
        border-radius: var(--radius-sm);
        background: var(--modal-well);
        color: var(--text-primary);
        font-family: monospace;
        font-size: var(--font-sm);
        cursor: pointer;
        transition: background-color var(--duration-base);
    }

    .tag-chip:hover {
        background: var(--modal-well-hover);
    }

    .tag-label {
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .field-row {
        display: flex;
        gap: var(--space-lg);
    }

    .field-row .field {
        flex: 1;
    }

    .text-input,
    .number-input {
        width: 100%;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--text-primary);
        font-size: var(--font-lg);
        box-sizing: border-box;
        outline: none;
    }

    .text-input {
        font-family: monospace;
    }

    .number-input {
        text-align: center;
    }

    .preview-section {
        margin-top: var(--space-sm);
    }

    .preview-label {
        display: block;
        margin-bottom: var(--space-xs);
    }

    .preview-list {
        background: var(--modal-sunken);
        border-radius: var(--radius-md);
        padding: var(--space-sm);
        max-height: 200px;
        overflow-y: auto;
    }

    .preview-item {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-2xs) var(--space-xs);
        font-size: var(--font-sm);
    }

    .preview-old {
        color: var(--text-secondary);
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .preview-new {
        color: var(--accent);
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .preview-item svg {
        flex-shrink: 0;
        opacity: 0.4;
    }

    .preview-more {
        margin: var(--space-2xs) 0 0;
        font-size: var(--font-xs);
        color: var(--text-muted);
        text-align: center;
    }

    .rename-warning {
        margin: var(--space-md) 0 0;
        padding: var(--space-sm) var(--space-sm);
        font-size: var(--font-sm);
        color: var(--warning);
        background: color-mix(in srgb, var(--warning) 10%, transparent);
        border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
        border-radius: var(--radius-md);
    }
</style>
