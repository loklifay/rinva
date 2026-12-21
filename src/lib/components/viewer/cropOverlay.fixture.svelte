<script lang="ts">
    import CropOverlay from './CropOverlay.svelte';

    interface Props {
        onApply?: (...box: number[]) => void;
        zoom?: number;
    }

    let { onApply, zoom = 1 }: Props = $props();

    let source = $state<string | null>('C:/photos/a.jpg');
    let size = $state({ width: 400, height: 300 });

    /** The canvas moved on to another file, or `null` while its frame loads. */
    export function show(next: string | null, width = size.width, height = size.height): void {
        source = next;
        size = { width, height };
    }
</script>

<CropOverlay
    active
    {source}
    {onApply}
    geometry={{
        imageWidth: size.width,
        imageHeight: size.height,
        containerWidth: 800,
        containerHeight: 600,
        containerLeft: 0,
        containerTop: 0,
        fitMode: 'contain',
        zoom,
        panX: 0,
        panY: 0
    }}
/>
