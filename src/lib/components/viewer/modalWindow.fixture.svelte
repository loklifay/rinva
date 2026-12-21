<script lang="ts">
    interface Props {
        open?: boolean;
        leftImagePath?: string;
        leftImageData?: string;
    }

    /** Stands in for a lazily loaded window and shows the comparison source it received. */
    let { open = $bindable(true), leftImagePath = '', leftImageData = '' }: Props = $props();
</script>

{#if open}
    <div class="window-stub">{leftImagePath}|{leftImageData}</div>
{/if}
