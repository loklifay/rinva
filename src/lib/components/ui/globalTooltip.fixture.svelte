<script lang="ts">
    import GlobalTooltip from './GlobalTooltip.svelte';

    let shown = $state(true);

    export function removeButton(): void {
        shown = false;
    }
</script>

<GlobalTooltip />
{#if shown}
    <button title="Close">×</button>
{/if}
<button title="Neighbour">→</button>
