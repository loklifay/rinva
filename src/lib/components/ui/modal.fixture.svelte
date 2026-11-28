<script lang="ts">
    import type { IconName } from '#lib/icons.js';
    import Modal from './Modal.svelte';

    interface Props {
        open?: boolean;
        icon?: IconName;
        tone?: 'neutral' | 'warning' | 'danger';
        busy?: boolean;
        busyLabel?: string;
        busyProgress?: number;
        pickThrough?: (event: MouseEvent) => void;
        onclose?: () => void;
        withAside?: boolean;
        asideOpen?: boolean;
    }

    let {
        open = $bindable(true),
        icon,
        tone,
        busy = false,
        busyLabel,
        busyProgress,
        pickThrough,
        onclose,
        withAside = false,
        asideOpen = $bindable(false)
    }: Props = $props();
</script>

{#snippet asidePanel()}
    <button>Option</button>
{/snippet}

<Modal
    bind:open
    title="Settings"
    {icon}
    {tone}
    {busy}
    {busyLabel}
    {busyProgress}
    {pickThrough}
    {onclose}
    aside={withAside ? asidePanel : undefined}
    bind:asideOpen
    asideLabel="Options"
>
    <p>Window content</p>
    {#snippet footer()}
        <button>Done</button>
    {/snippet}
</Modal>
