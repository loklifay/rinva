<script lang="ts">
    /**
     * Label as wide as the longest variant: all variants are stacked invisibly in the same
     * cell, so the button width does not change on selection and wrap the options bar.
     */
    interface Props {
        text: string;
        /** Every label the owner can show, including `text`. */
        variants: readonly string[];
    }

    let { text, variants }: Props = $props();

    const reserve = $derived([...new Set(variants)]);
</script>

<span class="stable-label">
    {#each reserve as variant (variant)}
        <span class="stable-label-reserve" aria-hidden="true">{variant}</span>
    {/each}
    <span class="stable-label-text">{text}</span>
</span>

<style>
    /* Width cap for long user-given names such as brush presets. */
    .stable-label {
        display: inline-grid;
        min-width: 0;
        max-width: var(--stable-label-max-width, 12rem);
        text-align: left;
    }

    .stable-label > span {
        grid-area: 1 / 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .stable-label-reserve {
        visibility: hidden;
    }
</style>
