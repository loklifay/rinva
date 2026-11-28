<script lang="ts">
    import TagInput from './TagInput.svelte';

    interface Props {
        value?: string[];
        partial?: string[];
        suggestions?: string[];
        disabled?: boolean;
    }

    let {
        value = $bindable(['sea', 'sunset']),
        partial = $bindable([]),
        suggestions = [],
        disabled = false
    }: Props = $props();
</script>

<TagInput
    {value}
    {partial}
    {suggestions}
    label="Keywords"
    placeholder="Enter or comma"
    promoteLabel="Make common"
    {disabled}
    onchange={(next, nextPartial) => {
        value = next;
        partial = nextPartial;
    }}
/>
