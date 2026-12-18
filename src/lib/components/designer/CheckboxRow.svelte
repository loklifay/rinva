<script lang="ts">
    interface Props {
        checked: boolean;
        label: string;
        disabled?: boolean;
    }

    let { checked = $bindable(), label, disabled = false }: Props = $props();
</script>

<label class="checkbox-row" class:disabled>
    <input type="checkbox" bind:checked {disabled} />
    <span>{label}</span>
</label>

<style>
    .checkbox-row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        color: var(--text-primary);
        cursor: pointer;
    }

    .checkbox-row.disabled {
        opacity: 0.5;
        cursor: default;
    }
</style>
