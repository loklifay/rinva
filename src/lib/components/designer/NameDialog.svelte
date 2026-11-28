<script lang="ts">
    import { Button, Modal } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { IconName } from '#lib/icons.js';

    /** Single-field dialog for the name of a saved item: selection, pattern or brush. */
    interface Props {
        open: boolean;
        title: string;
        icon?: IconName;
        label: string;
        hint?: string;
        suggestion: string;
        onsave: (name: string) => void;
        onclose: () => void;
    }

    let { open, title, icon, label, hint, suggestion, onsave, onclose }: Props = $props();

    const uid = $props.id();

    let name = $state('');

    $effect(() => {
        if (open) name = suggestion;
    });

    function save() {
        const trimmed = name.trim();
        if (!trimmed) return;
        onsave(trimmed);
        onclose();
    }
</script>

<Modal {open} {title} {icon} compact {onclose}>
    <div class="save-form">
        <label class="field-label" for="{uid}-name">{label}</label>
        <input
            id="{uid}-name"
            class="field underline-field"
            type="text"
            bind:value={name}
            onkeydown={(event) => {
                if (event.key === 'Enter') save();
            }}
        />
        {#if hint}
            <p class="hint">{hint}</p>
        {/if}
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={onclose}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="save" disabled={name.trim().length === 0} onclick={save}>
            {$t('designer.save')}
        </Button>
    {/snippet}
</Modal>

<style>
    .save-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
        min-width: 300px;
    }

    .field-label {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .field {
        padding: var(--space-2xs);
        color: var(--text-primary);
        font-size: var(--font-md);
        font-family: inherit;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }
</style>
