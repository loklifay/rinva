<script lang="ts">
    import { confirmStore } from '#lib/stores/confirm.svelte.js';
    import ConfirmDialog from './ConfirmDialog.svelte';
</script>

<!-- Keyed by question so the next queued dialog does not inherit the closed one's state. -->
{#each confirmStore.current ? [confirmStore.current] : [] as request (request.id)}
    <ConfirmDialog
        open
        title={request.question.title}
        message={request.question.message}
        confirmLabel={request.question.confirmLabel}
        variant={request.question.variant}
        icon={request.question.icon}
        tone={request.question.tone}
        onconfirm={() => confirmStore.settle(true)}
        oncancel={() => confirmStore.settle(false)}
    />
{/each}
