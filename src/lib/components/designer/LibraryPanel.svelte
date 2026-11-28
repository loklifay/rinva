<script lang="ts">
    import type { Attachment } from 'svelte/attachments';
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import type { HistoryActionOptions } from '#lib/types/designer.js';
    import type { DesignerLibraryStyle } from '#lib/types/settings.js';
    import { whenIdle } from './designerCommands';
    import { applyLayerStyle } from './layerOps.svelte';
    import { DOCUMENT_FRAME } from './filters';
    import {
        addLibraryStyle,
        cloneStyle,
        readLibraryStyles,
        removeLibraryStyle,
        renameLibraryStyle
    } from './library';
    import { PATTERN_IDS, fillPattern, type PatternRef, type UserPatternId } from './patterns';
    import { designerLibrary } from './designerLibrary.svelte';
    import SwatchesPanel from './SwatchesPanel.svelte';

    interface Props {
        /** Applying a style is one history step. */
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
        onDefinePattern?: () => void;
    }

    let { onHistory, onDefinePattern }: Props = $props();

    const PATTERN_TILE = 40;
    /** Pattern thumbnails are scaled up because a small tile blurs at 40 pixels. */
    const PATTERN_PREVIEW_SCALE = 200;
    /** User tiles are larger than built-in ones and are shown at natural size. */
    const USER_PATTERN_PREVIEW_SCALE = 100;

    /**
     * A style can reference a library pattern, and the library loads after settings. Styles are
     * re-evaluated on load so such a reference is not normalized to the default pattern.
     */
    const styles = $derived.by(() => {
        void designerLibrary.knownPatterns;
        return readLibraryStyles(settingsStore.state.designer.libraryStyles);
    });

    let renamingPattern = $state<UserPatternId | null>(null);
    let renamedPattern = $state('');

    function finishPatternRename() {
        if (renamingPattern) designerLibrary.renamePattern(renamingPattern, renamedPattern);
        renamingPattern = null;
    }

    function handlePatternKeydown(
        event: KeyboardEvent,
        pattern: { id: UserPatternId; name: string }
    ) {
        if (event.key === 'F2') {
            event.preventDefault();
            renamingPattern = pattern.id;
            renamedPattern = pattern.name;
        } else if (event.key === 'Delete') {
            event.preventDefault();
            designerLibrary.removePattern(pattern.id);
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            openPatternMenu(pattern.id, pattern.name, rect.left, rect.bottom);
        }
    }

    function openPatternMenu(id: UserPatternId, name: string, x: number, y: number) {
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'rename',
                    label: $t('designer.library.renamePattern'),
                    icon: 'rename',
                    action: () => {
                        renamingPattern = id;
                        renamedPattern = name;
                    }
                },
                { type: 'divider' },
                {
                    id: 'remove',
                    label: $t('designer.library.removePattern'),
                    icon: 'delete',
                    danger: true,
                    action: () => designerLibrary.removePattern(id)
                }
            ],
            'designer-library-pattern'
        );
    }

    const activeLayer = $derived(
        designerStore.state.layers.find(
            (layer) => layer.id === designerStore.state.activeLayerId
        ) ?? null
    );
    const canStyle = $derived(activeLayer !== null && activeLayer.kind !== 'adjustment');

    let renamingStyle = $state<string | null>(null);
    let renamedName = $state('');

    function save(next: DesignerLibraryStyle[]) {
        settingsStore.updateDesigner({ libraryStyles: next });
    }

    function saveActiveStyle() {
        const style = activeLayer?.style;
        if (!style) return;
        const name = $t('designer.library.styleN', { values: { n: styles.length + 1 } });
        save(addLibraryStyle(styles, name, style));
    }

    const applyStyle = whenIdle((item: DesignerLibraryStyle) => {
        const layer = activeLayer;
        if (!layer) return;
        applyLayerStyle(layer.id, cloneStyle(item.style), (action, options) =>
            onHistory?.(action, options)
        );
    });

    function startRename(item: DesignerLibraryStyle) {
        renamingStyle = item.id;
        renamedName = item.name;
    }

    function finishRename() {
        if (renamingStyle) save(renameLibraryStyle(styles, renamingStyle, renamedName));
        renamingStyle = null;
    }

    function handleRenameKeydown(event: KeyboardEvent) {
        if (event.key === 'Enter') finishRename();
        if (event.key === 'Escape') renamingStyle = null;
        event.stopPropagation();
    }

    function openStyleMenu(item: DesignerLibraryStyle, x: number, y: number) {
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'apply',
                    label: $t('designer.library.applyStyle'),
                    icon: 'check',
                    disabled: !canStyle,
                    action: () => applyStyle(item)
                },
                {
                    id: 'rename',
                    label: $t('designer.library.renameStyle'),
                    icon: 'rename',
                    action: () => startRename(item)
                },
                { type: 'divider' },
                {
                    id: 'remove',
                    label: $t('designer.library.removeStyle'),
                    icon: 'delete',
                    danger: true,
                    action: () => save(removeLibraryStyle(styles, item.id))
                }
            ],
            'designer-library-style'
        );
    }

    function handleStyleKeydown(event: KeyboardEvent, item: DesignerLibraryStyle) {
        if (event.key === 'F2') {
            event.preventDefault();
            startRename(item);
        } else if (event.key === 'Delete') {
            event.preventDefault();
            save(removeLibraryStyle(styles, item.id));
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            openStyleMenu(item, rect.left, rect.bottom);
        }
    }

    function patternTile(id: PatternRef, scale: number): Attachment<HTMLCanvasElement> {
        return (canvas) => {
            canvas.width = PATTERN_TILE;
            canvas.height = PATTERN_TILE;
            const image = new ImageData(PATTERN_TILE, PATTERN_TILE);
            fillPattern(image, id, DOCUMENT_FRAME, scale);
            canvas.getContext('2d')?.putImageData(image, 0, 0);
        };
    }
