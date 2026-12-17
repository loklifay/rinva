<script lang="ts">
    import ExifPanel from './ExifPanel.svelte';

    interface Props {
        visible?: boolean;
        renameRequest?: string | null;
        onRenameTaken?: () => void;
    }

    let { visible = true, renameRequest = null, onRenameTaken }: Props = $props();
</script>

{#if visible}
    <aside class="sidebar">
        <ExifPanel {renameRequest} {onRenameTaken} />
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
