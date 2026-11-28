import { SvelteMap } from 'svelte/reactivity';

export type PanelPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export type PanelId = 'sidebar' | 'colorPicker' | 'miniMap' | 'histogram';

interface PanelInfo {
    id: PanelId;
    position: PanelPosition;
    height: number;
    visible: boolean;
    order: number;
}

const PANEL_GAP = 8;
const BASE_PADDING = 16;

/** Chrome bar height read from the CSS variable that draws it; the token is static, so it is cached. */
let chromeBarHeight: number | null = null;

function barHeight(): number {
    if (chromeBarHeight !== null) return chromeBarHeight;
    const FALLBACK = 52;
    if (typeof document === 'undefined') return FALLBACK;
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--chrome-bar-height');
    const parsed = Number.parseFloat(raw);
    chromeBarHeight = Number.isFinite(parsed) && parsed > 0 ? parsed : FALLBACK;
    return chromeBarHeight;
}

function createPanelsStore() {
    const panels = new SvelteMap<PanelId, PanelInfo>();

    const positionOrders = $derived.by(() => {
        const orders = new Map<PanelPosition, PanelId[]>([
            ['top-left', []],
            ['top-right', []],
            ['bottom-left', []],
            ['bottom-right', []]
        ]);

        for (const [id, panel] of panels) {
            if (panel.visible) orders.get(panel.position)?.push(id);
        }

        for (const ids of orders.values()) {
            ids.sort((a, b) => (panels.get(a)?.order ?? 0) - (panels.get(b)?.order ?? 0));
        }

        return orders;
    });

    /** Stores the whole panel back into the map; a field edit alone is not reactive. */
    function update(id: PanelId, patch: Partial<PanelInfo>) {
        const panel = panels.get(id);
        if (!panel) return;
        panels.set(id, { ...panel, ...patch });
    }

    const state = {
        get panels() {
            return panels;
        },
        get positionOrders() {
            return positionOrders;
        }
    };

    return {
        get state() {
            return state;
        },

        registerPanel(id: PanelId, position: PanelPosition, height: number, visible: boolean) {
            const existing = panels.get(id);

            if (
                existing &&
                existing.position === position &&
                existing.height === height &&
                existing.visible === visible
            ) {
                return;
            }

            panels.set(id, {
                id,
                position,
                height,
                visible,
                order: existing?.order ?? panels.size
            });
        },

        setVisible(id: PanelId, visible: boolean) {
            update(id, { visible });
        },

        setPosition(id: PanelId, position: PanelPosition) {
            update(id, { position });
        },

        setHeight(id: PanelId, height: number) {
            if (panels.get(id)?.height !== height) update(id, { height });
        },

        swapOrder(id1: PanelId, id2: PanelId) {
            const panel1 = panels.get(id1);
            const panel2 = panels.get(id2);
            if (!panel1 || !panel2 || panel1.position !== panel2.position) return;

            update(id1, { order: panel2.order });
            update(id2, { order: panel1.order });
        },

        setOrder(id: PanelId, newOrder: number) {
            update(id, { order: newOrder });
        },

        getOffset(id: PanelId): number {
            const panel = panels.get(id);
            if (!panel || !panel.visible) return 0;

            const positionPanels = positionOrders.get(panel.position) ?? [];
            const panelIndex = positionPanels.indexOf(id);

            if (panelIndex <= 0) return 0;

            let offset = 0;

            for (let i = 0; i < panelIndex; i++) {
                const other = panels.get(positionPanels[i]);
                if (other?.visible) offset += other.height + PANEL_GAP;
            }

            return offset;
        },

        /**
         * Panel position and height ceiling, from its own edge (accounting for the stack) to
         * the opposite chrome bar. Taller content scrolls.
         */
        getPositionStyles(id: PanelId, isMaximized: boolean = false): Record<string, string> {
            const panel = panels.get(id);
            if (!panel) return {};

            const offset = this.getOffset(id);
            const styles: Record<string, string> = {};

            const bar = barHeight();
            const topBase = isMaximized ? bar + 8 : bar;
            const bottomBase = bar + BASE_PADDING;

            switch (panel.position) {
                case 'top-left':
                    styles.top = `${topBase + offset}px`;
                    styles.left = `${BASE_PADDING}px`;
                    break;
                case 'top-right':
                    styles.top = `${topBase + offset}px`;
                    styles.right = `${BASE_PADDING}px`;
                    break;
                case 'bottom-left':
                    styles.bottom = `${bottomBase + offset}px`;
                    styles.left = `${BASE_PADDING}px`;
                    break;
                case 'bottom-right':
                    styles.bottom = `${bottomBase + offset}px`;
                    styles.right = `${BASE_PADDING}px`;
                    break;
            }

            styles.maxHeight = `calc(100vh - ${topBase + bottomBase + offset}px)`;

            return styles;
        },

        getClosestPosition(
            x: number,
            y: number,
            windowWidth: number,
            windowHeight: number
        ): PanelPosition {
            const centerX = windowWidth / 2;
            const centerY = windowHeight / 2;

            const isLeft = x < centerX;
            const isTop = y < centerY;

            if (isTop && isLeft) return 'top-left';
            if (isTop && !isLeft) return 'top-right';
            if (!isTop && isLeft) return 'bottom-left';
            return 'bottom-right';
        },

        getPanelsAtPosition(position: PanelPosition): PanelId[] {
            return state.positionOrders.get(position) || [];
        },

        getInsertionOrder(
            id: PanelId,
            position: PanelPosition,
            y: number,
            isBottom: boolean
        ): number {
            const panelsAtPosition = this.getPanelsAtPosition(position).filter((pid) => pid !== id);

            if (panelsAtPosition.length === 0) return 0;

            const panel = state.panels.get(id);
            if (!panel) return 0;

            let accumulatedHeight = isBottom ? barHeight() + BASE_PADDING : barHeight();

            for (let i = 0; i < panelsAtPosition.length; i++) {
                const otherId = panelsAtPosition[i];
                const otherPanel = state.panels.get(otherId);
                if (otherPanel && otherPanel.visible) {
                    const panelMidpoint = accumulatedHeight + otherPanel.height / 2;

                    if (isBottom) {
                        const yFromBottom = window.innerHeight - y;
                        if (yFromBottom < panelMidpoint) {
                            return i;
                        }
                    } else {
                        if (y < panelMidpoint) {
                            return i;
                        }
                    }

                    accumulatedHeight += otherPanel.height + PANEL_GAP;
                }
            }

            return panelsAtPosition.length;
        }
    };
}

export const panelsStore = createPanelsStore();
