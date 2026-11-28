<script lang="ts">
    import { Button, Modal, NumberField, Slider } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { SelectionModifyKind } from './selection';

    interface Props {
        /** Modification to apply; `null` when the dialog is closed. */
        kind: SelectionModifyKind | null;
        onapply: (kind: SelectionModifyKind, amount: number) => void;
        onclose: () => void;
    }

    let { kind, onapply, onclose }: Props = $props();

    const MAX_AMOUNT = 200;

    let amount = $state(4);

    $effect(() => {
        if (kind) amount = 4;
    });

    function apply() {
        if (!kind || amount <= 0) return;
        onapply(kind, amount);
        onclose();
    }
</script>

<Modal
    open={kind !== null}
    title={kind ? $t(`designer.selection.modify.${kind}`) : ''}
    icon="selection"
    compact
    {onclose}
>
    <div class="modify-form">
        <NumberField
            label={$t('designer.selection.modifyAmount')}
            value={String(amount)}
            min={1}
            max={MAX_AMOUNT}
            onchange={(value) => {
                const parsed = Number(value);
                if (Number.isFinite(parsed)) {
                    amount = Math.max(1, Math.min(MAX_AMOUNT, Math.round(parsed)));
                }
            }}
        />
        <Slider
            value={amount}
            min={1}
            max={64}
            label={$t('designer.selection.modifyAmount')}
            onchange={(value) => (amount = value)}
        />
        {#if kind}
            <p class="hint">{$t(`designer.selection.modifyHint.${kind}`)}</p>
        {/if}
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={onclose}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" onclick={apply}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .modify-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 300px;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }
</style>
