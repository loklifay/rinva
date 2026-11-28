<script lang="ts">
    import type { Snippet } from 'svelte';

    interface Props {
        value?: number;
        min?: number;
        max?: number;
        step?: number;
        /** Accessible name of the slider; also the visible label when shown. */
        label?: string;
        showLabel?: boolean;
        showValue?: boolean;
        /** `stacked` puts label and value above the track; `inline` puts everything on one row. */
        layout?: 'stacked' | 'inline';
        /**
         * Ticks are placed by fraction of the range, so they suit only scales whose stops fall
         * exactly on `step`.
         */
        ticks?: readonly number[];
        /** Value label for the heading, ticks and `aria-valuetext`; defaults to the number. */
        format?: (value: number) => string;
        /** Value a double click resets to. */
        resetValue?: number;
        /** CSS background from `min` to `max`, such as a hue gradient; replaces the fill. */
        scale?: string;
        title?: string;
        /**
         * Disabled when the applied value moves the slider itself (UI scale); `onchange` then fires
         * only on release.
         */
        live?: boolean;
        start?: Snippet;
        end?: Snippet;
        onchange?: (value: number) => void;
    }

    let {
        value = $bindable(0),
        min = 0,
        max = 100,
        step = 1,
        label,
        showLabel = true,
        showValue = true,
        layout = 'stacked',
        ticks,
        format,
        resetValue,
        scale,
        title,
        live = true,
        start,
        end,
        onchange
    }: Props = $props();

    /** Value digits slide in the direction the value moved. */
    let direction = $state(1);

    function handleInput(e: Event) {
        const target = e.target as HTMLInputElement;
        const next = parseFloat(target.value);
        direction = next >= value ? 1 : -1;
        value = next;
        if (live) onchange?.(value);
    }

    function handleCommit() {
        if (!live) onchange?.(value);
    }

    function handleReset() {
        if (resetValue === undefined || resetValue === value) return;
        direction = resetValue >= value ? 1 : -1;
        value = resetValue;
        onchange?.(value);
    }

    function text(at: number): string {
        return format ? format(at) : String(at);
    }

    /** The styles correct for half the thumb width at the track ends. */
    function fraction(at: number): number {
        return max === min ? 0 : Math.min(1, Math.max(0, (at - min) / (max - min)));
    }

    /** A signed scale fills from zero, so zero does not look like "half". */
    let origin = $derived(min < 0 && max > 0 ? fraction(0) : 0);
    let at = $derived(fraction(value));
</script>

