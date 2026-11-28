<script lang="ts">
    import DesignerMode from '#lib/components/designer/DesignerMode.svelte';
    import ToastContainer from '#lib/components/ui/ToastContainer.svelte';
    import UnifiedContextMenu from '#lib/components/ui/UnifiedContextMenu.svelte';

    interface Props {
        image: string;
        width: number;
        height: number;
    }

    let { image, width, height }: Props = $props();
</script>

<DesignerMode
    imageData={image}
    imagePath="C:\visual\fixture.png"
    imageName="fixture.png"
    {width}
    {height}
/>
<ToastContainer />
<UnifiedContextMenu />
