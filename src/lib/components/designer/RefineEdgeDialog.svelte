<script lang="ts">
    import { Button, Modal, Select, Slider, Switch } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import {
        REFINE_EDGE_DEFAULTS,
        REFINE_FEATHER_MAX,
        REFINE_RADIUS_MAX,
        type RefineEdgeApply,
        type RefineEdgeOptions,
        type RefineEdgeOutput,
        type RefineEdgeTargets
    } from './selection/refineEdge';

    interface Props {
        /** Available output targets; `null` when the dialog is closed. */
        targets: RefineEdgeTargets | null;
        onpreview: (options: RefineEdgeOptions) => void;
        onapply: (apply: RefineEdgeApply) => Promise<void>;
        onclose: () => void;
    }

    let { targets, onpreview, onapply, onclose }: Props = $props();

    const DEFAULT_DECONTAMINATE = 100;

    let options = $state<RefineEdgeOptions>({ ...REFINE_EDGE_DEFAULTS });
    let output = $state<RefineEdgeOutput>('selection');
    let decontaminate = $state(false);
    let amount = $state(DEFAULT_DECONTAMINATE);
    let busy = $state(false);

    $effect(() => {
        if (!targets) return;
        onpreview({ ...options });
    });

    const outputOptions = $derived<{ value: RefineEdgeOutput; label: string; disabled: boolean }[]>(
        [
            {
                value: 'selection',
                label: $t('designer.refineEdge.outputSelection'),
                disabled: decontaminate
            },
            {
                value: 'layerMask',
                label: $t('designer.refineEdge.outputLayerMask'),
                disabled: decontaminate || !targets?.layerMask
            },
            {
                value: 'newLayerWithMask',
                label: $t('designer.refineEdge.outputNewLayer'),
                disabled: !targets?.newLayer
            }
        ]
    );

    const effectiveOutput = $derived(
        outputOptions.find((option) => option.value === output && !option.disabled)?.value ??
            outputOptions.find((option) => !option.disabled)?.value ??
            'selection'
    );

    async function apply() {
        if (!targets || busy) return;
        busy = true;
        try {
            await onapply({
                options: { ...options },
                output: effectiveOutput,
                decontaminate: decontaminate && targets.newLayer ? amount : null
            });
        } finally {
            busy = false;
        }
        onclose();
    }

    function reset() {
        options = { ...REFINE_EDGE_DEFAULTS };
    }
</script>

<Modal
    open={targets !== null}
    title={$t('designer.refineEdge.title')}
    icon="mask"
    {busy}
    busyLabel={$t('designer.refineEdge.busy')}
    {onclose}
>
    <div class="refine-form">
        <section class="group">
            <h3>{$t('designer.refineEdge.edgeDetection')}</h3>
            <Slider
                value={options.radius}
                min={0}
                max={REFINE_RADIUS_MAX}
                label={$t('designer.refineEdge.radius')}
                format={(v) => `${v} px`}
                resetValue={0}
                onchange={(value) => (options.radius = value)}
            />
            <Switch
                checked={options.smartRadius}
                label={$t('designer.refineEdge.smartRadius')}
                disabled={options.radius === 0}
                onchange={(checked) => (options.smartRadius = checked)}
            />
        </section>

        <section class="group">
            <h3>{$t('designer.refineEdge.globalRefinements')}</h3>
            <Slider
                value={options.smooth}
                min={0}
                max={100}
                label={$t('designer.refineEdge.smooth')}
                resetValue={0}
                onchange={(value) => (options.smooth = value)}
            />
            <Slider
                value={options.feather}
                min={0}
                max={REFINE_FEATHER_MAX}
                step={0.5}
                label={$t('designer.refineEdge.feather')}
                format={(v) => `${v} px`}
                resetValue={0}
                onchange={(value) => (options.feather = value)}
            />
            <Slider
                value={options.contrast}
                min={0}
                max={100}
                label={$t('designer.refineEdge.contrast')}
                format={(v) => `${v}%`}
                resetValue={0}
                onchange={(value) => (options.contrast = value)}
            />
            <Slider
                value={options.shiftEdge}
                min={-100}
                max={100}
                label={$t('designer.refineEdge.shiftEdge')}
                format={(v) => `${v}%`}
                resetValue={0}
                onchange={(value) => (options.shiftEdge = value)}
            />
        </section>

        <section class="group">
            <h3>{$t('designer.refineEdge.outputSettings')}</h3>
            <Switch
                checked={decontaminate}
                label={$t('designer.refineEdge.decontaminate')}
                description={$t('designer.refineEdge.decontaminateHint')}
                disabled={!targets?.newLayer}
                onchange={(checked) => (decontaminate = checked)}
            />
            {#if decontaminate}
                <Slider
                    value={amount}
                    min={0}
                    max={100}
                    label={$t('designer.refineEdge.amount')}
                    format={(v) => `${v}%`}
                    resetValue={DEFAULT_DECONTAMINATE}
                    onchange={(value) => (amount = value)}
                />
            {/if}
            <div class="row">
                <span class="row-label">{$t('designer.refineEdge.output')}</span>
                <Select
                    value={effectiveOutput}
                    options={outputOptions}
                    label={$t('designer.refineEdge.output')}
                    onchange={(value) => (output = value)}
                    class="row-control"
                />
            </div>
        </section>

        <p class="hint">{$t('designer.refineEdge.hint')}</p>
    </div>

    {#snippet footer()}
        <Button icon="reset" onclick={reset} disabled={busy}>
            {$t('designer.adjustments.reset')}
        </Button>
        <Button icon="close" onclick={onclose} disabled={busy}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" onclick={apply} disabled={busy}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .refine-form {
        --select-border: transparent;
        --select-border-hover: transparent;
        --select-bg: transparent;
        --select-bg-hover: var(--bg-tertiary);

        display: flex;
        flex-direction: column;
        gap: var(--space-lg);
        min-width: 340px;
    }

    .group {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    h3 {
        margin: 0;
        font-size: var(--font-md);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }

    .row {
        display: flex;
        align-items: center;
        gap: var(--space-md);
    }

    .row-label {
        flex: 0 0 auto;
        min-width: 120px;
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .row :global(.row-control) {
        flex: 1;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
        line-height: 1.5;
    }
</style>
