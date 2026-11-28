<script lang="ts">
    import { conflictStore } from '#lib/stores/conflict.svelte.js';
    import BatchProgressPanel from './BatchProgressPanel.svelte';
    import ConflictDialog from './ConflictDialog.svelte';
</script>

<!-- Keyed by question so the next conflict does not inherit thumbnails and the name field. -->
{#each conflictStore.current ? [conflictStore.current] : [] as request (request.id)}
    <ConflictDialog
        question={request.question}
        onanswer={(answer) => conflictStore.settle(answer)}
    />
{/each}

{#if !conflictStore.current}
    <BatchProgressPanel />
{/if}
