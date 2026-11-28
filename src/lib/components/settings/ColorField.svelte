<script lang="ts">
    import { HexDraft } from '#lib/components/ui/hexDraft.svelte.js';

    /** Emits only a complete `#rrggbb`, never a partial `#a` or `#ff0`. */
    interface Props {
        value: string;
        label: string;
        onchange: (color: string) => void;
    }

    let { value, label, onchange }: Props = $props();

    const hex = new HexDraft(
        () => value.toUpperCase(),
        (color) => onchange(color),
        { short: false }
    );
</script>

<div class="color-picker-row">
    <input
        type="color"
        class="color-input"
        aria-label={label}
        {value}
        oninput={(event) => onchange(event.currentTarget.value)}
    />
    <input
        type="text"
        class="hex-input"
        aria-label={label}
        spellcheck="false"
        maxlength="7"
        value={hex.shown}
        oninput={(event) => hex.input(event.currentTarget.value)}
        onblur={() => hex.blur()}
    />
</div>
