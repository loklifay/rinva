<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { IconButton, StepperArrows } from '#lib/components/ui/index.js';

    /** The owner derives the second side from the aspect ratio, which differs per window. */
    interface Props {
        width: number;
        height: number;
        linked: boolean;
        max: number;
        onwidth: (value: number) => void;
        onheight: (value: number) => void;
        onlink: (linked: boolean) => void;
    }

    let { width, height, linked, max, onwidth, onheight, onlink }: Props = $props();

    const uid = $props.id();
</script>

{#snippet dimension(id: string, label: string, value: number, onvalue: (value: number) => void)}
    <label class="dimension" for={id}>
        <span class="modal-caption">{label}</span>
        <span class="dimension-value modal-number modal-underline">
            <input
                {id}
                type="number"
                {value}
                min="1"
                {max}
                oninput={(event) => onvalue(parseInt(event.currentTarget.value) || 0)}
            />
            <span class="modal-number-suffix">
                px
                <StepperArrows
                    increaseLabel={$t('common.increase')}
                    decreaseLabel={$t('common.decrease')}
                    onstep={(delta) => onvalue(Math.min(max, Math.max(1, value + delta)))}
                />
            </span>
        </span>
    </label>
{/snippet}

<div class="dimensions">
    {@render dimension(`${uid}-width`, $t('resize.width'), width, onwidth)}

    <IconButton
        class="link-btn"
        active={linked}
        onclick={() => onlink(!linked)}
        title={linked ? $t('resize.unlinkAspect') : $t('resize.linkAspect')}
    >
        <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
        >
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
            {#if !linked}
                <line x1="4" y1="4" x2="20" y2="20" />
            {/if}
        </svg>
    </IconButton>

    {@render dimension(`${uid}-height`, $t('resize.height'), height, onheight)}
</div>

<style>
    .dimensions {
        display: grid;
        grid-template-columns: 1fr auto 1fr;
        align-items: end;
        gap: var(--space-md);
    }

    .dimension {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: var(--space-2xs);
        min-width: 0;
        text-align: center;
    }

    .dimension-value {
        padding-bottom: var(--space-2xs);
    }

    .dimension-value input {
        font-size: var(--font-2xl);
    }

    .dimensions :global(.link-btn) {
        --icon-btn-fg: var(--text-muted);
        --icon-btn-fg-hover: var(--text-primary);
        --icon-btn-bg-hover: var(--modal-well);
        --icon-btn-fg-active: var(--accent);
        --icon-btn-bg-active: transparent;
        --icon-btn-radius: var(--radius-pill);

        margin-bottom: var(--space-3xs);
    }
</style>