{#snippet readout()}
    <span class="slider-value" aria-hidden="true">
        {#key text(value)}
            <span class="slider-digits" class:down={direction < 0}>{text(value)}</span>
        {/key}
    </span>
{/snippet}

<div
    class="slider-container slider-{layout}"
    class:with-ticks={ticks !== undefined}
    style:--fill-from={Math.min(origin, at)}
    style:--fill-to={Math.max(origin, at)}
>
    {#if layout === 'stacked' && label && showLabel}
        <div class="slider-header">
            <span class="slider-label">{label}</span>
            {#if showValue}
                {@render readout()}
            {/if}
        </div>
    {:else if layout === 'inline' && label && showLabel}
        <span class="slider-label">{label}</span>
    {/if}
    {#if start || end}
        <div class="slider-edges">
            {#if start}
                <span class="slider-edge" aria-hidden="true">{@render start()}</span>
            {/if}
            {@render track()}
            {#if end}
                <span class="slider-edge" aria-hidden="true">{@render end()}</span>
            {/if}
        </div>
    {:else}
        {@render track()}
    {/if}
    {#if layout === 'inline' && showValue}
        {@render readout()}
    {/if}
</div>

{#snippet track()}
    <div class="slider-track" class:scaled={scale !== undefined} style:--slider-scale={scale}>
        {#if scale !== undefined}
            <div class="slider-scale" aria-hidden="true"></div>
        {/if}
        <input
            type="range"
            class="slider"
            {min}
            {max}
            {step}
            {value}
            oninput={handleInput}
            onchange={handleCommit}
            ondblclick={handleReset}
            {title}
            aria-label={label}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={value}
            aria-valuetext={format ? text(value) : undefined}
        />
        {#if ticks}
            <div class="ticks" aria-hidden="true">
                {#each ticks as tick (tick)}
                    <span
                        class="tick"
                        class:start={fraction(tick) === 0}
                        class:end={fraction(tick) === 1}
                        style:--tick-at={fraction(tick)}
                    >
                        <span class="tick-mark"></span>
                        <span class="tick-label">{text(tick)}</span>
                    </span>
                {/each}
            </div>
        {/if}
    </div>
{/snippet}

<style>
    /* Gaps to the label exceed the 5 px thumb halo, or the halo overlaps the text. */
    .slider-container {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .slider-inline {
        flex-direction: row;
        align-items: center;
        gap: var(--space-xl);
    }

    .slider-inline .slider-label {
        flex: 0 1 var(--slider-label-width, 40%);
        min-width: 0;
    }

    .slider-inline .slider-track,
    .slider-inline .slider-edges {
        flex: 1 1 auto;
        min-width: 80px;
    }

    .slider-edges {
        display: flex;
        align-items: flex-start;
        gap: var(--space-md);
    }

    .slider-edges .slider-track {
        flex: 1 1 auto;
        min-width: 0;
    }

    /* Label middle aligns with the 4 px track middle, not the tick row. */
    .slider-inline.with-ticks {
        align-items: flex-start;
    }

    .slider-inline.with-ticks .slider-label,
    .slider-inline.with-ticks .slider-value {
        margin-top: calc(2px - 0.5lh);
    }

    .slider-edge {
        display: flex;
        align-items: center;
        flex-shrink: 0;
        height: 4px;
    }

    .slider-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
    }

    .slider-label {
        font-size: var(--font-lg);
        color: var(--slider-label-fg, var(--text-secondary));
    }

    .slider-value {
        display: inline-grid;
        justify-items: end;
        min-width: var(--slider-value-width, 3.5rem);
        overflow: hidden;
        font-size: var(--font-lg);
        font-weight: var(--weight-semibold);
        font-variant-numeric: tabular-nums;
        color: var(--slider-value-fg, var(--text-primary));
        white-space: nowrap;
    }

    .slider-digits {
        grid-area: 1 / 1;
        animation: slider-digits-up var(--duration-slow) cubic-bezier(0.16, 1, 0.3, 1);
    }

    .slider-digits.down {
        animation-name: slider-digits-down;
    }

    @keyframes slider-digits-up {
        from {
            opacity: 0;
            transform: translateY(8px);
        }
    }

    @keyframes slider-digits-down {
        from {
            opacity: 0;
            transform: translateY(-8px);
        }
    }

    .slider-track {
        position: relative;
    }

    .slider {
        display: block;
        width: 100%;
        height: 4px;
        border-radius: var(--radius-pill);
        /* Fill edges follow the thumb-center path, like ticks. */
        --from: calc(8px + var(--fill-from) * (100% - 16px));
        --to: calc(8px + var(--fill-to) * (100% - 16px));

        background: linear-gradient(
            to right,
            var(--slider-track, var(--bg-tertiary)) var(--from),
            var(--slider-fill, var(--accent)) var(--from) var(--to),
            var(--slider-track, var(--bg-tertiary)) var(--to)
        );
        appearance: none;
        cursor: pointer;
    }

    /* The scale follows the thumb-center path, so the color under it equals its value. */
    .slider-scale {
        position: absolute;
        top: -2px;
        left: 8px;
        right: 8px;
        height: 8px;
        border-radius: var(--radius-pill);
        background: var(--slider-scale);
        box-shadow: inset 0 0 0 1px var(--border);
        pointer-events: none;
    }

    .scaled .slider {
        position: relative;
        background: transparent;
    }

    .scaled .slider::-webkit-slider-thumb {
        background: var(--bg-primary);
        box-shadow:
            0 0 0 2px var(--text-primary),
            var(--shadow-sm);
    }

    .scaled .slider:hover::-webkit-slider-thumb,
    .scaled .slider:active::-webkit-slider-thumb {
        box-shadow:
            0 0 0 2px var(--text-primary),
            0 0 0 6px rgba(var(--accent-rgb), 0.16),
            var(--shadow-sm);
    }

    .scaled .slider::-moz-range-thumb {
        background: var(--bg-primary);
        box-shadow: 0 0 0 2px var(--text-primary);
    }

    .slider:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 4px;
    }

    .slider::-webkit-slider-thumb {
        appearance: none;
        width: 16px;
        height: 16px;
        border-radius: var(--radius-round);
        background: var(--slider-thumb, var(--accent));
        box-shadow:
            0 0 0 0 rgba(var(--accent-rgb), 0.18),
            var(--shadow-sm);
        cursor: pointer;
        transition:
            transform var(--duration-base),
            box-shadow var(--duration-slow);
    }

    .slider:hover::-webkit-slider-thumb {
        box-shadow:
            0 0 0 5px rgba(var(--accent-rgb), 0.16),
            var(--shadow-sm);
    }

    .slider:active::-webkit-slider-thumb {
        box-shadow:
            0 0 0 5px rgba(var(--accent-rgb), 0.24),
            var(--shadow-sm);
    }

    .slider::-moz-range-thumb {
        width: 16px;
        height: 16px;
        border: none;
        border-radius: var(--radius-round);
        background: var(--slider-thumb, var(--accent));
        cursor: pointer;
    }

    .with-ticks .slider-track {
        padding-bottom: var(--space-xl);
    }

    .ticks {
        position: absolute;
        inset: 0;
        pointer-events: none;
    }

    .tick {
        position: absolute;
        top: 0;
        /* The thumb travels between its half widths (16px / 2). */
        left: calc(8px + var(--tick-at) * (100% - 16px));
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-2xs);
        transform: translateX(-50%);
    }

    /* The end tick label is pinned to the track edge so the container does not clip it; the mark
       stays under the thumb center. */
    .tick.start {
        align-items: flex-start;
        transform: translateX(-8px);
    }

    .tick.end {
        align-items: flex-end;
        transform: translateX(calc(8px - 100%));
    }

    .tick-mark {
        width: 1px;
        height: 10px;
        margin-top: var(--space-sm);
        background: var(--border-strong);
    }

    .tick.start .tick-mark {
        margin-inline-start: 7.5px;
    }

    .tick.end .tick-mark {
        margin-inline-end: 7.5px;
    }

    .tick-label {
        font-size: var(--font-xs);
        color: var(--text-secondary);
        white-space: nowrap;
    }
</style>
