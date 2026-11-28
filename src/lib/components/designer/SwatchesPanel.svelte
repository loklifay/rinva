<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { addSwatch, moveSwatch, readSwatches, removeSwatch } from './swatches';

    interface Props {
        /** Colour added to the palette by the Add button. */
        currentColor: string;
    }

    let { currentColor }: Props = $props();

    const stored = $derived(readSwatches(settingsStore.state.designer.swatches));

    const DRAG_THRESHOLD = 4;

    interface SwatchDrag {
        from: number;
        pointerId: number;
        startX: number;
        startY: number;
        started: boolean;
    }

    let drag: SwatchDrag | null = null;
    let dragFrom = $state<number | null>(null);
    let dragTo = $state<number | null>(null);
    /** The click that ends a drag does not select a colour. */
    let suppressClick = false;

    const swatches = $derived(
        dragFrom !== null && dragTo !== null ? moveSwatch(stored, dragFrom, dragTo) : stored
    );

    function save(next: string[]) {
        settingsStore.updateDesigner({ swatches: next });
    }

    /** Alt sets the background colour, like the Photoshop eyedropper. */
    function pick(event: MouseEvent, color: string) {
        if (suppressClick) return;
        if (event.altKey) designerStore.setBackgroundColor(color);
        else designerStore.setForegroundColor(color);
        designerStore.addRecentColor(color);
    }

    function openMenu(index: number, x: number, y: number) {
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'remove',
                    label: $t('designer.swatches.remove'),
                    icon: 'delete',
                    danger: true,
                    action: () => save(removeSwatch(stored, index))
                }
            ],
            'designer-swatches'
        );
    }

    function handleKeydown(event: KeyboardEvent, index: number) {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            save(removeSwatch(stored, index));
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            openMenu(index, rect.left, rect.bottom);
        }
    }

    /**
     * Pointer events, since Tauri intercepts HTML5 drag-and-drop (`dragDropEnabled`). Buttons
     * are keyed by position so pointer capture survives a move.
     */
    function handlePointerDown(event: PointerEvent, index: number) {
        if (event.button !== 0) return;
        drag = {
            from: index,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            started: false
        };
    }

    function handlePointerMove(event: PointerEvent) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        if (!drag.started) {
            const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
            if (distance < DRAG_THRESHOLD) return;
            drag.started = true;
            (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
            dragFrom = drag.from;
            dragTo = drag.from;
        }
        const hit = document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest<HTMLElement>('[data-swatch-index]');
        if (hit) dragTo = Number(hit.dataset.swatchIndex);
    }

    function handlePointerUp(event: PointerEvent) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const started = drag.started;
        const from = dragFrom;
        const to = dragTo;
        cancelDrag();
        if (!started) return;
        suppressClick = true;
        setTimeout(() => (suppressClick = false), 0);
        if (from !== null && to !== null && from !== to) save(moveSwatch(stored, from, to));
    }

    function cancelDrag() {
        drag = null;
        dragFrom = null;
        dragTo = null;
    }
</script>

<div class="swatches-section">
    <div class="swatches-header">
        <span class="section-label">{$t('designer.swatches.title')}</span>
        <IconButton
            size={20}
            title={$t('designer.swatches.add')}
            onclick={() => save(addSwatch(stored, currentColor))}
        >
            <Icon name="plus" size={12} />
        </IconButton>
    </div>
    {#if swatches.length > 0}
        <div class="swatches-grid" role="group" aria-label={$t('designer.swatches.title')}>
            {#each swatches as color, index (index)}
                <button
                    class="swatch-cell"
                    class:dragging={dragTo === index && dragFrom !== null}
                    style="background-color: {color}"
                    title={$t('designer.swatches.hint', { values: { color } })}
                    data-swatch-index={index}
                    data-designer-keys="Delete Backspace ContextMenu Shift+F10"
                    onclick={(event) => pick(event, color)}
                    oncontextmenu={(event) => {
                        event.preventDefault();
                        openMenu(index, event.clientX, event.clientY);
                    }}
                    onkeydown={(event) => handleKeydown(event, index)}
                    onpointerdown={(event) => handlePointerDown(event, index)}
                    onpointermove={handlePointerMove}
                    onpointerup={handlePointerUp}
                    onpointercancel={cancelDrag}
                ></button>
            {/each}
        </div>
    {:else}
        <span class="swatches-empty">{$t('designer.swatches.empty')}</span>
    {/if}
</div>

<style>
    .swatches-section {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .swatches-header {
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

    .swatches-grid {
        display: grid;
        grid-template-columns: repeat(6, 1fr);
        gap: var(--space-3xs);
    }

    .swatch-cell {
        aspect-ratio: 1;
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-sm);
        cursor: pointer;
        padding: 0;
        transition:
            border-color var(--duration-fast),
            transform var(--duration-fast);
    }

    .swatch-cell:hover {
        border-color: var(--on-dark-border-bright);
        transform: scale(1.1);
        z-index: 1;
    }

    .swatch-cell:focus-visible {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: 1px;
    }

    .swatch-cell.dragging {
        opacity: 0.5;
        outline: 1px dashed var(--on-dark-strong);
    }

    .swatches-empty {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }
</style>
