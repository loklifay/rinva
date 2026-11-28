<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { MULTILINE_FIELDS, type TextField } from './batchMetadata';

    interface Props {
        field: TextField;
        value: string;
        disabled?: boolean;
        placeholder?: string;
    }

    let { field, value = $bindable(), disabled = false, placeholder = '' }: Props = $props();

    const uid = $props.id();
</script>

<label class="field" for={uid}>
    <span class="field-label">{$t(`metadata.${field}`)}</span>
    {#if MULTILINE_FIELDS.has(field)}
        <textarea
            id={uid}
            class="field-input underline-field"
            rows={1}
            {disabled}
            {placeholder}
            bind:value></textarea>
    {:else}
        <input
            id={uid}
            type="text"
            class="field-input underline-field"
            {disabled}
            {placeholder}
            bind:value
        />
    {/if}
</label>

<style>
    .field {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .field-label {
        font-size: var(--font-xs);
        color: var(--text-secondary);
    }

    .field-input {
        width: 100%;
        padding: var(--space-2xs);
        color: var(--text-primary);
        font-size: var(--font-sm);
        font-family: inherit;
    }

    textarea.field-input {
        resize: none;
        field-sizing: content;
        max-height: 12lh;
    }

    .field-input::placeholder {
        font-style: italic;
    }
</style>
