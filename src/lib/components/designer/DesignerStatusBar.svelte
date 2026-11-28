<script lang="ts">
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import DesignerSlider from './DesignerSlider.svelte';
    import { locale, t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { formatShortcut } from '#lib/services/keyboard/index.js';
    import { formatFileSize } from '#lib/utils.js';
    import { sliderToZoom, zoomToSlider } from './viewTransform';
    import { actualPercent } from '#lib/stores/uiScale.svelte.js';

    interface Props {
        /** Fits the document to the window; only the canvas knows how. */
        onFit?: () => void;
        /** Removes all guides as one history step recorded by the canvas. */
        onClearGuides?: () => void;
    }

    let { onFit, onClearGuides }: Props = $props();

    const zoom = $derived(designerStore.state.zoom);
    const zoomPercent = $derived(actualPercent(zoom));
    const width = $derived(designerStore.state.canvasWidth);
    const height = $derived(designerStore.state.canvasHeight);
    const cursor = $derived(designerStore.state.cursor);
    const selection = $derived(designerStore.state.selection);
    const rotation = $derived(designerStore.state.rotation);
    const rotationLabel = $derived(
        Number(rotation.toFixed(1)).toLocaleString($locale ?? undefined)
    );

    /** As in the Photoshop status bar: flattened size / size with all layers. */
    const documentSize = $derived.by(() => {
        const flat = width * height * 4;
        const layers = designerStore.state.layers.reduce((total, layer) => {
            const source = layer.smart?.source.canvas;
            const smart = source ? source.width * source.height * 4 : 0;
            return total + (layer.canvas ? width * height * 4 : 0) + smart;
        }, 0);
        const lang = $locale ?? undefined;
        return `${formatFileSize(flat, lang)} / ${formatFileSize(layers, lang)}`;
    });

    function openGuidesMenu(event: MouseEvent) {
        event.preventDefault();
        contextMenuStore.open(
            event.clientX,
            event.clientY,
            [
                {
                    id: 'clearGuides',
                    label: $t('designer.statusBar.clearGuides'),
                    icon: 'delete',
                    danger: true,
                    disabled: designerStore.state.guides.length === 0,
                    action: () => onClearGuides?.()
                }
            ],
            'designer-guides'
        );
    }

    function shortcutTitle(
        label: string,
        key: keyof typeof settingsStore.state.designer.shortcuts
    ) {
        const shortcut = settingsStore.state.designer.shortcuts[key];
        return shortcut ? `${label} (${formatShortcut(shortcut)})` : label;
    }
</script>

<div class="status-bar">
    <div class="status-section zoom-section">
        <IconButton
            size={24}
            onclick={() => designerStore.zoomOut()}
            title={shortcutTitle($t('designer.statusBar.zoomOut'), 'zoomOut')}
        >
            <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
        </IconButton>
        <span class="zoom-label">{zoomPercent}%</span>
        <div class="zoom-slider">
            <DesignerSlider
                variant="thin"
                value={zoomToSlider(zoom)}
                min={0}
                max={100}
                step={0.1}
                label={$t('designer.statusBar.zoom')}
                format={(value) => `${actualPercent(sliderToZoom(value))}%`}
                onchange={(value) => designerStore.setZoom(sliderToZoom(value))}
            />
        </div>
        <IconButton
            size={24}
            onclick={() => designerStore.zoomIn()}
            title={shortcutTitle($t('designer.statusBar.zoomIn'), 'zoomIn')}
        >
            <Icon name="plus" size={12} />
        </IconButton>
        <IconButton
            size={24}
            onclick={() => designerStore.resetZoom()}
            title={shortcutTitle($t('designer.statusBar.fitReset'), 'zoomActual')}
        >
            <Icon name="zoomActual" size={12} strokeWidth={1.5} />
        </IconButton>
        <IconButton
            size={24}
            onclick={() => onFit?.()}
            title={shortcutTitle($t('designer.statusBar.fitWindow'), 'fitToWindow')}
        >
            <Icon name="fitMode" size={12} strokeWidth={1.5} />
        </IconButton>
    </div>

    <div class="status-divider"></div>

    <div class="status-section">
        <Icon name="square" size={12} strokeWidth={1.5} />
        <span class="status-text">{width} × {height} px</span>
    </div>

    <div class="status-divider"></div>

    <div class="status-section" title={$t('designer.statusBar.document')}>
        <span class="status-text dim">{documentSize}</span>
    </div>

    {#if rotation !== 0}
        <div class="status-divider"></div>
        <!-- A keyboard click has `detail` 0: Enter resets at once, the mouse needs two clicks. -->
        <button
            type="button"
            class="status-section rotation-indicator"
            title={$t('designer.statusBar.rotation')}
            aria-label={$t('designer.statusBar.rotation')}
            onclick={(event) => {
                if (event.detail === 0) designerStore.setRotation(0);
            }}
            ondblclick={() => designerStore.setRotation(0)}
        >
            <Icon name="rotateRight" size={12} strokeWidth={1.5} />
            <span class="status-text">{rotationLabel}°</span>
        </button>
    {/if}

    {#if designerStore.state.viewMirrored}
        <div class="status-divider"></div>
        <button
            type="button"
            class="status-section view-indicator"
            title={shortcutTitle($t('designer.statusBar.mirrorHint'), 'mirrorView')}
            onclick={() => designerStore.toggleViewMirror()}
        >
            <Icon name="mirrorView" size={12} strokeWidth={1.5} />
            <span class="status-text">{$t('designer.statusBar.mirror')}</span>
        </button>
    {/if}

    {#if designerStore.state.wrapAround}
        <div class="status-divider"></div>
        <button
            type="button"
            class="status-section view-indicator"
            title={shortcutTitle($t('designer.statusBar.wrapHint'), 'wrapAround')}
            onclick={() => designerStore.toggleWrapAround()}
        >
            <Icon name="wrapAround" size={12} strokeWidth={1.5} />
            <span class="status-text">{$t('designer.statusBar.wrap')}</span>
        </button>
    {/if}

    {#if cursor}
        <div class="status-divider"></div>
        <div class="status-section" title={$t('designer.statusBar.cursor')}>
            <span class="status-text dim">X: {cursor.x} Y: {cursor.y}</span>
        </div>
    {/if}

    {#if designerStore.state.quickMask}
        <div class="status-divider"></div>
        <div class="status-section quick-mask-indicator" role="status">
            <Icon name="quickMask" size={12} strokeWidth={1.5} />
            <span class="status-text">{$t('designer.selection.quickMask')}</span>
        </div>
    {:else if selection}
        <div class="status-divider"></div>
        <div class="status-section" title={$t('designer.statusBar.selection')}>
            <Icon name="selection" size={12} strokeWidth={1.5} />
            <span class="status-text dim">
                {Math.round(selection.bounds.width)} × {Math.round(selection.bounds.height)}
            </span>
        </div>
    {/if}

    <div class="status-spacer"></div>

    <IconButton
        size={24}
        active={designerStore.state.rulersVisible}
        onclick={() => designerStore.toggleRulersVisible()}
        title={shortcutTitle($t('designer.statusBar.rulers'), 'toggleRulers')}
    >
        <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
        >
            <path d="M3 3h18v6H3zM3 3v18h6V3" />
            <path d="M7 3v3M11 3v2M15 3v3M19 3v2M3 7h3M3 11h2M3 15h3M3 19h2" />
        </svg>
    </IconButton>

    <IconButton
        size={24}
        active={designerStore.state.guidesVisible}
        onclick={() => designerStore.toggleGuidesVisible()}
        oncontextmenu={openGuidesMenu}
        title={shortcutTitle($t('designer.statusBar.guides'), 'toggleGuides')}
    >
        <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
        >
            <line x1="12" y1="2" x2="12" y2="22" stroke-dasharray="3 2" />
            <line x1="2" y1="12" x2="22" y2="12" stroke-dasharray="3 2" />
        </svg>
    </IconButton>
</div>

<style>
    .status-bar {
        --icon-btn-fg: var(--on-dark-idle);
        --icon-btn-fg-hover: var(--on-dark);
        --icon-btn-bg-hover: var(--on-dark-fill);
        --icon-btn-fg-active: var(--on-dark-secondary);
        --icon-btn-bg-active: transparent;
        --icon-btn-radius: var(--radius-sm);
        --bg-tertiary: var(--on-dark-fill-hover);

        position: absolute;
        bottom: var(--space-sm);
        left: var(--space-sm);
        z-index: 21;
        display: flex;
        align-items: center;
        height: 30px;
        max-width: calc(100% - var(--designer-right-reserve, 0px) - var(--space-xl));
        padding: 0 var(--space-2xs);
        background: var(--designer-panel-bg);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow-md), var(--shadow-hairline);
        overflow: hidden;
        gap: 0;
        user-select: none;
        -webkit-user-select: none;
    }

    .status-section {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        padding: 0 var(--space-sm);
        color: var(--on-dark-muted);
        white-space: nowrap;
    }

    .status-text {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
        letter-spacing: 0.02em;
    }

    .status-text.dim {
        color: var(--on-dark-idle);
    }

    .rotation-indicator,
    .view-indicator {
        height: 100%;
        border: 0;
        background: transparent;
        font: inherit;
        cursor: default;
    }

    .rotation-indicator:hover .status-text,
    .view-indicator:hover .status-text {
        color: var(--on-dark);
    }

    .quick-mask-indicator,
    .quick-mask-indicator .status-text {
        color: var(--danger);
    }

    .status-divider {
        width: 1px;
        height: 14px;
        background: var(--on-dark-border);
        flex-shrink: 0;
    }

    .status-spacer {
        width: var(--space-xs);
    }

    .zoom-section {
        gap: var(--space-2xs);
    }

    .zoom-label {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
        min-width: 42px;
        text-align: center;
    }

    .zoom-slider {
        width: 80px;
    }
</style>
