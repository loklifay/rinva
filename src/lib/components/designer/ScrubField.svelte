<script lang="ts">
    import DesignerPopover from './DesignerPopover.svelte';
    import DesignerSlider from './DesignerSlider.svelte';
    import { propertyDecimals, snapToRange, steppedByKey, steppedByWheel } from './propertySlider';

    interface Props {
        label: string;
        value: number;
        min: number;
        max: number;
        step?: number;
        unit?: string;
        onchange: (value: number) => void;
    }

    let { label, value, min, max, step = 1, unit = '', onchange }: Props = $props();

    const uid = $props.id();
    let field: HTMLDivElement | undefined = $state();
    let open = $state(false);

    /** A drag shorter than this counts as a click; a hand moves slightly even on a plain press. */
    const CLICK_SLOP = 3;
    /** Screen pixels spanned by the whole range during a drag. */
    const SCRUB_RANGE_PX = 240;

    let drag: { startX: number; startValue: number; moved: boolean } | null = null;

    const fraction = $derived(max === min ? 0 : (value - min) / (max - min));
    const decimals = $derived(propertyDecimals(step));
    const text = $derived(`${value.toFixed(decimals)}${unit}`);

    /**
     * The range extremes with digits replaced by "0" sit invisibly in the value cell and fix
     * the field width from real glyphs; a `ch` estimate does not know the width of "%".
     */
    const widest = $derived(
        [min, max].map((bound) => `${bound.toFixed(decimals).replace(/\d/g, '0')}${unit}`)
    );

    function set(next: number): void {
        const snapped = snapToRange(next, { min, max, step });
        if (snapped !== value) onchange(snapped);
    }

    function handlePointerDown(event: PointerEvent): void {
        if (event.button !== 0) return;
        event.preventDefault();
        field?.focus();
        field?.setPointerCapture(event.pointerId);
        drag = { startX: event.clientX, startValue: value, moved: false };
    }

    /** Shift gives a fine drag, ten times slower. */
    function handlePointerMove(event: PointerEvent): void {
        if (!drag) return;
        const dx = event.clientX - drag.startX;
        if (!drag.moved && Math.abs(dx) < CLICK_SLOP) return;
        drag.moved = true;
        const perPixel = ((max - min) / SCRUB_RANGE_PX) * (event.shiftKey ? 0.1 : 1);
        set(drag.startValue + dx * perPixel);
    }

    function handlePointerUp(): void {
        const clicked = drag && !drag.moved;
        drag = null;
        if (clicked) open = !open;
    }

    function handleWheel(event: WheelEvent): void {
        event.preventDefault();
        set(steppedByWheel(value, event.deltaY, event.shiftKey, { min, max, step }));
    }

    function handleKeyDown(event: KeyboardEvent): void {
        const next = steppedByKey(value, event.key, event.shiftKey, { min, max, step });
        if (next !== null) {
            event.preventDefault();
            set(next);
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open = !open;
        }
    }
</script>

<div class="scrub-wrapper">
    <div
        bind:this={field}
        class="scrub"
        class:open
        role="slider"
        tabindex="0"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={text}
        style:--fill={fraction}
        onpointerdown={handlePointerDown}
        onpointermove={handlePointerMove}
        onpointerup={handlePointerUp}
        onpointercancel={() => (drag = null)}
        onwheel={handleWheel}
        onkeydown={handleKeyDown}
    >
        <span class="scrub-label">{label}</span>
        <span class="scrub-value">
            {#each widest as reserve, index (index)}
                <span class="scrub-value-reserve" aria-hidden="true">{reserve}</span>
            {/each}
            <span>{text}</span>
        </span>
    </div>

    <DesignerPopover {open} {label} anchor={field} onclose={() => (open = false)}>
        <div class="scrub-popover">
            <DesignerSlider
                variant="thin"
                {value}
                {min}
                {max}
                {step}
                {unit}
                {label}
                onchange={set}
            />
            <input
                id="{uid}-exact"
                class="scrub-input"
                type="number"
                aria-label={label}
                {min}
                {max}
                {step}
                {value}
                onchange={(event) => {
                    const parsed = Number.parseFloat(event.currentTarget.value);
                    if (Number.isFinite(parsed)) set(parsed);
                }}
            />
        </div>
    </DesignerPopover>
</div>

<style>
    .scrub-wrapper {
        position: relative;
        flex-shrink: 0;
    }

    .scrub {
        position: relative;
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: var(--space-2xs);
        height: 24px;
        padding: 0 var(--space-3xs);
        border-radius: var(--radius-sm);
        color: var(--on-dark);
        font-size: var(--font-sm);
        line-height: 24px;
        white-space: nowrap;
        cursor: ew-resize;
        user-select: none;
        touch-action: none;
    }

    /* The bottom bar shows the value's position in the range over a dim track. */
    .scrub::before,
    .scrub::after {
        content: '';
        position: absolute;
        left: var(--space-3xs);
        bottom: 1px;
        height: 2px;
        border-radius: var(--radius-xs);
    }

    .scrub::before {
        right: var(--space-3xs);
        background: var(--on-dark-fill);
    }

    .scrub::after {
        width: calc(var(--fill) * (100% - 2 * var(--space-3xs)));
        background: var(--on-dark-border-bright);
        transition: background-color var(--duration-fast);
    }

    .scrub:hover::after,
    .scrub.open::after {
        background: var(--on-dark-strong);
    }

    .scrub:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .scrub-label {
        color: var(--on-dark-muted);
        transition: color var(--duration-fast);
    }

    .scrub:hover .scrub-label,
    .scrub.open .scrub-label {
        color: var(--on-dark-secondary);
    }

    .scrub-value {
        display: inline-grid;
        justify-items: end;
        font-variant-numeric: tabular-nums;
    }

    .scrub-value > span {
        grid-area: 1 / 1;
    }

    .scrub-value-reserve {
        visibility: hidden;
    }

    .scrub-popover {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .scrub-popover :global(.designer-slider) {
        flex: 1;
    }

    .scrub-input {
        width: 64px;
        padding: var(--space-3xs) var(--space-2xs);
        background: var(--designer-field-bg);
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-sm);
        color: var(--on-dark);
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
    }

    .scrub-input:focus {
        border-color: var(--on-dark-border-bright);
        outline: none;
    }
</style>
