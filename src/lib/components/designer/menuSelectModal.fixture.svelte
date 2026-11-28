<script lang="ts">
    import { Modal, UnifiedContextMenu } from '#lib/components/ui/index.js';
    import MenuSelect from './MenuSelect.svelte';

    interface Props {
        onchange: (value: string) => void;
        onclose: () => void;
    }

    let { onchange, onclose }: Props = $props();

    let value = $state('normal');
    let open = $state(true);
</script>

<Modal bind:open title="Layer style" {onclose}>
    <MenuSelect
        label="Blend mode"
        {value}
        options={[
            { value: 'normal', label: 'Normal' },
            { value: 'multiply', label: 'Multiply', sectionStart: true },
            { value: 'screen', label: 'Screen' }
        ]}
        onchange={(next) => {
            value = next;
            onchange(next);
        }}
    />
</Modal>
<UnifiedContextMenu />
