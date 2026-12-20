<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { marksStore } from '#lib/stores/marks.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { MARK_LABELS, type MarkLabel } from '#lib/services/tauri/index.js';

    interface Props {
        path: string;
        readOnly?: boolean;
    }

    let { path, readOnly = false }: Props = $props();

    let marks = $derived(marksStore.of(path));
    let showRatings = $derived(settingsStore.state.behavior.showRatings);
    let showLabels = $derived(settingsStore.state.behavior.showLabels);

    const RATINGS = [1, 2, 3, 4, 5];
</script>

{#if showRatings || showLabels}
    <div class="marks-bar">
        {#if showRatings}
            <div class="stars" role="radiogroup" aria-label={$t('marks.rating')}>
                {#each RATINGS as star (star)}
                    <button
                        type="button"
                        class="star"
                        class:filled={star <= marks.rating}
                        role="radio"
                        aria-checked={star === marks.rating}
                        aria-label={$t('marks.ratingValue', { values: { count: star } })}
                        title={$t('marks.ratingValue', { values: { count: star } })}
                        disabled={readOnly}
                        onclick={() => marksStore.setRating(path, star)}
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                            <path
                                d="M12 2.5l2.9 5.9 6.6.9-4.8 4.6 1.2 6.5L12 17.3 6.1 20.4l1.2-6.5L2.5 9.3l6.6-.9z"
                            />
                        </svg>
                    </button>
                {/each}
            </div>
        {/if}

        {#if showLabels}
            <div class="labels" role="radiogroup" aria-label={$t('marks.label')}>
                {#each MARK_LABELS as label (label)}
                    <button
                        type="button"
                        class="label {label.toLowerCase()}"
                        class:selected={marks.label === label}
                        role="radio"
                        aria-checked={marks.label === label}
                        aria-label={$t(`marks.labels.${label.toLowerCase()}`)}
                        title={$t(`marks.labels.${label.toLowerCase()}`)}
                        disabled={readOnly}
                        onclick={() => marksStore.setLabel(path, label as MarkLabel)}
                    ></button>
                {/each}
            </div>
        {/if}
    </div>
{/if}

<style>
    /* The file info block ignores presses so the image beneath can still be dragged. */
    .marks-bar {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        pointer-events: auto;
    }

    .stars,
    .labels {
        display: flex;
        align-items: center;
        gap: 1px;
    }

    .star {
        display: flex;
        padding: 1px;
        border: none;
        background: none;
        cursor: pointer;
        color: var(--fullscreen-text-muted);
        fill: none;
        stroke: currentColor;
        stroke-width: 1.5;
        stroke-linejoin: round;
    }

    .star.filled {
        color: var(--accent);
        fill: currentColor;
    }

    .star:disabled,
    .label:disabled {
        cursor: default;
    }

    /* Hover fills every star up to the one under the cursor. */
    .stars:hover .star:enabled {
        color: var(--accent);
        fill: currentColor;
    }

    .stars .star:enabled:hover ~ .star {
        color: var(--fullscreen-text-muted);
        fill: none;
    }

    .label {
        width: 10px;
        height: 10px;
        padding: 0;
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: 50%;
        background: var(--label-color);
        opacity: 0.35;
        cursor: pointer;
    }

    .label:enabled:hover,
    .label.selected {
        opacity: 1;
    }

    .label.selected {
        box-shadow: 0 0 0 2px var(--accent);
    }

    .label.red {
        --label-color: var(--label-red);
    }
    .label.yellow {
        --label-color: var(--label-yellow);
    }
    .label.green {
        --label-color: var(--label-green);
    }
    .label.blue {
        --label-color: var(--label-blue);
    }
    .label.purple {
        --label-color: var(--label-purple);
    }
</style>
