<script lang="ts">
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { formatFileSize } from '#lib/utils.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { HistoryEntry, HistorySnapshot, HistorySource } from '#lib/types/designer.js';
    import { handleRenameKey } from './designerKeys';
    import { historyIcon } from './history/historyIcons';

    interface Props {
        onJumpTo?: (index: number) => void;
        onNewSnapshot?: () => void;
        onRestore?: (snapshot: HistorySnapshot) => void;
        embedded?: boolean;
    }

    let { onJumpTo, onNewSnapshot, onRestore, embedded = false }: Props = $props();

    const history = $derived(designerStore.state.history);
    const historyIndex = $derived(designerStore.state.historyIndex);
    const snapshots = $derived(designerStore.state.historySnapshots);
    const source = $derived(designerStore.state.historySource);
    const memory = $derived(
        formatFileSize(designerStore.state.historyMemoryBytes, $locale ?? undefined)
    );

    let listEl: HTMLDivElement | undefined = $state();
    let renaming = $state<string | null>(null);
    let renamedName = $state('');

    $effect(() => {
        const index = historyIndex;
        const list = listEl;
        if (!list) return;
        const current = list.querySelectorAll('.history-entry')[index];
        if (current instanceof HTMLElement) {
            current.scrollIntoView({ block: 'nearest' });
        }
    });

    function handleJump(index: number) {
        if (index === historyIndex) return;
        onJumpTo?.(index);
    }

    function describe(entry: HistoryEntry): string {
        return $t(`designer.history.actions.${entry.action.key}`, {
            values: entry.action.values
        });
    }

    function formatTime(ts: number): string {
        const d = new Date(ts);
        return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}:${d.getSeconds().toString().padStart(2, '0')}`;
    }

    /** Without a chosen source the brush uses the first step: the document as opened. */
    function isSource(candidate: HistorySource, index = -1): boolean {
        if (!source) return candidate.kind === 'step' && index === 0;
        return candidate.kind === 'step'
            ? source.kind === 'step' && source.entryId === candidate.entryId
            : source.kind === 'snapshot' && source.snapshotId === candidate.snapshotId;
    }

    function startRename(snapshot: HistorySnapshot) {
        renaming = snapshot.id;
        renamedName = snapshot.name;
    }

    function finishRename() {
        const name = renamedName.trim();
        if (renaming && name) designerStore.renameHistorySnapshot(renaming, name);
        renaming = null;
    }

    function handleRenameKeydown(event: KeyboardEvent) {
        handleRenameKey(event, { commit: finishRename, cancel: () => (renaming = null) });
    }

    function handleSnapshotKeydown(event: KeyboardEvent, snapshot: HistorySnapshot) {
        if (event.key !== 'F2') return;
        event.preventDefault();
        startRename(snapshot);
    }
</script>

{#snippet sourceToggle(candidate: HistorySource, label: string, index: number)}
    {@const active = isSource(candidate, index)}
    <button
        class="source-toggle"
        class:active
        aria-pressed={active}
        aria-label={$t('designer.history.source', { values: { name: label } })}
        title={$t('designer.history.setSource')}
        onclick={() => designerStore.setHistorySource(candidate)}
    >
        <Icon name="toolHistoryBrush" size={12} strokeWidth={1.5} />
    </button>
{/snippet}

<div class="history-panel" class:embedded>
    <div class="history-info-bar">
        <span class="header-title">{$t('designer.history.title')}</span>
        <span class="header-info">{history.length} · {memory}</span>
        <IconButton
            size={22}
            title={$t('designer.history.newSnapshot')}
            disabled={history.length === 0}
            onclick={() => onNewSnapshot?.()}
        >
            <Icon name="snapshot" size={13} strokeWidth={1.5} />
        </IconButton>
    </div>
    <div class="history-list" bind:this={listEl}>
        {#each snapshots as snapshot (snapshot.id)}
            <div class="history-row snapshot-row">
                {@render sourceToggle(
                    { kind: 'snapshot', snapshotId: snapshot.id },
                    snapshot.name,
                    -1
                )}
                {#if renaming === snapshot.id}
                    <!-- Shown only on an explicit rename command. -->
                    <!-- svelte-ignore a11y_autofocus -->
                    <input
                        class="rename-input underline-field"
                        type="text"
                        aria-label={$t('designer.history.snapshotNameField')}
                        bind:value={renamedName}
                        onblur={finishRename}
                        onkeydown={handleRenameKeydown}
                        autofocus
                    />
                {:else}
                    <button
                        class="history-entry snapshot-entry"
                        title={formatTime(snapshot.timestamp)}
                        data-designer-keys="F2"
                        onclick={() => onRestore?.(snapshot)}
                        ondblclick={() => startRename(snapshot)}
                        onkeydown={(event) => handleSnapshotKeydown(event, snapshot)}
                    >
                        <Icon name="snapshot" size={12} strokeWidth={1.5} />
                        <span class="entry-desc">{snapshot.name}</span>
                    </button>
                    <IconButton
                        size={20}
                        title={$t('designer.history.renameSnapshot')}
                        onclick={() => startRename(snapshot)}
                    >
                        <Icon name="rename" size={11} />
                    </IconButton>
                    <IconButton
                        size={20}
                        title={$t('designer.history.deleteSnapshot')}
                        onclick={() => designerStore.removeHistorySnapshot(snapshot.id)}
                    >
                        <Icon name="delete" size={11} />
                    </IconButton>
                {/if}
            </div>
        {/each}
        {#each history as entry, i (entry.id)}
            {@const icon = historyIcon(entry.action.key)}
            <div class="history-row" class:future={i > historyIndex}>
                {@render sourceToggle({ kind: 'step', entryId: entry.id }, describe(entry), i)}
                <button
                    class="history-entry"
                    class:current={i === historyIndex}
                    aria-current={i === historyIndex ? 'step' : undefined}
                    onclick={() => handleJump(i)}
                    title={formatTime(entry.timestamp)}
                >
                    <span class="entry-index">{i + 1}</span>
                    <span class="entry-icon">
                        {#if icon}<Icon name={icon} size={12} strokeWidth={1.5} />{/if}
                    </span>
                    <span class="entry-desc">{describe(entry)}</span>
                    {#if i === historyIndex}
                        <span class="current-marker" aria-hidden="true">▶</span>
                    {/if}
                </button>
            </div>
        {/each}
    </div>
</div>

<style>
    .history-panel {
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(12px);
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: var(--radius-lg);
        overflow: hidden;
    }

    .history-panel.embedded {
        background: transparent;
        backdrop-filter: none;
        border: none;
        border-radius: 0;
        display: flex;
        flex-direction: column;
    }

    .history-info-bar {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-xs) var(--space-md);
        border-bottom: 1px solid var(--on-dark-border-soft);
        color: var(--fullscreen-text);
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
    }

    .header-title {
        flex: 1;
        text-align: left;
    }

    .header-info {
        font-size: var(--font-xs);
        color: var(--fullscreen-text-muted);
        font-family: monospace;
    }

    .history-panel :global(.chevron) {
        color: var(--fullscreen-text-muted);
        transition: transform var(--duration-slow);
    }

    .history-panel :global(.chevron.expanded) {
        transform: rotate(180deg);
    }

    .history-list {
        max-height: 200px;
        overflow-y: auto;
        border-top: 1px solid var(--fullscreen-panel-border);
    }

    .history-row {
        display: flex;
        align-items: center;
        padding-left: var(--space-2xs);
        transition: opacity var(--duration-fast);
    }

    .history-row.future {
        opacity: 0.4;
    }

    .snapshot-row {
        border-bottom: 1px solid var(--on-dark-border-soft);
    }

    .source-toggle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        width: 20px;
        height: 20px;
        padding: 0;
        background: transparent;
        border: none;
        border-radius: var(--radius-sm);
        color: var(--fullscreen-text-muted);
        opacity: 0.25;
        cursor: pointer;
    }

    .source-toggle:hover {
        opacity: 0.7;
    }

    .source-toggle.active {
        opacity: 1;
        color: var(--fullscreen-text);
    }

    .history-entry {
        display: flex;
        align-items: center;
        flex: 1;
        min-width: 0;
        gap: var(--space-xs);
        padding: var(--space-2xs) var(--space-md) var(--space-2xs) var(--space-2xs);
        background: transparent;
        border: none;
        color: var(--fullscreen-text-muted);
        font-size: var(--font-sm);
        cursor: pointer;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast);
        text-align: left;
    }

    .history-entry:hover {
        background: var(--on-dark-fill);
    }

    .history-entry.current {
        background: var(--on-dark-fill-hover);
        color: var(--fullscreen-text);
    }

    .snapshot-entry {
        color: var(--fullscreen-text);
    }

    .entry-index {
        min-width: 20px;
        font-family: monospace;
        font-size: var(--font-xs);
        color: var(--fullscreen-text-muted);
    }

    .entry-icon {
        display: flex;
        width: 12px;
        flex-shrink: 0;
    }

    .entry-desc {
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .current-marker {
        font-size: var(--font-2xs);
        color: var(--on-dark-secondary);
    }

    .rename-input {
        flex: 1;
        min-width: 0;
        margin: var(--space-3xs) var(--space-xs);
        padding: var(--space-3xs) var(--space-2xs);
        font-size: var(--font-sm);
        color: var(--on-dark);
    }
</style>
