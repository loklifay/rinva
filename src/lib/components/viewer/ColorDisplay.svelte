<script lang="ts">
    import { onDestroy } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import type { ColorData } from './colorTracking.svelte';
    import { colorHex, colorRgba, colorValues } from './colorFormats';

    interface Props {
        color: ColorData | null;
        activationMode: 'hold' | 'toggle';
        shortcutKey: string;
    }

    let { color, activationMode, shortcutKey }: Props = $props();

    let copiedValue = $state<string | null>(null);
    let copiedTimeout: ReturnType<typeof setTimeout> | null = null;

    const values = $derived(color ? colorValues(color) : []);

    async function copyValue(value: string) {
        try {
            await navigator.clipboard.writeText(value);
            if (copiedTimeout) clearTimeout(copiedTimeout);
            copiedValue = value;
            copiedTimeout = setTimeout(() => {
                copiedValue = null;
            }, 1500);
        } catch (e) {
            console.error('Failed to copy:', e);
        }
    }

    onDestroy(() => {
        if (copiedTimeout) clearTimeout(copiedTimeout);
    });
</script>

{#if color}
    <!-- Not a live region: the value changes up to twenty times per second. -->
    <div class="color-preview">
        <div class="color-swatch">
            <div class="color-swatch-fill" style:background-color={colorRgba(color)}></div>
        </div>
        <div class="color-main-value">
            <!-- RGB under zero alpha is residue of the source image, not a visible color. -->
            {#if color.a === 0}
                <span class="hex-value transparent">{$t('colorPicker.transparent')}</span>
            {:else}
                <span class="hex-value">{colorHex(color)}</span>
            {/if}
        </div>
    </div>

    <div class="color-values">
        {#each values as { label, value } (label)}
            <button
                class="color-value"
                class:copied={copiedValue === value}
                onclick={() => copyValue(value)}
                onmousedown={(e) => e.preventDefault()}
                title={$t('colorPicker.clickToCopy')}
            >
                <span class="value-label">{label}</span>
                <span class="value-text">
                    {#if copiedValue === value}
                        <svg
                            class="check-icon"
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                        >
                            <path d="M20 6L9 17l-5-5" />
                        </svg>
                    {/if}
                    {value}
                </span>
            </button>
        {/each}
    </div>

    {#if shortcutKey}
        <div class="panel-hint">
            <span>
                {activationMode === 'toggle'
                    ? $t('colorPicker.pressToLock', { values: { key: shortcutKey } })
                    : $t('colorPicker.holdToLock', { values: { key: shortcutKey } })}
            </span>
        </div>
    {/if}
{:else}
    <div class="no-color">
        <span>{$t('colorPicker.moveOverImage')}</span>
    </div>
{/if}

<style>
    .color-preview {
        display: flex;
        align-items: center;
        gap: var(--space-md);
        padding: var(--space-md);
        border-bottom: 1px solid var(--on-dark-border-soft);
    }

    .color-swatch {
        width: 56px;
        height: 56px;
        border-radius: var(--radius-lg);
        border: 1px solid var(--on-dark-border-strong);
        /* Not --on-dark-*: the edge sits over a swatch of any color, not the panel. */
        box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.2);
        background-image: repeating-conic-gradient(
            var(--on-dark-checker-dark) 0% 25%,
            var(--on-dark-checker-light) 0% 50%
        );
        background-size: 8px 8px;
        position: relative;
        overflow: hidden;
    }

    .color-swatch-fill {
        position: absolute;
        inset: 0;
        border-radius: var(--radius-lg);
    }

    .color-main-value {
        flex: 1;
    }

    .hex-value {
        font-size: var(--font-2xl);
        font-weight: var(--weight-bold);
        font-family: 'SF Mono', 'Consolas', monospace;
        color: var(--on-dark-strong);
    }

    .hex-value.transparent {
        font-size: var(--font-xl);
        font-weight: var(--weight-semibold);
        color: var(--on-dark-secondary);
    }

    .color-values {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        padding: var(--space-sm);
        max-height: 340px;
        overflow-y: auto;
    }

    .color-value {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: var(--space-xs) var(--space-sm);
        border: none;
        background: transparent;
        border-radius: var(--radius-md);
        cursor: pointer;
        transition: background-color var(--duration-base);
        text-align: left;
        width: 100%;
    }

    .color-value:hover {
        background: var(--on-dark-fill);
    }

    .color-value:active {
        background: var(--on-dark-fill-hover);
    }

    /* The eyedropper panel is always dark; var(--accent) is indistinct in the light theme. */
    .color-value:focus-visible {
        outline: 2px solid var(--on-dark);
        outline-offset: 1px;
    }

    .color-value.copied {
        background: var(--on-dark-success-fill);
    }

    .check-icon {
        color: var(--on-dark-success);
        margin-right: var(--space-2xs);
        vertical-align: middle;
    }

    .value-label {
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        color: var(--on-dark-muted);
        text-transform: uppercase;
        letter-spacing: 0.5px;
        min-width: 60px;
    }

    .value-text {
        font-size: var(--font-sm);
        font-family: 'SF Mono', 'Consolas', monospace;
        color: var(--on-dark-secondary);
        text-align: right;
    }

    .panel-hint {
        padding: var(--space-sm) var(--space-md);
        border-top: 1px solid var(--on-dark-border-soft);
        background: var(--on-dark-fill);
    }

    .panel-hint span {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .no-color {
        padding: var(--space-xl) var(--space-md);
        text-align: center;
    }

    .no-color span {
        font-size: var(--font-md);
        color: var(--on-dark-muted);
    }

    .color-values::-webkit-scrollbar {
        width: 4px;
    }

    .color-values::-webkit-scrollbar-track {
        background: transparent;
    }

    .color-values::-webkit-scrollbar-thumb {
        background: var(--on-dark-fill-active);
        border-radius: var(--radius-xs);
    }

    .color-values::-webkit-scrollbar-thumb:hover {
        background: var(--on-dark-border-bright);
    }
</style>
