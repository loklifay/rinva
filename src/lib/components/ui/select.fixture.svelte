<script lang="ts">
    import Select from './Select.svelte';

    interface Props {
        value: string;
        options?: { value: string; label: string; disabled?: boolean; sectionStart?: boolean }[];
        onchange?: (value: string) => void;
    }

    let {
        value = $bindable(),
        options = [
            { value: 'system', label: 'System' },
            { value: 'en', label: 'English' },
            { value: 'ru', label: 'Russian' }
        ],
        onchange
    }: Props = $props();
</script>

<Select
    {value}
    {options}
    label="Language"
    onchange={(next) => {
        value = next;
        onchange?.(next);
    }}
/>
