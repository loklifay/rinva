<script lang="ts">
    import Button from './Button.svelte';
    import CloseButton from './CloseButton.svelte';
    import Icon from './Icon.svelte';
    import IconButton from './IconButton.svelte';

    interface Props {
        disabled?: boolean;
        /** Toggle in the on state; `undefined` means a plain button. */
        active?: boolean;
        onclick?: () => void;
    }

    let { disabled = false, active, onclick }: Props = $props();
</script>

<Button variant="primary" {disabled} onclick={() => onclick?.()}>Save</Button>

<IconButton
    title="Rotate"
    label="Rotate photo clockwise"
    {disabled}
    {active}
    onclick={() => onclick?.()}
>
    <Icon name="rotateRight" size={16} />
</IconButton>

<CloseButton size={28} {disabled} onclick={() => onclick?.()} />
