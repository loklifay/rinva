<script lang="ts">
    import { propertyDecimals, snapToRange, steppedByKey, steppedByWheel } from './propertySlider';

    /**
     * `bar` is a filled strip with the label and value drawn on it.
     * `thin` is a slim track with a thumb for rows below a text strip.
     */
    interface Props {
        value: number;
        min: number;
        max: number;
        step?: number;
        /** Accessible name; for `bar` it is also the label on the strip. */
        label: string;
        variant?: 'bar' | 'thin';
        /** Value label; defaults to the number followed by `unit`. */
        format?: (value: number) => string;
        unit?: string;
        /** Value restored by double-click; without it double-click does nothing. */
        resetValue?: number;
        title?: string;
        onchange: (value: number) => void;
    }

    let {
        value,
        min,
        max,
        step = 1,
        label,
        variant = 'bar',
        format,
        unit = '',
        resetValue,
        title,
        onchange
    }: Props = $props();

    /** With Shift the drag is ten times finer and relative to the press point. */
    const FINE_FACTOR = 0.1;

    let track: HTMLDivElement | undefined = $state();
    let dragging = $state(false);
    let fine: { startX: number; startValue: number } | null = null;

    const range = $derived({ min, max, step });
    const text = $derived(
        format ? format(value) : `${value.toFixed(propertyDecimals(step))}${unit}`
    );

    function fractionOf(at: number): number {
        return max === min ? 0 : Math.min(1, Math.max(0, (at - min) / (max - min)));
    }

    /** A signed scale fills outward from zero. */
    const origin = $derived(min < 0 && max > 0 ? fractionOf(0) : 0);
    const at = $derived(fractionOf(value));

    function set(next: number): void {
        const snapped = snapToRange(next, range);
        if (snapped !== value) onchange(snapped);
    }

    function valueAtPointer(clientX: number): number | null {
        const rect = track?.getBoundingClientRect();
        if (!rect || rect.width === 0) return null;
        return min + ((clientX - rect.left) / rect.width) * (max - min);
    }

    function handlePointerDown(event: PointerEvent): void {
        if (event.button !== 0) return;
        event.preventDefault();
        const element = event.currentTarget as HTMLElement;
        element.focus();
        element.setPointerCapture(event.pointerId);
        dragging = true;
        fine = event.shiftKey ? { startX: event.clientX, startValue: value } : null;
        if (!fine) {
            const next = valueAtPointer(event.clientX);
            if (next !== null) set(next);
        }
    }

    function handlePointerMove(event: PointerEvent): void {
        if (!dragging) return;
        const width = track?.getBoundingClientRect().width ?? 0;
        if (fine && width > 0) {
            const perPixel = ((max - min) / width) * FINE_FACTOR;
            set(fine.startValue + (event.clientX - fine.startX) * perPixel);
            return;
        }
        const next = valueAtPointer(event.clientX);
        if (next !== null) set(next);
    }

    function endDrag(): void {
        dragging = false;
        fine = null;
    }

    function handleWheel(event: WheelEvent): void {
        event.preventDefault();
        set(steppedByWheel(value, event.deltaY, event.shiftKey, range));
    }

    function handleKeyDown(event: KeyboardEvent): void {
        const next = steppedByKey(value, event.key, event.shiftKey, range);
        if (next === null) return;
        event.preventDefault();
        set(next);
    }

    function handleReset(): void {
        if (resetValue !== undefined) set(resetValue);
    }
</script>

<div
    class="designer-slider {variant}"
    class:dragging
    role="slider"
    tabindex="0"
    aria-label={label}
    aria-valuemin={min}
    aria-valuemax={max}
    aria-valuenow={value}
    aria-valuetext={text}
    {title}
    style:--fill-from={Math.min(origin, at)}
    style:--fill-to={Math.max(origin, at)}
    style:--at={at}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={endDrag}
    onpointercancel={endDrag}
    onlostpointercapture={endDrag}
    onwheel={handleWheel}
    onkeydown={handleKeyDown}
    ondblclick={handleReset}
>
    <div class="track" bind:this={track}>
        <div class="fill"></div>
        {#if variant === 'bar'}
            <span class="label" aria-hidden="true">{label}</span>
            <span class="value" aria-hidden="true">{text}</span>
        {:else}
            <div class="thumb"></div>
        {/if}
    </div>
</div>

<style>
    .designer-slider {
        position: relative;
        min-width: 0;
        border-radius: var(--radius-sm);
        cursor: ew-resize;
        user-select: none;
        touch-action: none;
    }

    .designer-slider:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .track {
        position: relative;
    }

    .fill {
        position: absolute;
        top: 0;
        bottom: 0;
        left: calc(var(--fill-from) * 100%);
        width: calc((var(--fill-to) - var(--fill-from)) * 100%);
        pointer-events: none;
    }

    .bar .track {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-xs);
        height: 22px;
        padding: 0 var(--space-xs);
        overflow: hidden;
        background: var(--on-dark-fill);
        border-radius: var(--radius-sm);
        transition: background-color var(--duration-fast);
    }

    .bar:hover .track,
    .bar.dragging .track {
        background: var(--on-dark-fill-hover);
    }

    .bar .fill {
        background: var(--on-dark-fill-hover);
        transition: background-color var(--duration-fast);
    }

    .bar:hover .fill,
    .bar.dragging .fill {
        background: var(--on-dark-fill-active);
    }

    .label,
    .value {
        position: relative;
        font-size: var(--font-xs);
        white-space: nowrap;
        pointer-events: none;
    }

    .label {
        min-width: 0;
        overflow: hidden;
        color: var(--on-dark-secondary);
        text-overflow: ellipsis;
    }

    .value {
        flex-shrink: 0;
        color: var(--on-dark-strong);
        font-variant-numeric: tabular-nums;
    }

    .thin {
        display: flex;
        align-items: center;
        height: 16px;
        padding: 0 5px;
    }

    .thin .track {
        flex: 1;
        height: 3px;
        background: var(--on-dark-fill-hover);
        border-radius: var(--radius-pill);
    }

    .thin .fill {
        background: var(--on-dark-secondary);
        border-radius: inherit;
    }

    .thumb {
        position: absolute;
        top: 50%;
        left: calc(var(--at) * 100%);
        width: 9px;
        height: 9px;
        border-radius: var(--radius-round);
        background: var(--on-dark-strong);
        box-shadow: var(--shadow-sm);
        transform: translate(-50%, -50%);
        transition: scale var(--duration-fast);
        pointer-events: none;
    }

    .thin:hover .thumb,
    .thin.dragging .thumb {
        scale: 1.3;
    }
</style>
