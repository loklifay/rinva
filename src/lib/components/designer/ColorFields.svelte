<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import {
        COLOR_FIELD_MAX,
        HSB_FIELDS,
        RGB_FIELDS,
        colorFieldValues,
        editColorField,
        type ColorField
    } from './colorFields';
    import { parseHexInput } from '#lib/utils.js';

    interface Props {
        /** Colour as `#rrggbb`. */
        value: string;
        /** Remembered hue, shared with the adjacent square (`HsvPicker`). */
        hue?: number | null;
        /** Every edit, including each arrow-key step. */
        onchange: (hex: string) => void;
        /** Selection finished (Enter, blur, arrow release); only this feeds recent colours. */
        oncommit?: (hex: string) => void;
    }

    let { value, hue = $bindable(null), onchange, oncommit }: Props = $props();

    const uid = $props.id();

    const values = $derived(colorFieldValues(value, hue));

    const LABEL: Record<ColorField, string> = {
        hue: 'H',
        saturation: 'S',
        brightness: 'B',
        red: 'R',
        green: 'G',
        blue: 'B'
    };

    const UNIT: Partial<Record<ColorField, string>> = {
        hue: '°',
        saturation: '%',
        brightness: '%'
    };

    /** Colour emitted by arrow keys since the hold began; `null` when they changed nothing. */
    let pending: string | null = null;

    function apply(field: ColorField, amount: number): string {
        const next = editColorField(value, hue, field, amount);
        hue = next.hue;
        onchange(next.hex);
        return next.hex;
    }

    /** An invalid value is discarded and the field reverts to the colour. */
    function handleChange(event: Event, field: ColorField) {
        const input = event.currentTarget as HTMLInputElement;
        const amount = Number.parseFloat(input.value);
        if (!Number.isFinite(amount)) {
            input.value = String(values[field]);
            return;
        }
        const hex = apply(field, amount);
        input.value = String(colorFieldValues(hex, hue)[field]);
        oncommit?.(hex);
    }

    function handleKeyDown(event: KeyboardEvent, field: ColorField) {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        const step = (event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1);
        const max = COLOR_FIELD_MAX[field];
        const amount =
            field === 'hue'
                ? (((values.hue + step) % 360) + 360) % 360
                : Math.max(0, Math.min(max, values[field] + step));
        pending = apply(field, amount);
    }

    function handleKeyUp() {
        if (pending !== null) oncommit?.(pending);
        pending = null;
    }

    function handleHexChange(event: Event) {
        const input = event.currentTarget as HTMLInputElement;
        const hex = parseHexInput(input.value);
        if (!hex || hex === value.toLowerCase()) {
            input.value = value.replace('#', '').toUpperCase();
            return;
        }
        hue = colorFieldValues(hex, hue).hue;
        onchange(hex);
        oncommit?.(hex);
    }
</script>

{#snippet field(name: ColorField)}
    <label class="field-label" for="{uid}-{name}" title={$t(`designer.colorPicker.${name}`)}>
        {LABEL[name]}
    </label>
    <input
        id="{uid}-{name}"
        class="field-input underline-field"
        type="text"
        inputmode="numeric"
        aria-label={$t(`designer.colorPicker.${name}`)}
        value={values[name]}
        onchange={(event) => handleChange(event, name)}
        onkeydown={(event) => handleKeyDown(event, name)}
        onkeyup={handleKeyUp}
        onfocus={(event) => event.currentTarget.select()}
    />
    <span class="field-unit" aria-hidden="true">{UNIT[name] ?? ''}</span>
{/snippet}

<div class="color-fields">
    <div class="field-column">
        {#each HSB_FIELDS as name (name)}
            {@render field(name)}
        {/each}
    </div>
    <div class="field-column">
        {#each RGB_FIELDS as name (name)}
            {@render field(name)}
        {/each}
    </div>
    <div class="hex-row">
        <label class="field-label" for="{uid}-hex">#</label>
        <input
            id="{uid}-hex"
            class="field-input hex-input"
            type="text"
            maxlength="7"
            spellcheck="false"
            aria-label={$t('designer.colorPicker.hex')}
            value={value.replace('#', '').toUpperCase()}
            onchange={handleHexChange}
            onfocus={(event) => event.currentTarget.select()}
        />
    </div>
</div>

<style>
    .color-fields {
        display: grid;
        grid-template-columns: 1fr 1fr;
        column-gap: var(--space-md);
        row-gap: var(--space-3xs);
        font-family: 'SF Mono', 'Cascadia Code', monospace;
        font-size: var(--font-xs);
    }

    .field-column {
        display: grid;
        grid-template-columns: auto 1fr auto;
        align-items: center;
        column-gap: var(--space-2xs);
        row-gap: var(--space-3xs);
    }

    .hex-row {
        grid-column: 1 / -1;
        display: grid;
        grid-template-columns: auto 1fr;
        align-items: center;
        column-gap: var(--space-2xs);
    }

    .field-label,
    .field-unit {
        min-width: 1ch;
        color: var(--on-dark-muted);
    }

    .field-input {
        width: 100%;
        min-width: 0;
        padding: var(--space-3xs) var(--space-2xs);
        color: var(--on-dark);
        font: inherit;
        text-align: right;
    }

    .hex-input {
        text-align: left;
        text-transform: uppercase;
    }
</style>
