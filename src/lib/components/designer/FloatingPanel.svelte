<script lang="ts">
    import type { Snippet } from 'svelte';
    import { Icon } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import type { DesignerPanelPoint, DesignerPanelPositions } from '#lib/types/settings.js';
    import { clampToViewport, readPanelPoint, toFraction, toPixels } from './panelPlacement';

    interface Props {
        panel: keyof DesignerPanelPositions;
        /** Handle position: top for a vertical panel, left for a horizontal one. */
        orientation: 'vertical' | 'horizontal';
        label: string;
        /**
         * Panel hidden by auto-hide or Tab. It fades but stays in the layout, and is removed
         * from the Tab order.
         */
        hidden?: boolean;
        children: Snippet;
    }

    let { panel, orientation, label, hidden = false, children }: Props = $props();

    const KEY_STEP = 10;
    const SNAP_DISTANCE = 16;
    /** Panel inset from the window edge; equals `--space-sm`. */
    const EDGE_GAP = 8;
    /** Gap between adjacent blocks; equals `--space-xs`, as between the header and the bar. */
    const NEIGHBOUR_GAP = 6;

    let element: HTMLDivElement | undefined = $state();
    let width = $state(0);
    let height = $state(0);
    /** Position while dragging, in window pixels, before it is saved to settings. */
    let live = $state<DesignerPanelPoint | null>(null);
    let viewport = $state({ width: window.innerWidth, height: window.innerHeight });
    let grab: { dx: number; dy: number } | null = null;
    /** Blocks whose edges the panel snaps to; measured when a drag starts. */
    const NEIGHBOURS = '.floating-panel, .designer-header, .right-panel, .status-bar';
    let neighbours: DOMRect[] = [];

    const saved = $derived(readPanelPoint(settingsStore.state.designer.panelPositions[panel]));
    const size = $derived({ width, height });

    /**
     * Settings store the panel's position as a fraction of the window, so a panel at an edge
     * stays there when the window size changes.
     */
    const position = $derived.by(() => {
        if (live) return clampToViewport(live, size, viewport);
        return saved ? toPixels(saved, size, viewport) : null;
    });

    function save(pixels: DesignerPanelPoint): void {
        settingsStore.setDesignerPanelPosition(panel, toFraction(pixels, size, viewport));
    }

    function currentPoint(): DesignerPanelPoint {
        const rect = element?.getBoundingClientRect();
        return { x: rect?.left ?? 0, y: rect?.top ?? 0 };
    }

    function handlePointerDown(event: PointerEvent): void {
        if (event.button !== 0) return;
        event.preventDefault();
        const start = currentPoint();
        grab = { dx: event.clientX - start.x, dy: event.clientY - start.y };
        live = start;
        neighbours = [...document.querySelectorAll(NEIGHBOURS)]
            .filter((other) => other !== element && !element?.contains(other))
            .map((other) => other.getBoundingClientRect())
            .filter((rect) => rect.width > 0 && rect.height > 0);
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }

    /**
     * Within this distance the panel snaps to a window edge or neighbour with the default inset,
     * or aligns with the neighbour's near edge, far edge or centre. Alt disables snapping.
     */
    function snap(point: DesignerPanelPoint): DesignerPanelPoint {
        const width = element?.offsetWidth ?? 0;
        const height = element?.offsetHeight ?? 0;
        const xs = [EDGE_GAP, viewport.width - EDGE_GAP - width];
        const ys = [EDGE_GAP, viewport.height - EDGE_GAP - height];
        for (const rect of neighbours) {
            xs.push(
                rect.right + NEIGHBOUR_GAP,
                rect.left - NEIGHBOUR_GAP - width,
                rect.left,
                rect.right - width,
                rect.left + (rect.width - width) / 2
            );
            ys.push(
                rect.bottom + NEIGHBOUR_GAP,
                rect.top - NEIGHBOUR_GAP - height,
                rect.top,
                rect.bottom - height,
                rect.top + (rect.height - height) / 2
            );
        }
        const stick = (value: number, lines: number[]) => {
            let best = value;
            let distance = SNAP_DISTANCE;
            for (const line of lines) {
                if (Math.abs(line - value) <= distance) {
                    best = line;
                    distance = Math.abs(line - value);
                }
            }
            return best;
        };
        return { x: stick(point.x, xs), y: stick(point.y, ys) };
    }

    function handlePointerMove(event: PointerEvent): void {
        if (!grab) return;
        const point = { x: event.clientX - grab.dx, y: event.clientY - grab.dy };
        live = event.altKey ? point : snap(point);
    }

    function handlePointerUp(): void {
        if (!grab) return;
        grab = null;
        const point = live;
        live = null;
        if (point) save(point);
    }

    function handleKeyDown(event: KeyboardEvent): void {
        const moves: Record<string, [number, number]> = {
            ArrowLeft: [-KEY_STEP, 0],
            ArrowRight: [KEY_STEP, 0],
            ArrowUp: [0, -KEY_STEP],
            ArrowDown: [0, KEY_STEP]
        };
        const move = moves[event.key];
        if (move) {
            event.preventDefault();
            const from = position ?? currentPoint();
            save({ x: from.x + move[0], y: from.y + move[1] });
            return;
        }
        if (event.key === 'Home') {
            event.preventDefault();
            settingsStore.setDesignerPanelPosition(panel, null);
        }
    }
