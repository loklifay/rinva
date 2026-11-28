<script lang="ts">
    import { Button, Icon, Modal } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import CorrectionControls from '../CorrectionControls.svelte';
    import { correctionIcon } from '../designerMenus';
    import {
        correctionLabelKey,
        defaultCorrection,
        type Correction,
        type CorrectionKind
    } from '../corrections';
    import type { ChannelHistograms } from './auto';
    import type { Rgb } from '../colorRange';
    import { documentPick } from '../documentPick.svelte';

    interface Props {
        /** Correction or filter being edited; `null` means the dialog is closed. */
        kind: CorrectionKind | null;
        /** Correction the dialog opens with; for an adjustment layer, its current settings. */
        initial?: Correction | null;
        onpreview: (adjustment: Correction) => void;
        oncommit: (adjustment: Correction) => void;
        oncancel: () => void;
        /** Histograms of the edited data for the auto modes; without them there is no Auto row. */
        histograms?: () => ChannelHistograms | null;
        /**
         * The edit is written into the active layer's pixels, and the dialog shows whether the
         * selection limits it. For an adjustment layer the mask defines the area.
         */
        editsLayerPixels?: boolean;
        /**
         * Colour under a browser point, for the eyedroppers. With it, a click outside the dialog
         * samples the document instead of closing the dialog; without it there are no eyedroppers.
         */
        sampleAt?: (clientX: number, clientY: number) => Rgb | null;
    }

    let {
        kind,
        initial = null,
        onpreview,
        oncommit,
        oncancel,
        histograms,
        editsLayerPixels = false,
        sampleAt
    }: Props = $props();

    /** Only hue/saturation has eyedroppers, so only it needs click-through. */
    const picking = $derived(sampleAt !== undefined && kind === 'hueSaturation');

    /** A click outside the dialog goes to the armed eyedropper and is ignored otherwise. */
    function pickThrough(event: MouseEvent): void {
        if (!sampleAt) return;
        const picked = documentPick.press(() => sampleAt(event.clientX, event.clientY), event);
        if (picked) documentPick.release(picked);
    }

    /** Minimum milliseconds between preview recomputations; a new value replaces a pending one. */
    const PREVIEW_INTERVAL = 120;

    /** A `kind` change resets the correction; edits persist until the next change. */
    let adjustment = $derived<Correction | null>(
        kind ? (initial ?? defaultCorrection(kind)) : null
    );
    let pending: Correction | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastPreview = 0;
    /** The source is fixed while the dialog is open, so histograms are computed once. */
    let sourceHistograms: ChannelHistograms | null = null;

    const hasSelection = $derived(designerStore.state.selection !== null);

    function cachedHistograms(): ChannelHistograms | null {
        sourceHistograms ??= histograms?.() ?? null;
        return sourceHistograms;
    }

    $effect(() => {
        void kind;
        return () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            pending = null;
            sourceHistograms = null;
        };
    });

    function runPreview(): void {
        timer = null;
        lastPreview = performance.now();
        if (pending) onpreview(pending);
        pending = null;
    }

    function schedulePreview(next: Correction): void {
        adjustment = next;
        pending = next;
        if (timer !== null) return;
        timer = setTimeout(
            runPreview,
            Math.max(0, lastPreview + PREVIEW_INTERVAL - performance.now())
        );
    }

    function flush(): void {
        if (timer !== null) clearTimeout(timer);
        runPreview();
    }

    function apply(): void {
        if (!adjustment) return;
        flush();
        oncommit(adjustment);
    }

    function reset(): void {
        if (!kind) return;
        schedulePreview(defaultCorrection(kind));
    }
</script>

<Modal
    open={kind !== null}
    title={kind ? $t(correctionLabelKey(kind)) : ''}
    icon={adjustment ? correctionIcon(adjustment) : undefined}
    onclose={oncancel}
    pickThrough={picking ? pickThrough : undefined}
>
    {#if adjustment}
        <div class="adjustment-body">
            <CorrectionControls
                correction={adjustment}
                onchange={schedulePreview}
                histograms={histograms ? cachedHistograms : undefined}
                {picking}
            />

            {#if editsLayerPixels}
                <div class="scope">
                    <Icon name={hasSelection ? 'selection' : 'layers'} size={14} />
                    <span>
                        {hasSelection
                            ? $t('designer.adjustments.applyToSelection')
                            : $t('designer.adjustments.applyToAll')}
                    </span>
                </div>
            {/if}
        </div>
    {/if}

    {#snippet footer()}
        <Button icon="reset" onclick={reset}>{$t('designer.adjustments.reset')}</Button>
        <Button icon="close" onclick={oncancel}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" onclick={apply}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .adjustment-body {
        --select-border: transparent;
        --select-border-hover: transparent;
        --select-bg: transparent;
        --select-bg-hover: var(--bg-tertiary);

        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        min-width: 340px;
    }

    .scope {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }
</style>
