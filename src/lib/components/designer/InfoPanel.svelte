<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { Point } from '#lib/types/designer.js';
    import { pixelReadout, type PixelReadout } from './infoReadout';

    interface Props {
        /** RGBA document pixel under the point; `null` when the point is outside the document. */
        sample?: (point: Point) => Uint8ClampedArray | null;
    }

    let { sample }: Props = $props();

    const cursor = $derived(designerStore.state.cursor);
    const measure = $derived(designerStore.state.toolMeasure);
    const selectionBounds = $derived(designerStore.state.selection?.bounds ?? null);
    const width = $derived(designerStore.state.canvasWidth);
    const height = $derived(designerStore.state.canvasHeight);
    const fromComposite = $derived(designerStore.state.toolOptions.sampleAllLayers);

    let readout = $state<PixelReadout | null>(null);

    /**
     * The pixel is read once per frame and only while the tab is visible. An edit under a still
     * cursor arrives as a revision whose flatten reaches the canvas on the next frame.
     */
    $effect(() => {
        const at = cursor;
        void designerStore.state.revision;
        void designerStore.state.activeLayerId;
        void fromComposite;
        if (!at || !sample) {
            readout = null;
            return;
        }
        const frame = requestAnimationFrame(() => {
            const rgba = sample(at);
            readout = rgba ? pixelReadout(rgba) : null;
        });
        return () => cancelAnimationFrame(frame);
    });

    const size = $derived(measure ?? selectionBounds);

    function px(value: number): string {
        return `${Math.round(value)}`;
    }
</script>

<div class="info-panel">
    <section class="info-block" aria-label={$t('designer.info.color')}>
        <div class="info-head">
            <span
                class="swatch"
                style:background-color={readout ? readout.hex : 'transparent'}
                aria-hidden="true"
            ></span>
            <span class="info-caption">
                {fromComposite
                    ? $t('designer.info.sourceComposite')
                    : $t('designer.info.sourceLayer')}
            </span>
        </div>
        <dl class="info-grid">
            <dt>R</dt>
            <dd>{readout?.fields.red ?? '—'}</dd>
            <dt>H</dt>
            <dd>{readout ? `${readout.fields.hue}°` : '—'}</dd>
            <dt>G</dt>
            <dd>{readout?.fields.green ?? '—'}</dd>
            <dt>S</dt>
            <dd>{readout ? `${readout.fields.saturation}%` : '—'}</dd>
            <dt>B</dt>
            <dd>{readout?.fields.blue ?? '—'}</dd>
            <dt>B</dt>
            <dd>{readout ? `${readout.fields.brightness}%` : '—'}</dd>
            <dt>HEX</dt>
            <dd>{readout?.hex ?? '—'}</dd>
            <dt>A</dt>
            <dd>{readout ? `${readout.alpha}%` : '—'}</dd>
        </dl>
    </section>

    <section class="info-block" aria-label={$t('designer.info.position')}>
        <dl class="info-grid">
            <dt>X</dt>
            <dd>{cursor ? `${cursor.x} px` : '—'}</dd>
            <dt>{$t('designer.info.width')}</dt>
            <dd>{size ? `${px(size.width)} px` : '—'}</dd>
            <dt>Y</dt>
            <dd>{cursor ? `${cursor.y} px` : '—'}</dd>
            <dt>{$t('designer.info.height')}</dt>
            <dd>{size ? `${px(size.height)} px` : '—'}</dd>
            {#if measure?.angle != null}
                <dt>{$t('designer.info.angle')}</dt>
                <dd>{measure.angle.toFixed(1)}°</dd>
            {/if}
        </dl>
    </section>

    <section class="info-block" aria-label={$t('designer.info.document')}>
        <dl class="info-grid wide">
            <dt>{$t('designer.info.document')}</dt>
            <dd>{width} × {height} px</dd>
        </dl>
    </section>
</div>

<style>
    .info-panel {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        padding: var(--space-sm) var(--space-md);
        color: var(--fullscreen-text);
        font-size: var(--font-sm);
    }

    .info-block + .info-block {
        padding-top: var(--space-sm);
        border-top: 1px solid var(--on-dark-border-soft);
    }

    .info-head {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        margin-bottom: var(--space-2xs);
    }

    .swatch {
        width: 14px;
        height: 14px;
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-sm);
    }

    .info-caption {
        color: var(--fullscreen-text-muted);
        font-size: var(--font-xs);
    }

    .info-grid {
        display: grid;
        grid-template-columns: auto 1fr auto 1fr;
        column-gap: var(--space-sm);
        row-gap: var(--space-2xs);
        margin: 0;
    }

    .info-grid.wide {
        grid-template-columns: auto 1fr;
    }

    dt {
        color: var(--fullscreen-text-muted);
    }

    dd {
        margin: 0;
        font-family: monospace;
        font-variant-numeric: tabular-nums;
    }
</style>
