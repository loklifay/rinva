<script lang="ts">
    import { icons, type IconDef, type IconName } from '#lib/icons.js';

    interface Props {
        name: IconName;
        size?: number;
        strokeWidth?: number;
        class?: string;
    }

    let { name, size = 18, strokeWidth = 2, class: className }: Props = $props();

    let def = $derived<IconDef>(icons[name]);
</script>

<svg
    width={size}
    height={size}
    viewBox={def.viewBox ?? '0 0 24 24'}
    fill="none"
    stroke="currentColor"
    stroke-width={strokeWidth}
    stroke-linecap="round"
    stroke-linejoin="round"
    style:transform={def.transform}
    class={className}
    aria-hidden="true"
>
    <!-- eslint-disable-next-line svelte/no-at-html-tags -- static markup from the local icon registry -->
    {@html def.body}
</svg>
