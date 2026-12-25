<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import DesignerSlider from './DesignerSlider.svelte';
    import MenuSelect from './MenuSelect.svelte';
    import type {
        BlendMode,
        GroupBlendMode,
        HistoryActionOptions,
        Layer,
        SmartObjectData
    } from '#lib/types/designer.js';
    import type { IconName } from '#lib/icons.js';
    import { buildLayerMenu, type LayerMenuActions } from './layerContextMenu';
    import {
        correctionIcon,
        newFillOrAdjustmentEntries,
        smartObjectEntries,
        type DesignerMenuActions,
        type SmartObjectCommands
    } from './designerMenus';
    import * as smartObjectOps from './smartObjectOps';
    import { canConvertToSmartObject } from './smartObjectOps';
    import { canCloneLayer } from './cloneLayers';
    import { layerLink } from './linkedFiles';
    import { isLinkMissing } from './linkStatus.svelte';
    import type { ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
    import { guardCommands, whenIdle } from './designerCommands';
    import { handleRenameKey } from './designerKeys';
    import * as layerOps from './layerOps.svelte';
    import { correctionLabelKey, isFill } from './corrections';
    import { fillPreview, type Fill } from './fills';
    import { isStyleActive } from './layerStyleFormat';
    import { BLEND_MODES, GROUP_BLEND_MODES, modeOptions, type ModeOption } from './blendModes';
    import { isCorrectionBlend } from './customBlend';
    import { THUMBNAIL_SIZE, layerThumbnail, type ThumbnailParams } from './layerThumbnail';
    import { layerPixelRevision } from './pixelRevisions';
    import { applyLayerDrop, dropPlace, type DropTarget } from './layerDrag';
    import { isVectorLayer, layerPixels } from './vectorLayers';

    interface Props {
        embedded?: boolean;
        /** Records a history step; without it layer operations cannot be undone. */
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
        /** Mask invert and apply go through the canvas because they change pixels. */
        onMaskOp?: (op: 'invert' | 'apply') => void;
        /** Layer style is edited in a dialog; layer adjustments in the Properties tab. */
        onEditStyle?: (layer: Layer) => void;
        onEditAdjustment?: (layer: Layer) => void;
        /** Smart filter dialog: its parameters, or its blend mode and opacity. */
        onEditSmartFilter?: (layer: Layer, filterId: string, part: 'params' | 'blend') => void;
        /** New fill or adjustment layer; the mode creates it and shows its Properties. */
        onNewLayerContent?: Pick<DesignerMenuActions, 'onNewFillLayer' | 'onNewAdjustmentLayer'>;
        /** Smart object commands; the mode asks for the file and the filter mask. */
        smartActions?: SmartObjectCommands;
    }

    let {
        embedded = false,
        onHistory,
        onMaskOp,
        onEditStyle,
        onEditAdjustment,
        onEditSmartFilter,
        onNewLayerContent,
        smartActions
    }: Props = $props();

    let editingLayerName = $state<string | null>(null);
    let editedName = $state('');

    function history(action: string, options?: HistoryActionOptions) {
        onHistory?.(action, options);
    }

    /** Movement in screen pixels after which a press counts as a drag. */
    const DRAG_THRESHOLD = 4;

    interface LayerDrag {
        layerId: string;
        pointerId: number;
        startY: number;
        /** Cursor offset inside the row; the row copy follows the cursor with the same offset. */
        grabOffset: number;
        row: HTMLElement;
        started: boolean;
    }

    let listElement = $state<HTMLElement | null>(null);
    let panelElement = $state<HTMLElement | null>(null);
    let drag: LayerDrag | null = null;
    let draggingLayerId = $state<string | null>(null);
    let dropTarget = $state<DropTarget | null>(null);
    let dropLine = $state<{ top: number; indent: number } | null>(null);
    let ghost = $state<{ top: number; left: number; width: number; row: HTMLElement } | null>(null);
    /**
     * The click that ends a drag must not select the row. The flag is cleared at the end of the
     * task so it cannot swallow a later click.
     */
    let suppressClick = false;

    /**
     * Row dragging uses pointer events because Tauri intercepts HTML5 drag-and-drop into the
     * window (`dragDropEnabled`).
     */
    function handleRowPointerDown(event: PointerEvent, layerId: string) {
        if (event.button !== 0 || editingLayerName === layerId) return;
        if ((event.target as HTMLElement).closest('button, input')) return;
        const row = event.currentTarget as HTMLElement;
        drag = {
            layerId,
            pointerId: event.pointerId,
            startY: event.clientY,
            grabOffset: event.clientY - row.getBoundingClientRect().top,
            row,
            started: false
        };
    }

    function handleRowPointerMove(event: PointerEvent) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        if (!drag.started) {
            if (Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD) return;
            drag.started = true;
            drag.row.setPointerCapture(event.pointerId);
            draggingLayerId = drag.layerId;
        }
        autoScroll(event.clientY);
        updateGhost(event.clientY);
        updateDropTarget(event.clientY);
    }

    function handleRowPointerUp(event: PointerEvent) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const finished = drag;
        const target = dropTarget;
        endDrag();
        if (!finished.started) return;
        suppressClick = true;
        setTimeout(() => (suppressClick = false), 0);
        if (!target) return;
        const selected = designerStore.state.selectedLayerIds;
        const moved = selected.includes(finished.layerId) ? selected : [finished.layerId];
        const next = applyLayerDrop(layers, groups, moved, target);
        if (!next) return;
        designerStore.reorderLayers(next);
        history('layerOrder', { layerIds: [] });
    }

    function endDrag() {
        drag = null;
        draggingLayerId = null;
        dropTarget = null;
        dropLine = null;
        ghost = null;
    }

    function autoScroll(clientY: number) {
        if (!listElement) return;
        const rect = listElement.getBoundingClientRect();
        const edge = 24;
        if (clientY < rect.top + edge) listElement.scrollTop -= 8;
        else if (clientY > rect.bottom - edge) listElement.scrollTop += 8;
    }

    function updateGhost(clientY: number) {
        if (!drag || !panelElement) return;
        const panelRect = panelElement.getBoundingClientRect();
        const rowRect = drag.row.getBoundingClientRect();
        ghost = {
            top: clientY - drag.grabOffset - panelRect.top,
            left: rowRect.left - panelRect.left,
            width: rowRect.width,
            row: drag.row
        };
    }

    function updateDropTarget(clientY: number) {
        if (!listElement) return;
        const rows = [...listElement.querySelectorAll<HTMLElement>('[data-drop-id]')];
        if (rows.length === 0) return;
        const hit =
            rows.find((row) => clientY < row.getBoundingClientRect().bottom) ?? rows.at(-1)!;
        const rect = hit.getBoundingClientRect();
        const kind = hit.dataset.dropKind === 'group' ? 'group' : 'layer';
        const id = hit.dataset.dropId!;
        const depth = Number(hit.dataset.depth ?? 0);
        const place = dropPlace(kind, Math.max(0, clientY - rect.top), rect.height);
        const listRect = listElement.getBoundingClientRect();
        const rowTop = rect.top - listRect.top + listElement.scrollTop;

        if (kind === 'group') {
            dropTarget = { kind, groupId: id, place: place === 'above' ? 'above' : 'into' };
            dropLine =
                place === 'above'
                    ? { top: rowTop, indent: depth * 12 }
                    : { top: rowTop + rect.height, indent: (depth + 1) * 12 };
        } else {
            dropTarget = { kind, layerId: id, place: place === 'above' ? 'above' : 'below' };
            dropLine = {
                top: place === 'above' ? rowTop : rowTop + rect.height,
                indent: depth * 12
            };
        }
    }

    /**
     * Row copy under the cursor. Thumbnail canvases clone empty, so their pixels are copied
     * separately.
     */
    function ghostContent(node: HTMLElement, row: HTMLElement) {
        const copy = row.cloneNode(true) as HTMLElement;
        const sources = row.querySelectorAll('canvas');
        copy.querySelectorAll('canvas').forEach((canvas, index) => {
            const source = sources[index];
            if (!source) return;
            canvas.width = source.width;
            canvas.height = source.height;
            canvas.getContext('2d')?.drawImage(source, 0, 0);
        });
        copy.removeAttribute('data-drop-id');
        copy.classList.remove('dragging');
        node.replaceChildren(copy);
    }

    const layers = $derived(designerStore.state.layers);
    const activeLayerId = $derived(designerStore.state.activeLayerId);
    const selectedLayerIds = $derived(designerStore.state.selectedLayerIds);

    const historyStep = $derived(
        designerStore.state.history[designerStore.state.historyIndex]?.id ?? ''
    );

    const blendOptions = $derived(modeOptions(BLEND_MODES, $t));

    /** `placeCorrection` supports no per-pixel modes except Dissolve. */
    const adjustmentBlendOptions = $derived(
        modeOptions(
            BLEND_MODES.filter((mode) => isCorrectionBlend(mode.value)),
            $t
        )
    );

    const groupBlendOptions = $derived(modeOptions(GROUP_BLEND_MODES, $t));

    /**
     * A history step change triggers the row update; the thumbnail is redrawn only for layers
     * whose pixels changed since the last draw.
     */
    function pixelVersion(layer: Layer): string {
        return `${historyStep && layerPixelRevision(layer.id)}`;
    }

    /**
     * A vector layer's raster is one canvas redrawn in place, so the version includes the
     * document revision: editing text before the input closes writes no history step.
     */
    function thumbnailOf(layer: Layer): Omit<ThumbnailParams, 'kind'> {
        if (!isVectorLayer(layer) && !layer.colorize?.result) {
            return { source: layer.canvas, version: pixelVersion(layer) };
        }
        const { canvasWidth: width, canvasHeight: height } = designerStore.state;
        const pixels = layerPixels(layer, width, height);
        return {
            source: pixels?.image ?? null,
            version: `${historyStep}:${designerStore.state.revision}`,
            frame: pixels ? { x: pixels.x, y: pixels.y, width, height } : undefined
        };
    }

    /** A fill layer's thumbnail shows the fill itself across the whole document. */
    function fillThumbnailOf(fill: Fill): ThumbnailParams {
        const { canvasWidth: width, canvasHeight: height } = designerStore.state;
        const side = Math.round(THUMBNAIL_SIZE * (globalThis.devicePixelRatio ?? 1));
        return {
            source: fillPreview(fill, { width, height }, side),
            version: `${width}x${height}`,
            kind: 'image'
        };
    }

    function setOpacity(layerId: string, value: number) {
        designerStore.setLayerOpacity(layerId, value);
        history('layerOpacity', { layerIds: [], merge: `layerOpacity:${layerId}` });
    }

    function setBlend(layerId: string, mode: BlendMode) {
        designerStore.setLayerBlendMode(layerId, mode);
        history('layerBlend', { layerIds: [] });
    }

    function setGroupOpacity(groupId: string, value: number) {
        designerStore.setGroupOpacity(groupId, value);
        history('groupOpacity', { layerIds: [], merge: `groupOpacity:${groupId}` });
    }

    function setGroupBlend(groupId: string, mode: GroupBlendMode) {
        designerStore.setGroupBlendMode(groupId, mode);
        history('groupBlend', { layerIds: [] });
    }

    /**
     * Group whose opacity and mode are shown above the list. Panel state; the store has no
     * "active group".
     */
    let focusedGroupId = $state<string | null>(null);
    const focusedGroup = $derived(
        designerStore.state.layerGroups.find((group) => group.id === focusedGroupId) ?? null
    );

    function toggleVisibility(layer: Layer) {
        designerStore.setLayerVisibility(layer.id, !layer.visible);
        history('layerVisibility', { layerIds: [] });
    }

    function toggleLock(layer: Layer) {
        designerStore.setLayerLocked(layer.id, !layer.locked);
        history('layerLock', { layerIds: [] });
    }

    function startRenaming(layer: Layer) {
        editingLayerName = layer.id;
        editedName = layer.name;
    }

    function finishRenaming() {
        if (editingLayerName && editedName.trim()) {
            designerStore.setLayerName(editingLayerName, editedName.trim());
            history('layerRename', { layerIds: [] });
        }
        editingLayerName = null;
    }

    /**
     * Arrows move focus to the adjacent layer row without selecting it, because selection
     * changes what the brush paints into. Group rows are skipped.
     */
    function focusNeighbourRow(row: HTMLElement, step: 1 | -1) {
        const rows = [...(listElement?.querySelectorAll<HTMLElement>('.layer-item') ?? [])];
        rows[rows.indexOf(row) + step]?.focus();
    }

    function handleLayerKeydown(e: KeyboardEvent, layer: Layer) {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            focusNeighbourRow(e.currentTarget as HTMLElement, e.key === 'ArrowDown' ? 1 : -1);
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            designerStore.setActiveLayer(layer.id);
        } else if (e.key === 'F2') {
            e.preventDefault();
            startRenaming(layer);
        } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
            e.preventDefault();
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            openLayerMenu(layer, rect.left + rect.width / 2, rect.bottom);
        }
    }

    /**
     * Enter and Escape return focus to the row when the field disappears.
     */
    function handleRenameKeydown(e: KeyboardEvent) {
        const row = (e.currentTarget as HTMLElement).closest<HTMLElement>('.layer-item');
        handleRenameKey(e, {
            commit: () => {
                finishRenaming();
                row?.focus();
            },
            cancel: () => {
                editingLayerName = null;
                row?.focus();
            }
        });
    }

    const addLayer = whenIdle(() => layerOps.addLayer(history));

    const duplicateLayer = whenIdle((layer: Layer) => layerOps.duplicateLayer(layer.id, history));

    const mergeDown = whenIdle((layer: Layer) => layerOps.mergeLayerDown(layer.id, history));

    const toggleMask = whenIdle((layer: Layer) => layerOps.toggleLayerMask(layer.id, history));

    const groupLayer = whenIdle((layer: Layer) => layerOps.groupLayer(layer.id, history));

    const ungroupLayer = whenIdle((layer: Layer) => layerOps.ungroupLayer(layer.id, history));

    const confirmDelete = whenIdle((layer: Layer) => layerOps.requestLayerDelete(layer));

    const rasterize = whenIdle((layer: Layer) => layerOps.rasterizeLayer(layer.id, history));

    const toggleLink = whenIdle(() => layerOps.toggleLink(history));

    /** What the chain button does to the selected layers; `null` when it does nothing. */
    const linkState = $derived.by((): 'link' | 'unlink' | null => {
        const selected = layers.filter((layer) => selectedLayerIds.includes(layer.id));
        if (selected.length > 0 && selected.every((layer) => linkedIds.has(layer.id))) {
            return 'unlink';
        }
        return selected.length >= 2 ? 'link' : null;
    });

    /** Layers linked to at least one other layer. */
    const linkedIds = $derived(
        new Set(layers.filter((layer) => layerOps.isLinked(layer)).map((layer) => layer.id))
    );

    function openNewContentMenu(event: MouseEvent) {
        const actions = onNewLayerContent;
        if (!actions) return;
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        contextMenuStore.open(
            rect.left,
            rect.top,
            newFillOrAdjustmentEntries($t, actions),
            'designer-layers'
        );
    }

    function openLayerMenu(layer: Layer, x: number, y: number) {
        if (!designerStore.state.selectedLayerIds.includes(layer.id)) {
            designerStore.setActiveLayer(layer.id);
        }
        contextMenuStore.open(
            x,
            y,
            buildLayerMenu(
                layer,
                guardCommands<LayerMenuActions>({
                    canMergeDown: designerStore.mergeDownBlocker(layer.id) === null,
                    mergeDownHint: layerOps.mergeDownHint(layer.id),
                    canDelete: layers.length > 1,
                    canClip: layers.findIndex((l) => l.id === layer.id) > 0,
                    canRasterize: isVectorLayer(layer) || !!layer.colorize?.result,
                    onDuplicate: () => duplicateLayer(layer),
                    canClone: canCloneLayer(layer),
                    onClone: () => layerOps.cloneLayer(layer.id, history),
                    onDelete: () => confirmDelete(layer),
                    onMergeDown: () => mergeDown(layer),
                    onToggleMask: () => toggleMask(layer),
                    onToggleMaskView: () => layerOps.toggleMaskView(layer.id),
                    onInvertMask: () => onMaskOp?.('invert'),
                    onApplyMask: () => onMaskOp?.('apply'),
                    onToggleClipped: () => layerOps.toggleClipped(layer.id, history),
                    onEditStyle: () => onEditStyle?.(layer),
                    canPasteStyle: layerOps.copiedStyle() !== null,
                    onCopyStyle: () => layerOps.copyLayerStyle(layer.id),
                    onPasteStyle: () => layerOps.pasteLayerStyle(layer, history),
                    onClearStyle: () => layerOps.clearLayerStyle(layer, history),
                    onEditAdjustment: () => onEditAdjustment?.(layer),
                    onRasterize: () => rasterize(layer),
                    onToggleLock: () => toggleLock(layer),
                    onToggleVisibility: () => toggleVisibility(layer),
                    onMoveUp: () => layerOps.moveLayer(layer.id, 'up', history),
                    onMoveDown: () => layerOps.moveLayer(layer.id, 'down', history),
                    onGroup: () => groupLayer(layer),
                    onUngroup: () => ungroupLayer(layer),
                    canConvertToSmartObject: canConvertToSmartObject(
                        layerOps.commandTargets(layer)
                    ),
                    ...smartCommands()
                })
            ),
            'designer-layers'
        );
    }

    const KIND_ICONS: Partial<Record<Layer['kind'], IconName>> = {
        text: 'toolText',
        shape: 'toolShapeRect',
        smart: 'smartObject',
        clone: 'layers'
    };

    /** Moves a smart filter within its object's list, which changes the application order. */
    let filterDrag = $state<{
        layerId: string;
        filterId: string;
        pointerId: number;
        startY: number;
        started: boolean;
    } | null>(null);
    let filterDrop = $state<{ filterId: string; place: 'before' | 'after' } | null>(null);

    function startFilterDrag(event: PointerEvent, layerId: string, filterId: string) {
        if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
        event.stopPropagation();
        filterDrag = {
            layerId,
            filterId,
            pointerId: event.pointerId,
            startY: event.clientY,
            started: false
        };
    }

    function moveFilterDrag(event: PointerEvent) {
        const drag = filterDrag;
        if (!drag || event.pointerId !== drag.pointerId) return;
        if (!drag.started) {
            if (Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD) return;
            drag.started = true;
            (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        }
        const rows = [
            ...(listElement?.querySelectorAll<HTMLElement>(
                `[data-smart-filter-of="${drag.layerId}"]`
            ) ?? [])
        ];
        const hit =
            rows.find((row) => event.clientY < row.getBoundingClientRect().bottom) ?? rows.at(-1);
        const filterId = hit?.dataset.smartFilter;
        if (!hit || !filterId) return;
        const rect = hit.getBoundingClientRect();
        filterDrop = {
            filterId,
            place: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
        };
    }

    /**
     * Rows are in reverse application order, so "above a row" means the slot after its filter
     * in the bottom-to-top list.
     */
    function endFilterDrag(event: PointerEvent) {
        const drag = filterDrag;
        const drop = filterDrop;
        filterDrag = null;
        filterDrop = null;
        if (!drag?.started || !drop || event.pointerId !== drag.pointerId) return;
        const filters = layers.find((layer) => layer.id === drag.layerId)?.smart?.filters ?? [];
        const target = filters.findIndex((filter) => filter.id === drop.filterId);
        const from = filters.findIndex((filter) => filter.id === drag.filterId);
        if (target < 0 || from < 0) return;
        let index = drop.place === 'before' ? target + 1 : target;
        if (from < index) index -= 1;
        smartObjectOps.moveSmartFilter(drag.layerId, drag.filterId, index, history);
    }

    function smartCommands(): SmartObjectCommands {
        const noop = () => {};
        return {
            onConvertToSmartObject: smartActions?.onConvertToSmartObject ?? noop,
            onReplaceContents: smartActions?.onReplaceContents ?? noop,
            onToggleSmartFilterMask: smartActions?.onToggleSmartFilterMask ?? noop,
            onInvertSmartFilterMask: smartActions?.onInvertSmartFilterMask ?? noop,
            onToggleSmartFilterMaskEnabled: smartActions?.onToggleSmartFilterMaskEnabled ?? noop,
            onUpdateLinked: smartActions?.onUpdateLinked ?? noop,
            onRelinkFile: smartActions?.onRelinkFile ?? noop,
            onEmbedLinked: smartActions?.onEmbedLinked ?? noop
        };
    }

    /** Menu of the Smart Filters row: the filter mask and visibility of the whole list. */
    function openSmartFiltersMenu(layer: Layer, x: number, y: number) {
        designerStore.setActiveLayer(layer.id);
        const entries: ContextMenuEntry[] = [
            {
                id: 'smartFiltersVisibility',
                label: layer.smart?.filtersVisible
                    ? $t('designer.smart.hideFilters')
                    : $t('designer.smart.showFilters'),
                icon: layer.smart?.filtersVisible ? 'eyeOff' : 'eye',
                action: () => smartObjectOps.toggleSmartFiltersVisible(layer.id, history)
            },
            ...(smartObjectEntries($t, layer, {
                ...smartCommands(),
                canConvertToSmartObject: false
            }).find((entry) => entry.id === 'smartFilterMask')?.submenu ?? [])
        ];
        contextMenuStore.open(x, y, guardEntries(entries), 'designer-layers');
    }

    function openSmartFilterMenu(layer: Layer, filterId: string, x: number, y: number) {
        designerStore.setActiveLayer(layer.id);
        const filter = smartObjectOps.smartFilterOf(layer.id, filterId);
        if (!filter) return;
        const entries: ContextMenuEntry[] = [
            {
                id: 'smartFilterEdit',
                label: $t('designer.smart.editFilter'),
                icon: 'adjustmentLayer',
                action: () => onEditSmartFilter?.(layer, filterId, 'params')
            },
            {
                id: 'smartFilterBlend',
                label: $t('designer.smart.blendOptions'),
                icon: 'blendOptions',
                action: () => onEditSmartFilter?.(layer, filterId, 'blend')
            },
            {
                id: 'smartFilterVisibility',
                label: filter.visible
                    ? $t('designer.smart.hideFilter')
                    : $t('designer.smart.showFilter'),
                icon: filter.visible ? 'eyeOff' : 'eye',
                action: () => smartObjectOps.toggleSmartFilterVisible(layer.id, filterId, history)
            },
            { type: 'divider' },
            {
                id: 'smartFilterDelete',
                label: $t('designer.smart.deleteFilter'),
                icon: 'delete',
                danger: true,
                action: () => smartObjectOps.removeSmartFilter(layer.id, filterId, history)
            }
        ];
        contextMenuStore.open(x, y, guardEntries(entries), 'designer-layers');
    }

    function guardEntries(entries: ContextMenuEntry[]): ContextMenuEntry[] {
        return entries.map((entry) =>
            'action' in entry && entry.action
                ? { ...entry, action: whenIdle(entry.action) }
                : 'submenu' in entry && entry.submenu
                  ? { ...entry, submenu: guardEntries(entry.submenu) }
                  : entry
        );
    }

    function handleLayerClick(event: MouseEvent, layer: Layer) {
        if (suppressClick) {
            suppressClick = false;
            return;
        }
        focusedGroupId = null;
        const thumbnail =
            event.target instanceof Element
                ? event.target.closest<HTMLElement>('[data-thumbnail]')?.dataset.thumbnail
                : undefined;
        if (thumbnail === 'mask' && layer.mask && event.shiftKey) {
            designerStore.toggleLayerMask(layer.id);
            history('layerMask', { layerIds: [] });
            return;
        }
        if (thumbnail === 'mask' && layer.mask && event.altKey) {
            designerStore.toggleMaskVisible(layer.id);
            return;
        }
        if (event.ctrlKey || event.metaKey) designerStore.toggleLayerSelection(layer.id);
        else if (event.shiftKey) designerStore.selectLayerRange(layer.id);
        else designerStore.setActiveLayer(layer.id);
        if (thumbnail) designerStore.setMaskTarget(layer.id, thumbnail === 'mask');
    }

    const activeLayer = $derived(layers.find((l) => l.id === activeLayerId) ?? null);
    const activeMaskEnabled = $derived(!!activeLayer?.mask);
    const groups = $derived(designerStore.state.layerGroups);

    interface DisplayItem {
        kind: 'group-header' | 'layer';
        group?: (typeof groups)[0];
        layer?: (typeof layers)[0];
        /** Number of enclosing groups; the row indent is derived from it. */
        depth: number;
    }

    /**
     * Chain of groups from the outermost to the one containing the layer. Stops on a repeated
     * group to survive a nesting cycle.
     */
    function groupChain(groupId: string | null): string[] {
        const chain: string[] = [];
        for (let at = groupId; at && !chain.includes(at);) {
            chain.unshift(at);
            at = groups.find((g) => g.id === at)?.parentId ?? null;
        }
        return chain;
    }

    /** Whether the group or any group enclosing it is collapsed. */
    function collapsedSomewhere(groupId: string | null): boolean {
        return groupChain(groupId).some(
            (id) => groups.find((g) => g.id === id)?.collapsed ?? false
        );
    }

    const displayItems = $derived.by(() => {
        const reversed = [...layers].reverse();
        const items: DisplayItem[] = [];
        const seenGroupIds: string[] = [];

        for (const layer of reversed) {
            const chain = groupChain(layer.groupId);
            for (const [depth, groupId] of chain.entries()) {
                if (seenGroupIds.includes(groupId)) continue;
                seenGroupIds.push(groupId);
                const group = groups.find((g) => g.id === groupId);
                if (group && !collapsedSomewhere(group.parentId)) {
                    items.push({ kind: 'group-header', group, depth });
                }
            }

            if (collapsedSomewhere(layer.groupId)) continue;
            items.push({ kind: 'layer', layer, depth: chain.length });
        }

        return items;
    });
</script>

<div class="layers-panel" class:embedded bind:this={panelElement}>
    {#if ghost}
        <div
            class="drag-ghost"
            style:top="{ghost.top}px"
            style:left="{ghost.left}px"
            style:width="{ghost.width}px"
            use:ghostContent={ghost.row}
        ></div>
    {/if}
    {#if !embedded}
        <div class="layers-header">
            <h3 class="layers-title">{$t('layers.title')}</h3>
        </div>
    {/if}

    {#snippet compositingControls(
        blendMode: GroupBlendMode,
        options: ModeOption<GroupBlendMode>[],
        opacity: number,
        onBlend: (mode: GroupBlendMode) => void,
        onOpacity: (value: number) => void
    )}
        <MenuSelect
            value={blendMode}
            {options}
            label={$t('layers.blend')}
            stretch
            onchange={onBlend}
        />
        <DesignerSlider
            value={opacity}
            min={0}
            max={100}
            unit="%"
            resetValue={100}
            label={$t('layers.opacity')}
            onchange={onOpacity}
        />
    {/snippet}

    {#if focusedGroup}
        {@const group = focusedGroup}
        <div class="active-layer-controls">
            <span class="controls-owner">
                <Icon name="folder" size={12} strokeWidth={1.5} />
                {group.name}
            </span>
            {@render compositingControls(
                group.blendMode,
                groupBlendOptions,
                group.opacity,
                (mode) => setGroupBlend(group.id, mode),
                (value) => setGroupOpacity(group.id, value)
            )}
        </div>
    {:else if activeLayer}
        {@const layer = activeLayer}
        <div class="active-layer-controls">
            {@render compositingControls(
                layer.blendMode,
                layer.kind === 'adjustment' ? adjustmentBlendOptions : blendOptions,
                layer.opacity,
                (mode) => mode !== 'pass-through' && setBlend(layer.id, mode),
                (value) => setOpacity(layer.id, value)
            )}
            <div class="lock-row" role="group" aria-label={$t('layers.locks')}>
                <span class="lock-label">{$t('layers.locks')}</span>
                <IconButton
                    size={24}
                    active={layer.locked}
                    title={layer.locked ? $t('layers.unlock') : $t('layers.lock')}
                    onclick={() => toggleLock(layer)}
                >
                    <Icon name="lock" size={14} strokeWidth={1.5} />
                </IconButton>
                <IconButton
                    size={24}
                    active={layer.lockTransparency ?? false}
                    title={$t('layers.lockTransparency')}
                    onclick={() => {
                        designerStore.setLayerLockTransparency(layer.id, !layer.lockTransparency);
                        history('layerLock', { layerIds: [] });
                    }}
                >
                    <Icon name="grid" size={14} strokeWidth={1.5} />
                </IconButton>
                <IconButton
                    size={24}
                    active={layer.lockPosition ?? false}
                    title={$t('layers.lockPosition')}
                    onclick={() => {
                        designerStore.setLayerLockPosition(layer.id, !layer.lockPosition);
                        history('layerLock', { layerIds: [] });
                    }}
                >
                    <Icon name="toolMove" size={14} strokeWidth={1.5} />
                </IconButton>
            </div>
        </div>
    {/if}

    <div class="layers-list" role="listbox" aria-label={$t('layers.title')} bind:this={listElement}>
        {#if dropLine}
            <div
                class="drop-line"
                style:top="{dropLine.top}px"
                style:--layer-indent="{dropLine.indent}px"
            ></div>
        {/if}
        {#each displayItems as item (item.kind === 'group-header' ? `g-${item.group?.id}` : `l-${item.layer?.id}`)}
            {#if item.kind === 'group-header' && item.group}
                <div
                    class="group-header"
                    class:hidden-layer={!item.group.visible}
                    class:active={focusedGroupId === item.group.id}
                    class:drop-into={dropTarget?.kind === 'group' &&
                        dropTarget.groupId === item.group.id &&
                        dropTarget.place === 'into'}
                    style:--layer-indent="{item.depth * 12}px"
                    data-drop-kind="group"
                    data-drop-id={item.group.id}
                    data-depth={item.depth}
                >
                    <button
                        class="group-collapse"
                        aria-expanded={!item.group.collapsed}
                        aria-label={item.group.collapsed
                            ? $t('layers.expandGroup')
                            : $t('layers.collapseGroup')}
                        onclick={() => designerStore.toggleGroupCollapsed(item.group!.id)}
                    >
                        <svg
                            class="collapse-icon"
                            class:collapsed={item.group.collapsed}
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                        >
                            <polyline points="6 9 12 15 18 9" />
                        </svg>
                    </button>
                    <button
                        class="group-toggle"
                        aria-pressed={focusedGroupId === item.group.id}
                        onclick={() => (focusedGroupId = item.group!.id)}
                        ondblclick={() => designerStore.toggleGroupCollapsed(item.group!.id)}
                    >
                        <Icon name="folder" size={14} strokeWidth={1.5} />
                        <span class="group-name">{item.group.name}</span>
                    </button>
                    <IconButton
                        size={20}
                        title={item.group.visible ? $t('layers.hide') : $t('layers.show')}
                        onclick={() => {
                            const g = item.group!;
                            designerStore.setGroupVisibility(g.id, !g.visible);
                            history('layerVisibility', { layerIds: [] });
                        }}
                    >
                        <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.5"
                        >
                            {#if item.group.visible}
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                            {:else}
                                <line x1="1" y1="1" x2="23" y2="23" />
                            {/if}
                        </svg>
                    </IconButton>
                </div>
            {:else if item.layer}
                <div
                    class="layer-item"
                    role="option"
                    tabindex="0"
                    aria-selected={selectedLayerIds.includes(item.layer.id)}
                    data-designer-keys="F2 ContextMenu Shift+F10"
                    onkeydown={(e) => handleLayerKeydown(e, item.layer!)}
                    class:active={item.layer.id === activeLayerId}
                    class:selected={selectedLayerIds.includes(item.layer.id)}
                    class:hidden-layer={!item.layer.visible}
                    style:--layer-indent="{item.depth * 12}px"
                    class:dragging={draggingLayerId === item.layer.id}
                    data-drop-kind="layer"
                    data-drop-id={item.layer.id}
                    data-depth={item.depth}
                    onclick={(event) => handleLayerClick(event, item.layer!)}
                    ondblclick={() => {
                        if (item.layer!.kind !== 'adjustment') onEditStyle?.(item.layer!);
                    }}
                    oncontextmenu={(e) => {
                        e.preventDefault();
                        openLayerMenu(item.layer!, e.clientX, e.clientY);
                    }}
                    onpointerdown={(e) => handleRowPointerDown(e, item.layer!.id)}
                    onpointermove={handleRowPointerMove}
                    onpointerup={handleRowPointerUp}
                    onpointercancel={endDrag}
                >
                    <IconButton
                        size={20}
                        onclick={(e) => {
                            e.stopPropagation();
                            toggleVisibility(item.layer!);
                        }}
                        ondblclick={(e) => e.stopPropagation()}
                        title={item.layer.visible ? $t('layers.hide') : $t('layers.show')}
                    >
                        <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.5"
                        >
                            {#if item.layer.visible}
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                            {:else}
                                <path
                                    d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"
                                />
                                <path
                                    d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"
                                />
                                <line x1="1" y1="1" x2="23" y2="23" />
                            {/if}
                        </svg>
                    </IconButton>

                    <div class="layer-thumbnail">
                        {#if item.layer.kind === 'adjustment'}
                            <div
                                class="adjustment-mark"
                                role="button"
                                tabindex="-1"
                                title={$t('layers.editAdjustment')}
                                ondblclick={(event) => {
                                    event.stopPropagation();
                                    onEditAdjustment?.(item.layer!);
                                }}
                            >
                                {#if item.layer.adjustment && isFill(item.layer.adjustment)}
                                    <canvas
                                        use:layerThumbnail={fillThumbnailOf(item.layer.adjustment)}
                                        aria-hidden="true"
                                    ></canvas>
                                {:else}
                                    <Icon
                                        name={item.layer.adjustment
                                            ? correctionIcon(item.layer.adjustment)
                                            : 'adjustmentLayer'}
                                        size={18}
                                        strokeWidth={1.5}
                                    />
                                {/if}
                            </div>
                        {:else}
                            <canvas
                                class:targeted={item.layer.mask &&
                                    item.layer.id === activeLayerId &&
                                    !designerStore.targetsMask(item.layer)}
                                data-thumbnail="image"
                                use:layerThumbnail={{ ...thumbnailOf(item.layer), kind: 'image' }}
                                aria-hidden="true"
                            ></canvas>
                        {/if}
                        {#if isVectorLayer(item.layer)}
                            <div
                                class="kind-indicator"
                                title={$t(`layers.kind.${item.layer.kind}`)}
                            >
                                <Icon
                                    name={KIND_ICONS[item.layer.kind] ?? 'toolShapeRect'}
                                    size={10}
                                    strokeWidth={2}
                                />
                            </div>
                        {:else if item.layer.colorize}
                            <div class="kind-indicator" title={$t('designer.colorize.badge')}>
                                <Icon name="palette" size={10} strokeWidth={2} />
                            </div>
                        {/if}
                    </div>
                    {#if item.layer.mask}
                        <div
                            class="layer-thumbnail mask-thumbnail"
                            class:disabled={!item.layer.maskEnabled}
                            class:targeted={item.layer.id === activeLayerId &&
                                designerStore.targetsMask(item.layer)}
                            data-thumbnail="mask"
                            title={$t('layers.maskTargetHint')}
                        >
                            <canvas
                                use:layerThumbnail={{
                                    source: item.layer.mask,
                                    version: pixelVersion(item.layer),
                                    kind: 'mask'
                                }}
                                aria-hidden="true"
                            ></canvas>
                        </div>
                    {/if}

                    <div class="layer-info">
                        {#if editingLayerName === item.layer.id}
                            <!-- Shown only on an explicit rename command. -->
                            <!-- svelte-ignore a11y_autofocus -->
                            <input
                                class="layer-name-input underline-field"
                                type="text"
                                aria-label={$t('layers.nameField')}
                                bind:value={editedName}
                                onblur={finishRenaming}
                                onkeydown={handleRenameKeydown}
                                autofocus
                                onclick={(e) => e.stopPropagation()}
                            />
                        {:else}
                            <!-- svelte-ignore a11y_no_static_element_interactions -->
                            <span
                                class="layer-name"
                                ondblclick={(event) => {
                                    event.stopPropagation();
                                    startRenaming(item.layer!);
                                }}
                            >
                                {item.layer.name}
                            </span>
                        {/if}
                    </div>

                    {#if linkedIds.has(item.layer.id)}
                        <span class="link-mark" title={$t('layers.linked')}>
                            <Icon name="link" size={12} />
                        </span>
                    {/if}
                    {@render fileLinkMark(item.layer)}
                    {#if item.layer.clipped}
                        <Icon name="clip" size={12} class="clip-icon" />
                    {/if}
                    {#if isStyleActive(item.layer.style)}
                        <span class="style-badge" title={$t('layers.styleBadge')}>fx</span>
                    {/if}
                    {#if item.layer.locked}
                        <Icon name="lock" size={12} class="lock-icon" />
                    {/if}
                </div>
                {#if item.layer.smart && item.layer.smart.filters.length > 0}
                    {@render smartFilterRows(item.layer, item.layer.smart, item.depth)}
                {/if}
            {/if}
        {/each}
    </div>

    {#snippet fileLinkMark(layer: Layer)}
        {@const link = layerLink(layer)}
        {#if link}
            {@const missing = isLinkMissing(link)}
            <span
                class="file-link-mark"
                class:missing
                title={$t(missing ? 'designer.smart.linkMissing' : 'designer.smart.linked', {
                    values: { path: link.path }
                })}
            >
                <Icon name={missing ? 'alert' : 'file'} size={12} />
            </span>
        {/if}
    {/snippet}

    {#snippet smartFilterRows(layer: Layer, smart: SmartObjectData, depth: number)}
        <div
            class="smart-filters-header"
            class:hidden-layer={!layer.visible || !smart.filtersVisible}
            style:--layer-indent="{(depth + 1) * 12}px"
            role="group"
            aria-label={$t('designer.smart.filters')}
            oncontextmenu={(event) => {
                event.preventDefault();
                openSmartFiltersMenu(layer, event.clientX, event.clientY);
            }}
        >
            <IconButton
                size={20}
                title={smart.filtersVisible
                    ? $t('designer.smart.hideFilters')
                    : $t('designer.smart.showFilters')}
                onclick={() => smartObjectOps.toggleSmartFiltersVisible(layer.id, history)}
            >
                <Icon name={smart.filtersVisible ? 'eye' : 'eyeOff'} size={14} />
            </IconButton>
            {#if smart.filterMask}
                <button
                    class="layer-thumbnail smart-mask-thumbnail mask-thumbnail"
                    class:disabled={!smart.filterMaskEnabled}
                    title={$t('designer.smart.filterMaskHint')}
                    onclick={(event) => {
                        if (event.shiftKey) {
                            smartObjectOps.toggleSmartFilterMaskEnabled(layer.id, history);
                        }
                    }}
                >
                    <canvas
                        use:layerThumbnail={{
                            source: smart.filterMask.canvas,
                            version: smart.filterMask.id,
                            kind: 'mask'
                        }}
                        aria-hidden="true"
                    ></canvas>
                </button>
            {/if}
            <span class="smart-filters-title">{$t('designer.smart.filters')}</span>
        </div>
        {#each [...smart.filters].reverse() as filter (filter.id)}
            <div
                class="smart-filter-row"
                class:hidden-layer={!layer.visible || !smart.filtersVisible || !filter.visible}
                class:dragging={filterDrag?.filterId === filter.id && filterDrag.started}
                class:drop-before={filterDrop?.filterId === filter.id &&
                    filterDrop.place === 'before'}
                class:drop-after={filterDrop?.filterId === filter.id &&
                    filterDrop.place === 'after'}
                style:--layer-indent="{(depth + 1) * 12}px"
                data-smart-filter-of={layer.id}
                data-smart-filter={filter.id}
                role="listitem"
                title={$t('designer.smart.filterRowHint')}
                ondblclick={() => onEditSmartFilter?.(layer, filter.id, 'params')}
                oncontextmenu={(event) => {
                    event.preventDefault();
                    openSmartFilterMenu(layer, filter.id, event.clientX, event.clientY);
                }}
                onpointerdown={(event) => startFilterDrag(event, layer.id, filter.id)}
                onpointermove={moveFilterDrag}
                onpointerup={endFilterDrag}
                onpointercancel={() => (filterDrag = filterDrop = null)}
            >
                <IconButton
                    size={20}
                    title={filter.visible
                        ? $t('designer.smart.hideFilter')
                        : $t('designer.smart.showFilter')}
                    onclick={() =>
                        smartObjectOps.toggleSmartFilterVisible(layer.id, filter.id, history)}
                    ondblclick={(event) => event.stopPropagation()}
                >
                    <Icon name={filter.visible ? 'eye' : 'eyeOff'} size={14} />
                </IconButton>
                <Icon name={correctionIcon(filter.correction)} size={14} strokeWidth={1.5} />
                <span class="smart-filter-name">
                    {$t(correctionLabelKey(filter.correction.kind))}
                </span>
                <IconButton
                    size={20}
                    title={$t('designer.smart.blendOptions')}
                    onclick={() => onEditSmartFilter?.(layer, filter.id, 'blend')}
                    ondblclick={(event) => event.stopPropagation()}
                >
                    <Icon name="blendOptions" size={14} />
                </IconButton>
            </div>
        {/each}
    {/snippet}

    <div class="layers-actions">
        <IconButton
            size={26}
            onclick={toggleLink}
            active={linkState === 'unlink'}
            disabled={linkState === null}
            title={linkState === 'unlink' ? $t('layers.unlink') : $t('layers.link')}
        >
            <Icon name="link" size={16} />
        </IconButton>

        <IconButton
            size={26}
            onclick={() => activeLayer && onEditStyle?.(activeLayer)}
            disabled={!activeLayer || activeLayer.kind === 'adjustment'}
            title={$t('layers.styleTitle')}
        >
            <Icon name="fx" size={16} />
        </IconButton>

        <IconButton
            size={26}
            onclick={() => activeLayer && toggleMask(activeLayer)}
            disabled={!activeLayerId}
            title={activeMaskEnabled ? $t('layers.removeMask') : $t('layers.addMask')}
        >
            <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <circle cx="12" cy="12" r="10" />
                {#if activeMaskEnabled}
                    <line x1="6" y1="6" x2="18" y2="18" />
                {:else}
                    <path d="M12 2a10 10 0 0 0 0 20" fill="currentColor" opacity="0.3" />
                {/if}
            </svg>
        </IconButton>

        <IconButton
            size={26}
            onclick={openNewContentMenu}
            disabled={!onNewLayerContent}
            title={$t('designer.fills.create')}
        >
            <Icon name="adjustmentLayer" size={16} />
        </IconButton>

        <IconButton
            size={26}
            onclick={() => activeLayer && groupLayer(activeLayer)}
            disabled={!activeLayer}
            title={$t('layers.addGroup')}
        >
            <Icon name="folder" size={16} />
        </IconButton>

        <IconButton size={26} onclick={addLayer} title={$t('layers.addLayer')}>
            <Icon name="plus" size={16} />
        </IconButton>

        <IconButton
            size={26}
            danger
            onclick={() => activeLayer && confirmDelete(activeLayer)}
            disabled={!activeLayer || layers.length <= 1}
            title={$t('layers.deleteLayer')}
        >
            <Icon name="delete" size={16} />
        </IconButton>
    </div>
</div>

<style>
    .layers-panel {
        --icon-btn-fg: var(--fullscreen-text-muted);
        --icon-btn-fg-hover: var(--fullscreen-text);
        --icon-btn-bg-hover: var(--on-dark-fill-hover);

        position: relative;
        width: 220px;
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(12px);
        border-left: 1px solid var(--fullscreen-panel-border);
        display: flex;
        flex-direction: column;
        user-select: none;
        -webkit-user-select: none;
    }

    .layers-panel.embedded {
        flex: 1 1 0;
        min-height: 0;
        width: 100%;
        background: transparent;
        backdrop-filter: none;
        border-left: none;
    }

    .layers-header {
        padding: var(--space-sm) var(--space-md);
        border-bottom: 1px solid var(--fullscreen-panel-border);
    }

    .layers-title {
        margin: 0;
        font-size: var(--font-sm);
        font-weight: var(--weight-semibold);
        color: var(--fullscreen-text-muted);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .active-layer-controls {
        padding: var(--space-sm) var(--space-md);
        border-bottom: 1px solid var(--fullscreen-panel-border);
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .lock-row {
        display: flex;
        align-items: center;
        gap: 2px;
    }

    .lock-label {
        margin-right: auto;
        font-size: var(--font-xs);
        color: var(--fullscreen-text-muted);
    }

    .layers-list {
        position: relative;
        flex: 1;
        overflow-y: auto;
        overflow-x: hidden;
    }

    .layer-item {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        width: 100%;
        padding: var(--space-xs) var(--space-sm);
        background: transparent;
        border: none;
        border-bottom: 1px solid var(--on-dark-border-soft);
        color: var(--fullscreen-text);
        cursor: pointer;
        transition: background var(--duration-fast);
        text-align: left;
    }

    .layer-item:hover {
        background: var(--on-dark-fill);
    }

    .layer-item.active {
        background: var(--on-dark-fill-hover);
        border-left: 2px solid var(--accent);
    }

    .layer-item.hidden-layer {
        opacity: 0.5;
    }

    .layer-thumbnail {
        width: 36px;
        height: 36px;
        border: 1px solid var(--on-dark-border-strong);
        border-radius: var(--radius-sm);
        overflow: hidden;
        flex-shrink: 0;
        position: relative;
        background-image:
            linear-gradient(45deg, var(--on-dark-checker-light) 25%, transparent 25%),
            linear-gradient(-45deg, var(--on-dark-checker-light) 25%, transparent 25%),
            linear-gradient(45deg, transparent 75%, var(--on-dark-checker-light) 75%),
            linear-gradient(-45deg, transparent 75%, var(--on-dark-checker-light) 75%);
        background-size: 8px 8px;
        background-position:
            0 0,
            0 4px,
            4px -4px,
            -4px 0px;
        background-color: var(--on-dark-checker-dark);
    }

    .layer-thumbnail canvas {
        display: block;
        width: 100%;
        height: 100%;
    }

    .layer-thumbnail.targeted,
    .layer-thumbnail:has(canvas.targeted) {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: 1px;
    }

    .mask-thumbnail.disabled::after {
        content: '';
        position: absolute;
        inset: 0;
        background: linear-gradient(
            to top right,
            transparent calc(50% - 1px),
            var(--on-dark-danger) calc(50% - 1px),
            var(--on-dark-danger) calc(50% + 1px),
            transparent calc(50% + 1px)
        );
    }

    .kind-indicator {
        position: absolute;
        bottom: 0;
        left: 0;
        display: flex;
        background: var(--on-dark-scrim);
        color: var(--on-dark-strong);
        padding: var(--space-3xs);
        border-radius: 0 var(--radius-xs) 0 0;
    }

    .layer-info {
        flex: 1;
        min-width: 0;
    }

    .layer-name {
        font-size: var(--font-sm);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        display: inline-block;
        max-width: 100%;
        vertical-align: middle;
    }

    .layer-name-input {
        width: 100%;
        padding: var(--space-3xs) var(--space-2xs);
        font-size: var(--font-sm);
        color: var(--fullscreen-text);
    }

    .layers-panel :global(.lock-icon) {
        color: var(--fullscreen-text-muted);
        flex-shrink: 0;
    }

    .layers-actions {
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
        padding: var(--space-xs) var(--space-sm);
        border-top: 1px solid var(--fullscreen-panel-border);
        flex-wrap: wrap;
        justify-content: center;
    }

    .group-header {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        padding: var(--space-2xs) var(--space-sm);
        background: var(--on-dark-fill);
        border-bottom: 1px solid var(--on-dark-border-soft);
        font-size: var(--font-xs);
        color: var(--fullscreen-text-muted);
    }

    .group-collapse {
        display: flex;
        align-items: center;
        flex-shrink: 0;
        padding: 0;
        background: transparent;
        border: none;
        color: inherit;
        cursor: pointer;
    }

    .group-header.active {
        background: var(--on-dark-fill-hover);
        border-left: 2px solid var(--accent);
    }

    .controls-owner {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        min-width: 0;
        font-size: var(--font-xs);
        color: var(--fullscreen-text-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .group-toggle {
        display: flex;
        flex: 1;
        min-width: 0;
        align-items: center;
        gap: var(--space-2xs);
        padding: 0;
        background: transparent;
        border: none;
        font: inherit;
        color: inherit;
        cursor: pointer;
        text-align: left;
    }

    .group-header:hover {
        background: var(--on-dark-fill-hover);
    }

    .group-header.hidden-layer {
        opacity: 0.5;
    }

    .group-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .collapse-icon {
        transition: transform var(--duration-base);
        flex-shrink: 0;
    }

    .collapse-icon.collapsed {
        transform: rotate(-90deg);
    }

    .layer-item {
        padding-left: calc(var(--space-sm) + var(--layer-indent, 0px));
    }

    .group-header {
        padding-left: calc(var(--space-sm) + var(--layer-indent, 0px));
    }

    .layer-item.selected:not(.active) {
        background: var(--on-dark-fill);
    }

    .smart-filters-header,
    .smart-filter-row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding: var(--space-3xs) var(--space-sm);
        padding-left: calc(var(--space-sm) + var(--layer-indent, 0px));
        border-bottom: 1px solid var(--on-dark-border-soft);
        color: var(--fullscreen-text);
        font-size: var(--font-xs);
    }

    .smart-filter-row {
        cursor: grab;
    }

    .smart-filter-row:hover {
        background: var(--on-dark-fill);
    }

    .smart-filter-row.dragging {
        opacity: 0.5;
    }

    .smart-filter-row.drop-before {
        box-shadow: inset 0 2px 0 var(--on-dark-accent);
    }

    .smart-filter-row.drop-after {
        box-shadow: inset 0 -2px 0 var(--on-dark-accent);
    }

    .smart-filters-header.hidden-layer,
    .smart-filter-row.hidden-layer {
        opacity: 0.5;
    }

    .smart-filters-title,
    .smart-filter-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .smart-filters-title {
        color: var(--fullscreen-text-muted);
    }

    .smart-mask-thumbnail {
        width: 24px;
        height: 24px;
        padding: 0;
        cursor: pointer;
    }

    .adjustment-mark {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 36px;
        height: 36px;
        color: var(--fullscreen-text-muted);
    }

    .link-mark,
    .file-link-mark {
        display: flex;
        flex-shrink: 0;
        color: var(--fullscreen-text-muted);
    }

    .file-link-mark.missing {
        color: var(--warning);
    }

    .layers-panel :global(.clip-icon) {
        color: var(--fullscreen-text-muted);
        flex-shrink: 0;
    }

    .style-badge {
        flex-shrink: 0;
        font-size: var(--font-xs);
        font-style: italic;
        font-weight: var(--weight-semibold);
        color: var(--fullscreen-text-muted);
    }

    .layer-item.dragging {
        opacity: 0.4;
    }

    .drag-ghost {
        position: absolute;
        z-index: 2;
        opacity: 0.7;
        pointer-events: none;
        background: var(--fullscreen-panel-bg);
        box-shadow: var(--shadow-md);
    }

    .drop-line {
        position: absolute;
        z-index: 1;
        left: calc(var(--space-sm) + var(--layer-indent, 0px));
        right: var(--space-sm);
        height: 2px;
        margin-top: -1px;
        background: var(--on-dark-accent);
        pointer-events: none;
    }

    .group-header.drop-into {
        outline: 1px solid var(--on-dark-accent);
        outline-offset: -1px;
    }
</style>
