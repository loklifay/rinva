<script lang="ts">
    import ToggleGroup from './ToggleGroup.svelte';
    import ToggleOption from './ToggleOption.svelte';

    interface Props {
        value: string;
        options?: string[];
        disabled?: string[];
        textIndicator?: boolean;
        prominent?: boolean;
        onchange?: (value: string) => void;
    }

    let {
        value = $bindable(),
        options = ['first', 'second', 'third'],
        disabled = [],
        textIndicator = false,
        prominent = false,
        onchange
    }: Props = $props();

    let hidden = $state<string[]>([]);
    const shown = $derived(options.filter((option) => !hidden.includes(option)));

    /** Removes an option after mount, to test unregistration from the group. */
    export function hide(option: string): void {
        hidden = [...hidden, option];
    }
</script>

<ToggleGroup
    {value}
    onchange={(next) => {
        value = next;
        onchange?.(next);
    }}
    label="Test group"
    {textIndicator}
    {prominent}
>
    {#each shown as option (option)}
        <ToggleOption value={option} disabled={disabled.includes(option)}>{option}</ToggleOption>
    {/each}
</ToggleGroup>
