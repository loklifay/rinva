<script lang="ts">
    interface Props {
        label: string;
        /** A string, since while typing the field may be empty or hold only a minus sign. */
        value: string;
        min?: number;
        max?: number;
        step?: number;
        disabled?: boolean;
        onchange: (value: string) => void;
    }

    let { label, value, min, max, step, disabled = false, onchange }: Props = $props();

    const uid = $props.id();
</script>

<div class="number-field">
    <label class="field-label" for={uid}>{label}</label>
    <input
        id={uid}
        class="field-input"
        type="number"
        {min}
        {max}
        {step}
        {value}
        {disabled}
        oninput={(event) => onchange(event.currentTarget.value)}
    />
</div>

<style>
    .number-field {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
    }

    .field-label {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    /* The underline takes the text color so the field reads on the designer panel palette too. */
    .field-input {
        width: 120px;
        padding: var(--space-2xs) var(--space-3xs);
        background: transparent;
        border: none;
        border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent);
        border-radius: 0;
        color: var(--text-primary);
        font-size: var(--font-md);
        font-family: inherit;
        font-variant-numeric: tabular-nums;
        transition: border-color var(--duration-base);
    }

    .field-input:hover:not(:disabled) {
        border-bottom-color: color-mix(in srgb, currentColor 40%, transparent);
    }

    .field-input:focus {
        outline: none;
        border-bottom-color: var(--accent);
    }

    .field-input:disabled {
        opacity: 0.5;
    }
</style>
