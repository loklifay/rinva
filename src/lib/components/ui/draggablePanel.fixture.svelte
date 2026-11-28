<script lang="ts">
    import DraggablePanel from './DraggablePanel.svelte';

    interface Props {
        /** A press that reached the canvas containing the panel. */
        onsurfacepointerdown: () => void;
        width?: number;
        onWidthChange?: (width: number) => void;
    }

    let { onsurfacepointerdown, width = 320, onWidthChange }: Props = $props();
</script>

<div class="surface" role="none" onpointerdown={onsurfacepointerdown}>
    <DraggablePanel
        panelId="colorPicker"
        title="Eyedropper"
        position="top-right"
        {width}
        minWidth={280}
        maxWidth={560}
        {onWidthChange}
    >
        <span class="content">content</span>
    </DraggablePanel>
</div>
