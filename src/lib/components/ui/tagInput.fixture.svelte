<script lang="ts">
    import TagInput from './TagInput.svelte';

    interface Props {
        value?: string[];
        partial?: string[];
        suggestions?: string[];
        disabled?: boolean;
        label?: string;
    }

    let {
        value = $bindable(['sea', 'sunset']),
        partial = $bindable([]),
        suggestions = [],
        disabled = false,
        label = 'Keywords'
    }: Props = $props();
</script>

<TagInput
    {value}
    {partial}
    {suggestions}
    {label}
    placeholder="Enter or comma"
    promoteLabel="Make common"
    {disabled}
    onchange={(next, nextPartial) => {
        value = next;
        partial = nextPartial;
    }}
/>
