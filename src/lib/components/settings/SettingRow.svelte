<script lang="ts">
    import type { Snippet } from 'svelte';

    interface Props {
        label: string;
        description?: string;
        /** Describes the selected option and changes with it. */
        dynamic?: boolean;
        /** Places the control below the label instead of on the right. */
        stacked?: boolean;
        children: Snippet;
    }

    let { label, description, dynamic = false, stacked = false, children }: Props = $props();
</script>

<div class="setting-row" class:stacked>
    <div class="setting-info">
        <span class="setting-label">{label}</span>
        {#if description}
            <span class="setting-desc" class:dynamic>{description}</span>
        {/if}
    </div>
    <div class="setting-control">
        {@render children()}
    </div>
</div>
