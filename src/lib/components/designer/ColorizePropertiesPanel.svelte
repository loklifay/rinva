<script lang="ts">
    import { Button, Icon, Slider, Switch } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { ColorizeMask, HistoryActionOptions, Layer } from '#lib/types/designer.js';
    import { COLORIZE_GAP_MAX } from './colorizeMask';
    import { editColorizeMask, type ColorizeOp } from './colorizeOps';
    import { whenIdle } from './designerCommands';

    interface Props {
        layer: Layer & { colorize: ColorizeMask };
        /** Refresh and Apply go through the mode because refresh waits for the backend. */
        onColorizeOp?: (op: ColorizeOp) => void;
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
    }

    let { layer, onColorizeOp, onHistory }: Props = $props();

    const mask = $derived(layer.colorize);

    function history(action: string, options?: HistoryActionOptions) {
        onHistory?.(action, options);
    }

    const setGap = whenIdle((gap: number) =>
        editColorizeMask(layer.id, { gap }, history, `colorizeGap:${layer.id}`)
    );

    const setShowHints = whenIdle((showHints: boolean) =>
        editColorizeMask(layer.id, { showHints }, history)
    );

    const toggleTransparent = whenIdle((color: string) =>
        editColorizeMask(
            layer.id,
            { transparent: mask.transparent === color ? null : color },
            history
        )
    );
</script>

<section class="colorize-properties" aria-label={$t('designer.colorize.title')}>
    <div class="title">
        <Icon name="palette" size={14} strokeWidth={1.5} />
        <span>{$t('designer.colorize.title')}</span>
    </div>

    <Switch
        checked={mask.showHints}
        label={$t('designer.colorize.showHints')}
        onchange={setShowHints}
    />
    <Slider
        value={mask.gap}
        min={0}
        max={COLORIZE_GAP_MAX}
        label={$t('designer.colorize.gap')}
        layout="inline"
        format={(value) => `${value} px`}
        onchange={setGap}
    />

    {#if mask.colors.length > 0}
        <span class="label">{$t('designer.colorize.transparent')}</span>
        <div class="colors" role="group" aria-label={$t('designer.colorize.transparent')}>
            {#each mask.colors as color (color)}
                <button
                    class="color"
                    class:transparent={mask.transparent === color}
                    style:background-color={color}
                    title={color}
                    aria-label={color}
                    aria-pressed={mask.transparent === color}
                    onclick={() => toggleTransparent(color)}
                >
                    {#if mask.transparent === color}
                        <Icon name="eyeOff" size={12} strokeWidth={2} />
                    {/if}
                </button>
            {/each}
        </div>
    {:else}
        <span class="hint">{$t('designer.colorize.empty')}</span>
    {/if}

    <div class="actions">
        <Button size="sm" onclick={() => onColorizeOp?.('update')}>
            <Icon name="refresh" size={14} strokeWidth={1.5} />
            <span>{$t('designer.colorize.update')}</span>
        </Button>
        <Button size="sm" disabled={!mask.result} onclick={() => onColorizeOp?.('apply')}>
            <Icon name="check" size={14} strokeWidth={1.5} />
            <span>{$t('designer.colorize.apply')}</span>
        </Button>
    </div>
</section>

<style>
    .colorize-properties {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .title {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        color: var(--fullscreen-text);
    }

    .label,
    .hint {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .colors {
        display: grid;
        grid-template-columns: repeat(8, 1fr);
        gap: var(--space-3xs);
    }

    .color {
        display: flex;
        align-items: center;
        justify-content: center;
        aspect-ratio: 1;
        padding: 0;
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-sm);
        cursor: pointer;
        color: var(--on-dark-strong);
    }

    .color:hover {
        border-color: var(--on-dark-border-bright);
    }

    .color:focus-visible {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: 1px;
    }

    .color.transparent {
        outline: 1px dashed var(--on-dark-strong);
        outline-offset: 1px;
    }

    .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-2xs);
    }
</style>
