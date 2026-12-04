<script lang="ts">
    import Magnifier from './Magnifier.svelte';

    interface Props {
        active?: boolean;
        pointer?: { x: number; y: number } | null;
        onActiveChange?: (active: boolean) => void;
    }

    let { active = true, pointer = null, onActiveChange = () => {} }: Props = $props();
</script>

<!-- The container starts at the window edge, so (0, 0) lies inside it. -->
<Magnifier
    imageData="data:image/gif;base64,R0lGODlhAQABAAAAACw="
    geometry={{
        imageWidth: 400,
        imageHeight: 300,
        containerWidth: 800,
        containerHeight: 600,
        containerLeft: 0,
        containerTop: 0,
        fitMode: 'contain',
        zoom: 1,
        panX: 0,
        panY: 0
    }}
    {active}
    {onActiveChange}
    getPointer={() => pointer}
/>
