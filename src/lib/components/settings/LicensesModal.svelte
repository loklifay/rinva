<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Modal } from '#lib/components/ui/index.js';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    let text = $state<string | null>(null);
    let failed = $state(false);

    /** License texts are close to a megabyte and load as a separate chunk on first open. */
    $effect(() => {
        if (!open || text !== null) return;

        import('#lib/third-party-licenses.txt?raw')
            .then((module) => {
                text = module.default;
            })
            .catch((e) => {
                console.error('Failed to load license texts:', e);
                failed = true;
            });
    });
</script>

<Modal bind:open title={$t('about.licensesTitle')} icon="document">
    <div class="licenses">
        {#if text !== null}
            <pre>{text}</pre>
        {:else}
            <p class="notice">{failed ? $t('about.licensesFailed') : $t('app.loading')}</p>
        {/if}
    </div>
</Modal>

<style>
    .licenses {
        width: min(860px, 84vw);
    }

    pre {
        margin: 0;
        font-family: monospace;
        font-size: var(--font-xs);
        line-height: 1.5;
        white-space: pre-wrap;
        overflow-wrap: break-word;
        color: var(--text-secondary);
    }

    .notice {
        margin: 0;
        color: var(--text-secondary);
    }
</style>