</script>

<div class="library-panel">
    <section class="library-section">
        <SwatchesPanel currentColor={designerStore.state.foregroundColor} />
    </section>

    <section class="library-section">
        <div class="section-header">
            <span class="section-label">{$t('designer.library.styles')}</span>
            <IconButton
                size={20}
                title={$t('designer.library.saveStyle')}
                disabled={!activeLayer?.style}
                onclick={saveActiveStyle}
            >
                <Icon name="plus" size={12} />
            </IconButton>
        </div>
        {#if styles.length > 0}
            <ul class="style-list" role="listbox" aria-label={$t('designer.library.styles')}>
                {#each styles as item (item.id)}
                    <li>
                        {#if renamingStyle === item.id}
                            <!-- Shown only on an explicit rename request, so it takes focus. -->
                            <!-- svelte-ignore a11y_autofocus -->
                            <input
                                class="rename-input underline-field"
                                type="text"
                                aria-label={$t('designer.library.renameStyle')}
                                bind:value={renamedName}
                                onblur={finishRename}
                                onkeydown={handleRenameKeydown}
                                autofocus
                            />
                        {:else}
                            <button
                                class="style-item"
                                role="option"
                                aria-selected="false"
                                aria-disabled={!canStyle}
                                title={$t('designer.library.styleHint')}
                                data-designer-keys="F2 Delete ContextMenu Shift+F10"
                                onclick={() => canStyle && applyStyle(item)}
                                ondblclick={() => startRename(item)}
                                onkeydown={(event) => handleStyleKeydown(event, item)}
                                oncontextmenu={(event) => {
                                    event.preventDefault();
                                    openStyleMenu(item, event.clientX, event.clientY);
                                }}
                            >
                                <Icon name="palette" size={14} strokeWidth={1.5} />
                                <span class="style-name">{item.name}</span>
                            </button>
                        {/if}
                    </li>
                {/each}
            </ul>
        {:else}
            <span class="section-empty">{$t('designer.library.stylesEmpty')}</span>
        {/if}
    </section>

    <section class="library-section">
        <div class="section-header">
            <span class="section-label">{$t('designer.library.patterns')}</span>
            <IconButton
                size={20}
                title={$t('designer.define.pattern.menu')}
                disabled={!onDefinePattern}
                onclick={() => onDefinePattern?.()}
            >
                <Icon name="plus" size={12} />
            </IconButton>
        </div>
        <div class="pattern-grid" role="list" aria-label={$t('designer.library.patterns')}>
            {#each designerLibrary.patterns as pattern (pattern.id)}
                <figure class="pattern-tile" role="listitem">
                    <button
                        class="pattern-button"
                        title={$t('designer.library.patternHint')}
                        aria-label={pattern.name}
                        data-designer-keys="F2 Delete ContextMenu Shift+F10"
                        oncontextmenu={(event) => {
                            event.preventDefault();
                            openPatternMenu(pattern.id, pattern.name, event.clientX, event.clientY);
                        }}
                        onkeydown={(event) => handlePatternKeydown(event, pattern)}
                    >
                        <canvas {@attach patternTile(pattern.id, USER_PATTERN_PREVIEW_SCALE)}
                        ></canvas>
                    </button>
                    {#if renamingPattern === pattern.id}
                        <!-- svelte-ignore a11y_autofocus -->
                        <input
                            class="rename-input underline-field"
                            type="text"
                            aria-label={$t('designer.library.renamePattern')}
                            bind:value={renamedPattern}
                            onblur={finishPatternRename}
                            onkeydown={(event) => {
                                event.stopPropagation();
                                if (event.key === 'Enter') finishPatternRename();
                                if (event.key === 'Escape') renamingPattern = null;
                            }}
                            autofocus
                        />
                    {:else}
                        <figcaption>{pattern.name}</figcaption>
                    {/if}
                </figure>
            {/each}
            {#each PATTERN_IDS as id (id)}
                <figure class="pattern-tile" role="listitem">
                    <canvas {@attach patternTile(id, PATTERN_PREVIEW_SCALE)}></canvas>
                    <figcaption>{$t(`designer.patterns.${id}`)}</figcaption>
                </figure>
            {/each}
        </div>
    </section>
</div>

<style>
    .library-panel {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        padding: var(--space-sm);
    }

    .library-section {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .section-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
    }

    .section-label {
        font-size: var(--font-3xs);
        color: var(--on-dark-muted);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .section-empty {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .style-list {
        display: flex;
        flex-direction: column;
        gap: 1px;
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .style-item {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        width: 100%;
        padding: var(--space-2xs) var(--space-xs);
        background: none;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark-secondary);
        font: inherit;
        font-size: var(--font-sm);
        text-align: left;
        cursor: pointer;
    }

    .style-item:hover {
        background: var(--on-dark-fill);
        color: var(--on-dark);
    }

    .style-item[aria-disabled='true'] {
        cursor: default;
    }

    .style-item:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .style-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .rename-input {
        width: 100%;
        padding: var(--space-3xs) var(--space-2xs);
        font-size: var(--font-sm);
        color: var(--on-dark);
    }

    .pattern-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(56px, 1fr));
        gap: var(--space-xs);
    }

    .pattern-tile {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-3xs);
        margin: 0;
    }

    .pattern-tile canvas {
        display: block;
        width: 40px;
        height: 40px;
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-sm);
    }

    .pattern-button {
        padding: 0;
        background: none;
        border: none;
        border-radius: var(--radius-sm);
        cursor: default;
    }

    .pattern-button:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .pattern-tile figcaption {
        max-width: 100%;
        overflow: hidden;
        font-size: var(--font-3xs);
        color: var(--on-dark-muted);
        text-align: center;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
</style>
