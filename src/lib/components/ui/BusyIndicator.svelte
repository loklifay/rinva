<script lang="ts">
    import { onDestroy } from 'svelte';
    import { fade } from 'svelte/transition';
    import { motionDuration } from '#lib/motion.js';
    import { t } from '#lib/i18n/index.js';
    import { createDelayedReveal } from '#lib/stores/delayedReveal.svelte.js';

    interface Props {
        label?: string;
        done?: number;
        total?: number;
    }

    let { label, done, total }: Props = $props();

    const percent = $derived(
        total && total > 0 ? Math.min(100, Math.round(((done ?? 0) / total) * 100)) : null
    );

    /** The badge blocks nothing, so it is absent until the delay passes. */
    const reveal = createDelayedReveal();
    reveal.set(true);
    onDestroy(() => reveal.dispose());
</script>

{#if reveal.visible}
    <div
        class="busy-indicator floating-surface"
        role="status"
        aria-live="polite"
        aria-label={label ?? $t('app.loading')}
        transition:fade={{ duration: motionDuration(150) }}
    >
        <div class="busy-row">
            <div class="busy-spinner"></div>
            {#if label}
                <span class="busy-label">{label}</span>
            {/if}
            {#if percent !== null}
                <span class="busy-count">{done ?? 0} / {total}</span>
            {/if}
        </div>
        {#if percent !== null}
            <div class="busy-bar">
                <div class="busy-bar-fill" style:width="{percent}%"></div>
            </div>
        {/if}
    </div>
{/if}

<style>
    .busy-indicator {
        position: fixed;
        bottom: calc(var(--chrome-bar-height) + var(--space-md));
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
        min-width: 180px;
        max-width: min(420px, 80vw);
        padding: var(--space-sm) var(--space-md);
        z-index: var(--z-floating);
    }

    .busy-row {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: var(--space-sm);
    }

    .busy-spinner {
        width: 18px;
        height: 18px;
        flex-shrink: 0;
        border: 2px solid var(--fullscreen-panel-border);
        border-top-color: var(--fullscreen-text);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.6s linear infinite;
    }

    .busy-label {
        font-size: var(--font-md);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .busy-count {
        color: var(--fullscreen-text-muted);
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        flex-shrink: 0;
    }

    .busy-bar {
        height: 4px;
        border-radius: var(--radius-xs);
        background: var(--fullscreen-panel-border);
        overflow: hidden;
    }

    .busy-bar-fill {
        height: 100%;
        background: var(--accent);
        transition: width var(--duration-base);
    }
</style>
