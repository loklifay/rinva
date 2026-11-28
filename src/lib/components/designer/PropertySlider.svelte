<script lang="ts">
    import { Slider } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { parsePropertyValue, propertyDecimals } from './propertySlider';

    /** Slider for an adjustment, filter or fill parameter: label, number field and track. */
    interface Props {
        label: string;
        value: number;
        min: number;
        max: number;
        step?: number;
        /** Default value, restored by double-clicking the track. */
        resetValue: number;
        scale?: string;
        /** Unit after the number: "%", "°" or "px". */
        unit?: string;
        /** Shows a sign on positive values, for scales that offset from zero. */
        signed?: boolean;
        onchange: (value: number) => void;
    }

    let {
        label,
        value,
        min,
        max,
        step = 1,
        resetValue,
        scale,
        unit = '',
        signed = false,
        onchange
    }: Props = $props();

    const uid = $props.id();
    const decimals = $derived(propertyDecimals(step));

    function text(at: number): string {
        const fixed = at.toFixed(decimals);
        return signed && at > 0 ? `+${fixed}` : fixed;
    }

    function commit(next: number): void {
        if (next !== value) onchange(next);
    }

    /** Invalid input is discarded and the field reverts to the value. */
    function handleChange(event: Event): void {
        const input = event.currentTarget as HTMLInputElement;
        const parsed = parsePropertyValue(input.value, { min, max, step });
        if (parsed !== null) commit(parsed);
        input.value = text(parsed ?? value);
    }

    function handleKeyDown(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            const input = event.currentTarget as HTMLInputElement;
            if (input.value === text(value)) return;
            event.preventDefault();
            event.stopPropagation();
            input.value = text(value);
            return;
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        const delta = step * (event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1);
        const next = parsePropertyValue(String(value + delta), { min, max, step });
        if (next !== null) commit(next);
    }
</script>

<div class="property-slider">
    <div class="header">
        <label class="label" for="{uid}-value">{label}</label>
        <span class="value">
            <input
                id="{uid}-value"
                class="value-input underline-field"
                type="text"
                inputmode="decimal"
                spellcheck="false"
                value={text(value)}
                style:--value-chars="{Math.max(text(min).length, text(max).length)}ch"
                onchange={handleChange}
                onkeydown={handleKeyDown}
                onfocus={(event) => event.currentTarget.select()}
            />
            {#if unit}
                <span class="unit" aria-hidden="true">{unit}</span>
            {/if}
        </span>
    </div>
    <Slider
        {value}
        {min}
        {max}
        {step}
        {label}
        {scale}
        {resetValue}
        title={$t('designer.properties.resetHint', {
            values: { value: `${text(resetValue)}${unit}` }
        })}
        showLabel={false}
        showValue={false}
        format={(at) => `${text(at)}${unit}`}
        onchange={commit}
    />
</div>

<style>
    .property-slider {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-sm);
    }

    .label {
        min-width: 0;
        overflow: hidden;
        font-size: var(--font-md);
        color: var(--text-secondary);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .value {
        display: flex;
        align-items: baseline;
        flex-shrink: 0;
        font-size: var(--font-md);
        font-variant-numeric: tabular-nums;
    }

    /* Width fits the longest value in the range so the field does not jump while dragging. */
    .value-input {
        width: calc(var(--value-chars) + 2 * var(--space-2xs));
        padding: var(--space-3xs) var(--space-2xs);
        color: var(--text-primary);
        font: inherit;
        text-align: right;
    }

    .unit {
        color: var(--text-secondary);
    }
</style>
