<script lang="ts">
    import { getToasts } from '#lib/stores/toast.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import Toast from './Toast.svelte';

    let toasts = $derived(getToasts());
</script>

{#if toasts.length > 0}
    <div class="toast-container" role="region" aria-label={$t('toast.regionLabel')}>
        {#each toasts as t (t.id)}
            <Toast toast={t} />
        {/each}
    </div>
{/if}

<style>
    .toast-container {
        position: fixed;
        top: 52px; /* Below the 40px title bar. */
        right: 12px;
        z-index: var(--z-toast);
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        pointer-events: none;
    }

    .toast-container > :global(*) {
        pointer-events: auto;
        animation: slideIn 0.25s cubic-bezier(0.4, 0, 0.2, 1);
    }

    @keyframes slideIn {
        from {
            transform: translateX(100%);
            opacity: 0;
        }
        to {
            transform: translateX(0);
            opacity: 1;
        }
    }
</style>
