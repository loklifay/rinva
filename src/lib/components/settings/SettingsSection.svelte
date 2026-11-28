<script lang="ts">
    import type { Snippet } from 'svelte';
    import { Icon } from '#lib/components/ui/index.js';
    import type { IconName } from '#lib/icons.js';

    interface Props {
        /** Settings search locates the group by this heading text. */
        title: string;
        icon: IconName;
        /** Spans the full page width instead of one column. */
        wide?: boolean;
        actions?: Snippet;
        children: Snippet;
    }

    let { title, icon, wide = false, actions, children }: Props = $props();
</script>

<section class="settings-section" class:wide>
    <header class="section-header">
        <span class="section-badge">
            <Icon name={icon} size={16} strokeWidth={1.75} />
        </span>
        <h3>{title}</h3>
        {#if actions}
            <div class="section-actions">{@render actions()}</div>
        {/if}
    </header>
    <div class="section-body">
        {@render children()}
    </div>
</section>
