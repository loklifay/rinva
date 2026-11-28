<script lang="ts">
    import { Button, Modal } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { isImageSide } from '#lib/limits.js';
    import type { CanvasResizeOptions } from './documentOps';
    import { untrack } from 'svelte';
    import DocumentSizeForm from './DocumentSizeForm.svelte';
    import { fieldPixels } from './documentSize';

    interface Props {
        open?: boolean;
        width: number;
        height: number;
        /** Values the dialog opens with, from an action step. */
        initial?: CanvasResizeOptions | null;
        onapply: (options: CanvasResizeOptions) => void;
    }

    let { open = $bindable(false), width, height, initial = null, onapply }: Props = $props();

    type Anchor = 0 | 1 | 2;

    let widthInput = $state('');
    let heightInput = $state('');
    let anchorX = $state<Anchor>(1);
    let anchorY = $state<Anchor>(1);

    $effect(() => {
        if (!open) return;
        const preset = untrack(() => initial);
        widthInput = String(preset?.width ?? width);
        heightInput = String(preset?.height ?? height);
        anchorX = preset?.anchorX ?? 1;
        anchorY = preset?.anchorY ?? 1;
    });

    const nextWidth = $derived(fieldPixels(widthInput, width));
    const nextHeight = $derived(fieldPixels(heightInput, height));
    const valid = $derived(isImageSide(nextWidth) && isImageSide(nextHeight));
    const unchanged = $derived(nextWidth === width && nextHeight === height);

    const ANCHORS: { x: Anchor; y: Anchor }[] = [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
        { x: 0, y: 1 },
        { x: 1, y: 1 },
        { x: 2, y: 1 },
        { x: 0, y: 2 },
        { x: 1, y: 2 },
        { x: 2, y: 2 }
    ];

    function anchorLabel(x: Anchor, y: Anchor): string {
        const vertical = ['top', 'middle', 'bottom'][y];
        const horizontal = ['left', 'center', 'right'][x];
        return `${$t(`designer.canvasSize.anchor.${vertical}`)} ${$t(`designer.canvasSize.anchor.${horizontal}`)}`;
    }

    const PREVIEW_SIDE = 96;

    const preview = $derived.by(() => {
        if (!valid) return null;
        const scale = PREVIEW_SIDE / Math.max(nextWidth, nextHeight, width, height);
        const offsetX = ((nextWidth - width) * anchorX) / 2;
        const offsetY = ((nextHeight - height) * anchorY) / 2;
        return {
            frameWidth: nextWidth * scale,
            frameHeight: nextHeight * scale,
            contentWidth: width * scale,
            contentHeight: height * scale,
            contentLeft: offsetX * scale,
            contentTop: offsetY * scale
        };
    });

    function apply() {
        if (!valid || unchanged) return;
        onapply({ width: nextWidth, height: nextHeight, anchorX, anchorY });
        open = false;
    }
</script>

<Modal bind:open title={$t('designer.canvasSize.title')} icon="frame">
    <DocumentSizeForm
        {width}
        {height}
        {widthInput}
        {heightInput}
        onwidth={(value) => (widthInput = value)}
        onheight={(value) => (heightInput = value)}
        hint={$t('designer.canvasSize.hint')}
    >
        <fieldset class="anchor-block">
            <legend class="anchor-legend">{$t('designer.canvasSize.anchorTitle')}</legend>
            <div class="anchor-row">
                <div class="anchor-grid">
                    {#each ANCHORS as cell (`${cell.x},${cell.y}`)}
                        {@const active = cell.x === anchorX && cell.y === anchorY}
                        <button
                            class="anchor-cell"
                            class:active
                            type="button"
                            aria-pressed={active}
                            aria-label={anchorLabel(cell.x, cell.y)}
                            onclick={() => {
                                anchorX = cell.x;
                                anchorY = cell.y;
                            }}
                        >
                            {#if active}
                                <span class="anchor-dot"></span>
                            {/if}
                        </button>
                    {/each}
                </div>

                {#if preview}
                    <div
                        class="preview-frame"
                        style:width="{preview.frameWidth}px"
                        style:height="{preview.frameHeight}px"
                    >
                        <div
                            class="preview-content"
                            style:width="{preview.contentWidth}px"
                            style:height="{preview.contentHeight}px"
                            style:left="{preview.contentLeft}px"
                            style:top="{preview.contentTop}px"
                        ></div>
                    </div>
                {/if}
            </div>
        </fieldset>
    </DocumentSizeForm>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" disabled={!valid || unchanged} onclick={apply}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .anchor-legend {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .anchor-block {
        margin: 0;
        padding: 0;
        border: none;
    }

    .anchor-row {
        display: flex;
        align-items: center;
        gap: var(--space-lg);
        margin-top: var(--space-xs);
        min-height: 104px;
    }

    .anchor-grid {
        display: grid;
        grid-template-columns: repeat(3, 32px);
        gap: 2px;
    }

    .anchor-cell {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 32px;
        height: 32px;
        background: var(--bg-secondary);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        color: var(--text-secondary);
        cursor: pointer;
        transition: background var(--duration-fast);
    }

    .anchor-cell:hover {
        background: var(--bg-tertiary);
    }

    .anchor-cell.active {
        background: var(--accent);
        border-color: var(--accent);
    }

    /* Contrast pair for --accent, which is white in the dark theme. */
    .anchor-dot {
        width: 10px;
        height: 10px;
        border-radius: var(--radius-round);
        background: var(--accent-text);
    }

    /* No overflow: hidden; the part of the old frame sticking out is what gets cropped. */
    .preview-frame {
        position: relative;
        flex-shrink: 0;
        border: 1px solid var(--border-strong);
        background: var(--bg-secondary);
    }

    .preview-content {
        position: absolute;
        background: var(--accent);
        opacity: 0.55;
    }
</style>
