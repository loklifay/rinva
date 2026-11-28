<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { errorText } from '#lib/errors.js';
    import { displayNameOf } from '#lib/paths.js';
    import type { FileFailure } from '#lib/services/tauri/index.js';

    interface Props {
        failures: FileFailure[];
    }

    let { failures }: Props = $props();
</script>

{#if failures.length > 0}
    <section class="failures" role="status">
        <h3 class="failures-title">
            {$t('batch.failuresTitle', { values: { count: failures.length } })}
        </h3>
        <ul class="failures-list">
            {#each failures as failure (failure.path)}
                <li class="failure" title={failure.path}>
                    <span class="failure-name">{displayNameOf(failure.path)}</span>
                    <span class="failure-reason">{errorText(failure.error)}</span>
                </li>
            {/each}
        </ul>
    </section>
{/if}

<style>
    .failures {
        margin-top: var(--space-md);
    }

    .failures-title {
        margin: 0 0 var(--space-xs);
        font-size: var(--font-md);
        font-weight: normal;
        color: var(--danger);
    }

    .failures-list {
        max-height: 160px;
        margin: 0;
        padding: 0;
        list-style: none;
        overflow-y: auto;
    }

    .failure {
        display: flex;
        flex-direction: column;
        padding: var(--space-2xs) 0;
        border-bottom: 1px solid var(--border);
        font-size: var(--font-sm);
    }

    .failure-name {
        color: var(--text-primary);
    }

    .failure-reason {
        color: var(--text-secondary);
        font-size: var(--font-xs);
    }
</style>
