<script lang="ts">
    import type { Snippet } from 'svelte';
    import { NumberField } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';

    interface Props {
        width: number;
        height: number;
        widthInput: string;
        heightInput: string;
        onwidth: (value: string) => void;
        onheight: (value: string) => void;
        hint: string;
        children: Snippet;
    }

    let { width, height, widthInput, heightInput, onwidth, onheight, hint, children }: Props =
        $props();
</script>

<div class="size-form">
    <p class="current">
        {$t('designer.imageSize.current', { values: { width, height } })}
    </p>

    <NumberField label={$t('resize.width')} value={widthInput} min={1} onchange={onwidth} />

    <NumberField label={$t('resize.height')} value={heightInput} min={1} onchange={onheight} />

    {@render children()}

    <p class="hint">{hint}</p>
</div>

<style>
    .size-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 320px;
    }

    .current {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }
</style>
