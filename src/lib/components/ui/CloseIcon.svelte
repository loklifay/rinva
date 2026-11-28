<script lang="ts">
    interface Props {
        size?: number;
        class?: string;
    }

    let { size = 16, class: className = '' }: Props = $props();
</script>

<svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    class={className}
>
    <path d="M18 6L6 18M6 6l12 12" />
</svg>
