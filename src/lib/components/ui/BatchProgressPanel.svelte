<script lang="ts">
    import { onDestroy } from 'svelte';
    import { fade } from 'svelte/transition';
    import { motionDuration } from '#lib/motion.js';
    import { t } from '#lib/i18n/index.js';
    import { activeRuns } from '#lib/services/batch-run.svelte.js';
    import { createDelayedReveal } from '#lib/stores/delayedReveal.svelte.js';
    import CloseButton from './CloseButton.svelte';
    import ProgressBar from './ProgressBar.svelte';

    const uid = $props.id();

    const reveal = createDelayedReveal();
    $effect(() => reveal.set(activeRuns.list.length > 0));
    onDestroy(() => reveal.dispose());
</script>

{#if reveal.visible && activeRuns.list.length > 0}
    <div
        class="batch-progress-panel floating-surface"
        transition:fade={{ duration: motionDuration(150) }}
    >
        {#each activeRuns.list as run, index (run)}
            <div class="run" role="status" aria-live="polite">
                <div class="run-row">
                    <span class="run-label" id="{uid}-{index}">{run.label}</span>
                    <span class="run-count">{run.progress} / {run.total}</span>
                    {#if run.failed > 0}
                        <span class="run-failed">{run.failed} ✗</span>
                    {/if}
                    <CloseButton
                        size={24}
                        title={$t('common.cancel')}
                        disabled={run.cancelled}
                        onclick={() => run.cancel()}
                    />
                </div>
                <ProgressBar value={run.progress} max={run.total} labelledby="{uid}-{index}" />
            </div>
        {/each}
    </div>
{/if}

<style>
    /* Width leaves room for the gallery selection blocks on both sides at the same height; above
       1000 px the right-hand action row is wider than the left counter. */
    .batch-progress-panel {
        position: fixed;
        left: 50%;
        bottom: calc(var(--chrome-bar-height) + var(--space-md));
        transform: translateX(-50%);
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        width: max-content;
        min-width: 220px;
        max-width: min(420px, calc(100vw - 440px));
        padding: var(--space-sm) var(--space-md);
        z-index: var(--z-floating);
    }

    @media (min-width: 1001px) {
        .batch-progress-panel {
            max-width: min(420px, calc(100vw - 740px));
        }
    }

    .run {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .run-row {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .run-label {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--font-md);
    }

    .run-count,
    .run-failed {
        flex-shrink: 0;
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        color: var(--fullscreen-text-muted);
    }

    .run-failed {
        color: var(--danger);
    }

    .run-row :global(.close-button) {
        color: var(--fullscreen-text-muted);
    }

    .run-row :global(.close-button:hover:not(:disabled)) {
        background: transparent;
        color: var(--fullscreen-text);
    }
</style>
