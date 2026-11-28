<script lang="ts">
    import { CloseButton, HsvPicker } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { onMount, untrack } from 'svelte';
    import { fade } from 'svelte/transition';
    import { trapTab } from '#lib/components/ui/focusTrap.js';
    import { motionDuration } from '#lib/motion.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import ColorFields from './ColorFields.svelte';

    interface Props {
        color: string;
        /** Which colour is edited: foreground, background or shape fill. */
        title: string;
        /** Swatches the popup was opened from; it is positioned next to them. */
        anchor?: DOMRect;
        onColorChange: (color: string) => void;
        onClose: () => void;
    }

    let { color, title, anchor, onColorChange, onClose }: Props = $props();

    const recentColors = $derived(designerStore.state.recentColors);

    const uid = $props.id();

    let overlayRef: HTMLDivElement | undefined = $state();
    let hue = $state<number | null>(null);

    /** Colour at open time; the "current" side of the before/after comparison. */
    const original = untrack(() => color);

    /** Added to recent colours only on close; the square and fields emit on every move. */
    let applied: string | null = null;

    function applyColor(value: string) {
        applied = value;
        onColorChange(value);
    }

    /** Enter accepts the choice; the field blurs first so its `change` fires before closing. */
    function handleKeyDown(e: KeyboardEvent) {
        const fieldEnter = e.key === 'Enter' && e.target instanceof HTMLInputElement;
        if (e.key === 'Escape' || fieldEnter) {
            e.preventDefault();
            if (e.target instanceof HTMLInputElement) e.target.blur();
            onClose();
            return;
        }
        if (overlayRef) trapTab(e, overlayRef, overlayRef);
    }

    function handleOverlayClick(e: MouseEvent) {
        if (e.target === e.currentTarget) onClose();
    }

    onMount(() => {
        const previouslyFocused = document.activeElement as HTMLElement | null;
        overlayRef?.focus();
        return () => {
            if (applied) designerStore.addRecentColor(applied);
            previouslyFocused?.focus();
        };
    });

    /** Brush colours, independent of the theme. */
    const presetColors = [
        '#000000',
        '#FFFFFF',
        '#FF0000',
        '#00FF00',
        '#0000FF',
        '#FFFF00',
        '#FF00FF',
        '#00FFFF',
        '#808080',
        '#C0C0C0',
        '#800000',
        '#808000',
        '#008000',
        '#800080',
        '#008080',
        '#000080',
        '#FF6600',
        '#FF9900'
    ];
</script>

{#snippet colorGrid(colors: string[], labelId: string)}
    <div class="preset-grid" role="group" aria-labelledby={labelId}>
        {#each colors as preset (preset)}
            <button
                class="preset-color"
                class:active={preset.toUpperCase() === color.toUpperCase()}
                style="background-color: {preset}"
                onclick={() => applyColor(preset)}
                title={preset}
                aria-label={preset}
            ></button>
        {/each}
    </div>
{/snippet}

<div
    bind:this={overlayRef}
    class="picker-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="{uid}-title"
    tabindex="-1"
    onclick={handleOverlayClick}
    onkeydown={handleKeyDown}
    transition:fade={{ duration: motionDuration(100) }}
>
    <div
        class="picker-popup"
        style:left={anchor ? `min(${anchor.right + 10}px, calc(100vw - 436px))` : null}
        style:top={anchor ? `clamp(8px, ${anchor.top - 200}px, calc(100vh - 400px))` : null}
        style:bottom={anchor ? 'auto' : null}
    >
        <div class="picker-header">
            <span class="picker-title" id="{uid}-title">{title}</span>
            <CloseButton variant="dark" onclick={onClose} />
        </div>

        <div class="picker-body">
            <div class="picker-square">
                <HsvPicker
                    value={color}
                    bind:hue
                    areaLabel={$t('designer.colorPicker.saturationValue')}
                    hueLabel={$t('designer.colorPicker.hue')}
                    onchange={applyColor}
                />
            </div>

            <div class="picker-side">
                <div class="compare" role="group" aria-label={$t('designer.colorPicker.compare')}>
                    <span class="compare-label">{$t('designer.colorPicker.new')}</span>
                    <div
                        class="compare-swatch compare-new"
                        style:background-color={color}
                        title={color.toUpperCase()}
                    ></div>
                    <button
                        class="compare-swatch compare-original"
                        style:background-color={original}
                        title={$t('designer.colorPicker.restore', {
                            values: { color: original.toUpperCase() }
                        })}
                        aria-label={$t('designer.colorPicker.restore', {
                            values: { color: original.toUpperCase() }
                        })}
                        onclick={() => applyColor(original)}
                    ></button>
                    <span class="compare-label">{$t('designer.colorPicker.current')}</span>
                </div>

                <ColorFields value={color} bind:hue onchange={applyColor} />
            </div>
        </div>

        <div class="presets">
            <span class="input-label" id="{uid}-presets">{$t('designer.colorPicker.presets')}</span>
            {@render colorGrid(presetColors, `${uid}-presets`)}
        </div>

        {#if recentColors.length > 0}
            <div class="presets">
                <span class="input-label" id="{uid}-recent">
                    {$t('designer.colorPicker.recent')}
                </span>
                {@render colorGrid(recentColors, `${uid}-recent`)}
            </div>
        {/if}
    </div>
</div>

<style>
    .picker-overlay {
        position: fixed;
        inset: 0;
        z-index: var(--z-designer-picker);
    }

    .picker-popup {
        position: fixed;
        bottom: min(80px, calc(100vh - 400px));
        left: min(54px, calc(100vw - 436px));
        width: 420px;
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(12px);
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: var(--radius-xl);
        padding: var(--space-md);
        box-shadow: var(--shadow-lg);
    }

    .picker-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: var(--space-md);
    }

    .picker-title {
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        color: var(--fullscreen-text);
    }

    .picker-body {
        display: flex;
        gap: var(--space-md);
    }

    .picker-square {
        width: 228px;
        flex-shrink: 0;
    }

    .picker-side {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .compare {
        display: grid;
        grid-template-columns: 1fr;
        justify-items: center;
        gap: 0;
    }

    .compare-label {
        font-size: var(--font-2xs);
        color: var(--fullscreen-text-muted);
        padding: var(--space-3xs) 0;
    }

    .compare-swatch {
        width: 64px;
        height: 32px;
        border: 1px solid var(--fullscreen-panel-border);
    }

    .compare-new {
        border-bottom: none;
        border-radius: var(--radius-sm) var(--radius-sm) 0 0;
    }

    .compare-original {
        padding: 0;
        border-top: none;
        border-radius: 0 0 var(--radius-sm) var(--radius-sm);
        cursor: pointer;
    }

    .compare-original:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .input-label {
        display: block;
        font-size: var(--font-xs);
        color: var(--fullscreen-text-muted);
        margin-bottom: var(--space-2xs);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .presets {
        margin-top: var(--space-md);
    }

    .preset-grid {
        display: grid;
        grid-template-columns: repeat(12, 1fr);
        gap: var(--space-2xs);
    }

    .preset-color {
        width: 100%;
        aspect-ratio: 1;
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition:
            border-color var(--duration-base),
            box-shadow var(--duration-base),
            transform var(--duration-base);
    }

    .preset-color:hover {
        transform: scale(1.1);
        z-index: 1;
    }

    .preset-color.active {
        border-color: var(--accent);
        box-shadow: 0 0 0 2px var(--accent);
    }
</style>
