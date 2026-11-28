<script lang="ts">
    import { tick } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import { rangeSwatch } from './scales';
    import { HUE_RANGES, type HueRange } from './types';

    interface Props {
        value: HueRange | 'master';
        /** Ranges with non-zero shifts; their swatch gets an edit dot. */
        edited: readonly HueRange[];
        /** Colorize tints the whole image with one hue, so it has no ranges. */
        disabled?: boolean;
        onchange: (range: HueRange | 'master') => void;
    }

    let { value, edited, disabled = false, onchange }: Props = $props();

    const RANGES: readonly (HueRange | 'master')[] = ['master', ...HUE_RANGES];

    function label(range: HueRange | 'master'): string {
        return range === 'master'
            ? $t('designer.adjustments.range.master')
            : $t(`designer.adjustments.range.${range}`);
    }

    function handleKeyDown(event: KeyboardEvent): void {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (step === undefined || disabled) return;
        event.preventDefault();
        const index = (RANGES.indexOf(value) + step + RANGES.length) % RANGES.length;
        onchange(RANGES[index]);
        const group = event.currentTarget as HTMLElement;
        void tick().then(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
    }
</script>

<div
    class="ranges"
    role="radiogroup"
    tabindex="-1"
    aria-label={$t('designer.adjustments.range.label')}
    aria-disabled={disabled}
    onkeydown={handleKeyDown}
>
    {#each RANGES as range (range)}
        <button
            type="button"
            class="range"
            class:edited={range !== 'master' && edited.includes(range)}
            role="radio"
            aria-checked={value === range}
            tabindex={value === range ? 0 : -1}
            title={label(range)}
            aria-label={label(range)}
            disabled={disabled && range !== 'master'}
            onclick={() => onchange(range)}
        >
            <span class="swatch" style:background={rangeSwatch(range)}></span>
        </button>
    {/each}
</div>

<style>
    .ranges {
        display: flex;
        justify-content: space-between;
        gap: var(--space-2xs);
    }

    .range {
        position: relative;
        display: grid;
        place-items: center;
        width: 26px;
        height: 26px;
        padding: 0;
        background: transparent;
        border: 1px solid transparent;
        border-radius: var(--radius-round);
        cursor: pointer;
        transition:
            border-color var(--duration-fast),
            opacity var(--duration-fast);
    }

    .range:hover:not(:disabled) {
        border-color: var(--border-strong);
    }

    .range[aria-checked='true'] {
        border-color: var(--text-primary);
    }

    .range:disabled {
        opacity: 0.3;
        cursor: default;
    }

    .swatch {
        width: 18px;
        height: 18px;
        border-radius: var(--radius-round);
        box-shadow: inset 0 0 0 1px var(--border);
    }

    .range.edited::after {
        content: '';
        position: absolute;
        bottom: -5px;
        width: 4px;
        height: 4px;
        border-radius: var(--radius-round);
        background: var(--text-secondary);
    }
</style>