</script>

<svelte:window
    onresize={() => (viewport = { width: window.innerWidth, height: window.innerHeight })}
/>

<div
    bind:this={element}
    bind:offsetWidth={width}
    bind:offsetHeight={height}
    class="floating-panel {panel} {orientation}"
    class:placed={position !== null}
    class:dragging={live !== null}
    class:hidden
    inert={hidden}
    style:left={position ? `${position.x}px` : null}
    style:top={position ? `${position.y}px` : null}
>
    <button
        class="panel-grip"
        aria-label={$t('designer.panels.move', { values: { name: label } })}
        title={$t('designer.panels.moveHint')}
        onpointerdown={handlePointerDown}
        onpointermove={handlePointerMove}
        onpointerup={handlePointerUp}
        onpointercancel={handlePointerUp}
        ondblclick={() => settingsStore.setDesignerPanelPosition(panel, null)}
        onkeydown={handleKeyDown}
    >
        <Icon name="grip" size={12} />
    </button>
    {@render children()}
</div>

<style>
    .floating-panel {
        position: absolute;
        z-index: 22;
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
        padding: var(--space-3xs);
        background: var(--designer-panel-bg);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow-lg), var(--shadow-hairline);
        pointer-events: auto;
        -webkit-app-region: no-drag;
        transition:
            opacity var(--duration-base),
            translate var(--duration-base);
    }

    .floating-panel.vertical {
        flex-direction: column;
    }

    .floating-panel.horizontal {
        height: var(--designer-bar-height);
    }

    .floating-panel.placed {
        position: fixed;
    }

    .floating-panel.toolbar:not(.placed) {
        left: var(--space-sm);
        top: var(--designer-top-row-height);
        bottom: var(--designer-bottom-row-height);
        height: fit-content;
        margin: auto 0;
    }

    .floating-panel.toolbar {
        max-height: calc(100% - var(--designer-top-row-height) - var(--designer-bottom-row-height));
        overflow-y: auto;
        scrollbar-width: none;
    }

    .floating-panel.options:not(.placed) {
        position: relative;
        min-width: 0;
    }

    .floating-panel.dragging {
        transition: none;
        box-shadow: var(--shadow-xl, var(--shadow-lg)), var(--shadow-hairline);
    }

    .floating-panel.hidden {
        opacity: 0;
        pointer-events: none;
    }

    .floating-panel.toolbar.hidden {
        translate: -120% 0;
    }

    .panel-grip {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        padding: 0;
        background: none;
        border: none;
        border-radius: var(--radius-sm);
        color: var(--on-dark-dim);
        cursor: grab;
        touch-action: none;
        transition: color var(--duration-fast);
    }

    .vertical > .panel-grip {
        width: 100%;
        height: 12px;
    }

    .vertical > .panel-grip :global(svg) {
        rotate: 90deg;
    }

    .horizontal > .panel-grip {
        width: 12px;
        align-self: stretch;
    }

    .panel-grip:hover {
        color: var(--on-dark-secondary);
    }

    .dragging > .panel-grip {
        cursor: grabbing;
    }

    .panel-grip:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }
</style>
