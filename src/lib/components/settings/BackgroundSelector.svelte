<script lang="ts" generics="V extends BackgroundSettings">
    import { ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { BackgroundType, BackgroundSettings } from '#lib/types/index.js';

    interface Props {
        /** Other value fields (the designer canvas has more) are left untouched. */
        value: V;
        label: string;
        /** Checkerboard colors for the swatch; defaults to the viewer's checkerboard. */
        checker?: readonly [string, string];
        onchange: (value: V) => void;
    }

    let { value, label, checker, onchange }: Props = $props();

    function handleTypeChange(type: BackgroundType) {
        onchange({ ...value, type });
    }
</script>

<div class="bg-selector">
    <ToggleGroup value={value.type} onchange={handleTypeChange} {label} variant="bare">
        <ToggleOption value="transparent" class="bg-option" title={$t('settings.bgTransparent')}>
            <span class="bg-preview transparent-bg"></span>
        </ToggleOption>
        <ToggleOption value="checkerboard" class="bg-option" title={$t('settings.bgCheckerboard')}>
            <span
                class="bg-preview checkerboard-bg"
                style:--checker-a={checker?.[0]}
                style:--checker-b={checker?.[1]}
            ></span>
        </ToggleOption>
        <ToggleOption value="color" class="bg-option" title={$t('settings.bgColor')}>
            <span class="bg-preview" style:background={value.color}></span>
        </ToggleOption>
    </ToggleGroup>
    {#if value.type === 'color'}
        <input
            type="color"
            class="color-input"
            value={value.color}
            oninput={(event) => onchange({ ...value, color: event.currentTarget.value })}
            aria-label={$t('settings.bgColor')}
        />
    {/if}
</div>

<style>
    .bg-selector {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        flex-wrap: wrap;
    }

    .bg-selector :global(.bg-option) {
        padding: var(--space-3xs);
        border: none;
        border-radius: var(--radius-lg);
        background: transparent;
        cursor: pointer;
    }

    .bg-selector :global(.bg-option .bg-preview) {
        transition:
            transform var(--duration-slow) cubic-bezier(0.34, 1.4, 0.64, 1),
            box-shadow var(--duration-slow);
    }

    .bg-selector :global(.bg-option:hover .bg-preview) {
        transform: scale(1.08);
    }

    .bg-selector :global(.bg-option.active .bg-preview) {
        box-shadow:
            0 0 0 2px var(--settings-card, var(--bg-primary)),
            0 0 0 4px var(--settings-accent, var(--accent));
    }

    .bg-preview {
        display: block;
        width: 30px;
        height: 30px;
        border-radius: var(--radius-md);
        box-shadow: inset 0 0 0 1px rgba(var(--accent-rgb), 0.12);
    }

    .transparent-bg {
        position: relative;
        background: var(--settings-well, var(--bg-tertiary));
    }

    .transparent-bg::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: inherit;
        background: linear-gradient(
            45deg,
            transparent 46%,
            var(--danger) 46%,
            var(--danger) 54%,
            transparent 54%
        );
        opacity: 0.7;
    }

    .checkerboard-bg {
        background: repeating-conic-gradient(
                var(--checker-a, var(--checker-dark)) 0% 25%,
                var(--checker-b, var(--checker-light)) 0% 50%
            )
            50% / 10px 10px;
    }
</style>
