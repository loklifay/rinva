<script lang="ts">
    import { HexDraft } from './hexDraft.svelte';

    /** `#rgb` is accepted too. */
    interface Props {
        value: string;
        label: string;
        onchange: (color: string) => void;
    }

    let { value, label, onchange }: Props = $props();

    const uid = $props.id();

    const hex = new HexDraft(
        () => value,
        (color) => onchange(color),
        { short: true }
    );
</script>

<div class="hex-field">
    <span class="swatch" style:background={value}></span>
    <input
        id={uid}
        class="hex-input underline-field"
        type="text"
        spellcheck="false"
        maxlength="7"
        aria-label={label}
        value={hex.shown}
        oninput={(event) => hex.input(event.currentTarget.value)}
        onblur={() => hex.blur()}
    />
</div>

<style>
    .hex-field {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .swatch {
        width: 22px;
        height: 22px;
        flex-shrink: 0;
        border: 1px solid var(--border-strong);
        border-radius: var(--radius-sm);
    }

    .hex-input {
        width: 92px;
        padding: var(--space-2xs);
        color: var(--text-primary);
        font-family: ui-monospace, monospace;
        font-size: var(--font-md);
    }
</style>
