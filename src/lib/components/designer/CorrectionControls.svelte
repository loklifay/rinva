<script lang="ts">
    import AdjustmentControls from './adjustments/AdjustmentControls.svelte';
    import type { ChannelHistograms } from './adjustments/auto';
    import FilterControls from './filters/FilterControls.svelte';
    import FillControls from './FillControls.svelte';
    import { isFill, isFilter, type Correction } from './corrections';

    /** Adjustment, filter or fill settings shared by the adjustment dialog and Properties tab. */
    interface Props {
        correction: Correction;
        onchange: (correction: Correction) => void;
        histograms?: () => ChannelHistograms | null;
        /** Whether the host samples the document for the adjustment eyedroppers. */
        picking?: boolean;
    }

    let { correction, onchange, histograms, picking = false }: Props = $props();
</script>

{#if isFilter(correction)}
    <FilterControls filter={correction} {onchange} />
{:else if isFill(correction)}
    <FillControls fill={correction} {onchange} />
{:else}
    <AdjustmentControls adjustment={correction} {onchange} {histograms} {picking} />
{/if}
