<script lang="ts">
    import ExifPanel from './ExifPanel.svelte';

    interface Props {
        visible?: boolean;
        triggerRename?: number;
    }

    let { visible = true, triggerRename = 0 }: Props = $props();
</script>

{#if visible}
    <aside class="sidebar">
        <ExifPanel {triggerRename} />
    </aside>
{/if}

<style>
    .sidebar {
        width: 100%;
        flex-shrink: 0;
        display: flex;
        flex-direction: column;
    }
</style>
