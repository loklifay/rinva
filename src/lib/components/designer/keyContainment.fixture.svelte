<script lang="ts">
    import { containKeydown } from './designerKeys';

    interface Props {
        onkey: (key: string) => void;
    }

    let { onkey }: Props = $props();

    let root: HTMLDivElement | undefined = $state();

    $effect(() => {
        const element = root;
        if (!element) return;
        return containKeydown(element);
    });
</script>

<div bind:this={root} class="designer-root">
    <button class="control" onkeydown={(event) => onkey(event.key)}>Layer</button>
</div>
