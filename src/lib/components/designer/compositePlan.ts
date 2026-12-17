import { blendModeToComposite } from './blendCatalog';
import type {
    BlendMode,
    GlobalLight,
    Layer,
    LayerGroup,
    LayerStyle,
    PixelRect
} from '#lib/types/designer.js';
import { hasStyle } from './layerStyles';
import { maskDensity, maskFeather } from './maskProperties';
import { smartFiltersSuspended } from './smartObjects';

/**
 * Compositing rules shared by the canvas executor (`canvasCompositor.ts`) and the WebGL one
 * (`gpu/`, screen only), so the screen matches the file.
 */

export type RenderItem =
    { kind: 'layer'; layer: Layer } | { kind: 'group'; group: LayerGroup; items: RenderItem[] };

/**
 * Layers and groups bottom to top. A group sits at the position of its first layer.
 * Groups without layers are omitted.
 */
export function renderTree(layers: Layer[], groups: LayerGroup[]): RenderItem[] {
    const byId = new Map(groups.map((group) => [group.id, group]));
    const children = new Map<string, RenderItem[]>();
    const root: RenderItem[] = [];

    /** The ancestor walk stops on a repeat, because a loaded project may contain a group cycle. */
    function slotFor(groupId: string | null): RenderItem[] {
        if (!groupId || !byId.has(groupId)) return root;

        const chain: string[] = [];
        for (let at: string | null = groupId; at && byId.has(at) && !chain.includes(at);) {
            chain.unshift(at);
            at = byId.get(at)?.parentId ?? null;
        }

        let parent = root;
        for (const id of chain) {
            let bucket = children.get(id);
            const group = byId.get(id);
            if (!bucket && group) {
                bucket = [];
                children.set(id, bucket);
                parent.push({ kind: 'group', group, items: bucket });
            }
            parent = bucket ?? parent;
        }
        return parent;
    }

    for (const layer of layers) slotFor(layer.groupId).push({ kind: 'layer', layer });
    return root;
}

/**
 * A group, or a layer with the layers clipped to it. The base is the nearest unclipped layer
 * below, even a hidden one. A clipped layer without a base becomes its own base, as in Photoshop.
 */
export type CompositeUnit =
    | { kind: 'group'; group: LayerGroup; items: RenderItem[] }
    | { kind: 'layer'; layer: Layer; clipped: Layer[] };

export function compositeUnits(items: RenderItem[]): CompositeUnit[] {
    const units: CompositeUnit[] = [];
    for (const item of items) {
        if (item.kind === 'group') {
            units.push(item);
            continue;
        }
        const last = units.at(-1);
        if (item.layer.clipped && last?.kind === 'layer') last.clipped.push(item.layer);
        else units.push({ kind: 'layer', layer: item.layer, clipped: [] });
    }
    return units;
}

/**
 * `isolated` composites into its own buffer. `pass-through` draws into the target; below 100 %
 * opacity (`pass-through-mix`) the target before and after the group is mixed, like an adjustment.
 */
export type GroupPlacement = 'isolated' | 'pass-through' | 'pass-through-mix';

/**
 * What a visible unit executes. `adjustment` is an adjustment layer as base: only its mask clips
 * the series, and the layers go onto the target one by one. `clipped` holds visible layers only.
 */
export type UnitRun =
    | { kind: 'group'; group: LayerGroup; units: CompositeUnit[]; placement: GroupPlacement }
    | { kind: 'pixels'; base: Layer; clipped: Layer[] }
    | { kind: 'adjustment'; base: Layer; clipped: Layer[] };

/** `null` when a hidden group or hidden base hides the whole series. */
export function unitRun(unit: CompositeUnit): UnitRun | null {
    if (unit.kind === 'group') {
        const { group } = unit;
        if (!group.visible) return null;
        let placement: GroupPlacement = 'isolated';
        if (group.blendMode === 'pass-through') {
            placement = group.opacity >= 100 ? 'pass-through' : 'pass-through-mix';
        }
        return { kind: 'group', group, units: compositeUnits(unit.items), placement };
    }
    if (!unit.layer.visible) return null;
    const clipped = unit.clipped.filter((layer) => layer.visible);
    const kind = unit.layer.kind === 'adjustment' ? 'adjustment' : 'pixels';
    return { kind, base: unit.layer, clipped };
}

/** `shown` displays the mask itself on black, without styles. `clips` cuts the layer pixels. */
export type MaskRole = 'shown' | 'clips' | 'none';

export function maskRole(layer: Layer, hasMask: boolean): MaskRole {
    if (!hasMask) return 'none';
    if (layer.maskVisible) return 'shown';
    return layer.maskEnabled ? 'clips' : 'none';
}

/** Style applied to what the mask leaves, as in Photoshop with "Layer mask hides effects" off. */
export function layerStyleFor(layer: Layer, role: MaskRole): LayerStyle | null {
    if (role === 'shown') return null;
    return hasStyle(layer) ? layer.style : null;
}

/**
 * How a pixel-less layer's result lands on its input: `replace` by coverage times opacity,
 * `blend` for canvas modes, `dissolve` by document noise. Other modes act as normal.
 */
export type CorrectionPlacement =
    { kind: 'replace' } | { kind: 'dissolve' } | { kind: 'blend'; mode: BlendMode };

export function correctionPlacement(mode: BlendMode): CorrectionPlacement {
    if (mode === 'dissolve') return { kind: 'dissolve' };
    const composite = blendModeToComposite(mode);
    return composite === 'source-over' ? { kind: 'replace' } : { kind: 'blend', mode };
}

/** Object numbering for prints: parameters and canvases are compared by reference. */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

export function idOf(value: object | null | undefined): number {
    if (!value) return 0;
    let id = objectIds.get(value);
    if (id === undefined) {
        id = nextObjectId++;
        objectIds.set(value, id);
    }
    return id;
}

/** Checkpoint print of everything but pixels that affects the layer's contribution. */
export function layerPrint(layer: Layer): string {
    return [
        layer.id,
        layer.kind,
        idOf(layer.canvas),
        idOf(layer.mask),
        Number(layer.visible),
        Number(layer.maskEnabled),
        Number(layer.maskVisible),
        maskDensity(layer),
        maskFeather(layer),
        Number(layer.clipped),
        layer.opacity,
        layer.blendMode,
        idOf(layer.style),
        idOf(layer.adjustment),
        idOf(layer.text),
        idOf(layer.shape),
        idOf(layer.smart),
        idOf(layer.clone),
        idOf(layer.colorize),
        Number(smartFiltersSuspended(layer.id))
    ].join(':');
}

/** Print of everything but pixels that the flatten of the whole document depends on. */
export function documentPrint(
    layers: readonly Layer[],
    groups: readonly LayerGroup[],
    light: GlobalLight
): string {
    return [
        idOf(light),
        ...layers.map((layer) => `${layerPrint(layer)}:${layer.groupId}`),
        ...groups.map((group) =>
            [group.id, Number(group.visible), group.opacity, group.blendMode, group.parentId].join(
                ':'
            )
        )
    ].join('|');
}

/** Print of a unit; pushes the layers whose pixel revisions it reads onto `layers`. */
export function unitPrint(unit: CompositeUnit, layers: Layer[]): string {
    if (unit.kind === 'layer') {
        layers.push(unit.layer, ...unit.clipped);
        return [unit.layer, ...unit.clipped].map(layerPrint).join(',');
    }
    const { group } = unit;
    const head = [group.id, Number(group.visible), group.opacity, group.blendMode].join(':');
    const inner = compositeUnits(unit.items)
        .map((item) => unitPrint(item, layers))
        .join(';');
    return `${head}(${inner})`;
}

/** Index of the root unit containing the layer, or `-1`. */
export function unitIndexOf(units: CompositeUnit[], layerId: string): number {
    const contains = (item: RenderItem): boolean =>
        item.kind === 'layer' ? item.layer.id === layerId : item.items.some(contains);
    return units.findIndex((unit) =>
        unit.kind === 'group'
            ? unit.items.some(contains)
            : unit.layer.id === layerId || unit.clipped.some((layer) => layer.id === layerId)
    );
}

/** Checkpoints held by the pool; each is a document-sized buffer. */
export const MAX_CHECKPOINTS = 2;

/** Whether a unit is expensive for the executor and worth a checkpoint. */
export type CostlyUnit = (unit: CompositeUnit) => boolean;

export function isVisibleAdjustment(unit: CompositeUnit): boolean {
    return (
        unit.kind === 'layer' &&
        unit.layer.kind === 'adjustment' &&
        unit.layer.visible &&
        unit.clipped.every((layer) => !layer.visible)
    );
}

/**
 * Ascending root units up to which checkpoints are kept (inclusive). The layer being edited
 * has a checkpoint just below it and none at or above, since its pixels bypass revisions.
 */
export function checkpointUnits(
    units: CompositeUnit[],
    costly: CostlyUnit,
    editing: string | null,
    inspected: string | null = null
): number[] {
    let limit = units.length;
    if (inspected) limit = Math.min(limit, unitIndexOf(units, inspected));
    const editingIndex = editing ? unitIndexOf(units, editing) : -1;
    if (editingIndex >= 0) limit = Math.min(limit, editingIndex);

    const picked: number[] = [];
    for (let index = 0; index < limit; index++) {
        if (costly(units[index]) || (editingIndex > 0 && index === editingIndex - 1)) {
            picked.push(index);
        }
    }
    return picked.slice(-MAX_CHECKPOINTS);
}

/**
 * The composite of the first `units` root units. `structure` prints everything but pixel
 * revisions, which are kept apart so a partial build can update the checkpoint by rectangle.
 */
export interface Checkpoint<Image> {
    units: number;
    structure: string;
    revisions: Map<string, string>;
    image: Image;
}

export interface CheckpointExecutor<Image> {
    /** Puts the checkpoint into the root in place of compositing the units below it. */
    restore(image: Image): void;
    /** Composites units on top of the root. */
    run(units: CompositeUnit[]): void;
    /** Copies the root into `previous` while its size still fits; only `out` when given. */
    store(previous: Image | undefined, out: PixelRect | null): Image | null;
}

export interface CheckpointFrame {
    units: CompositeUnit[];
    /** Print of everything outside the layers: source, size, lighting. */
    context: string;
    damage: { rect: PixelRect; layerIds: readonly string[] } | null;
    out: PixelRect;
    editing: string | null;
    inspected: string | null;
    costly: CostlyUnit;
    revisionOf(layerId: string): string;
}

/**
 * Composites the root from the topmost valid checkpoint (same print, no revision change below it)
 * and rewrites those above it. Returns the checkpoints the pool keeps.
 */
export function compositeWithCheckpoints<Image>(
    frame: CheckpointFrame,
    stored: Checkpoint<Image>[],
    executor: CheckpointExecutor<Image>
): Checkpoint<Image>[] {
    const { units, damage, out } = frame;
    const candidates = checkpointUnits(units, frame.costly, frame.editing, frame.inspected);
    const damaged = new Set(damage?.layerIds ?? []);

    const prefixes = new Map<number, { structure: string; layers: Layer[] }>();
    const prints: string[] = [];
    const readers: Layer[] = [];
    for (const end of candidates) {
        while (prints.length <= end) prints.push(unitPrint(units[prints.length], readers));
        prefixes.set(end, {
            structure: `${frame.context}|${prints.join('|')}`,
            layers: [...readers]
        });
    }

    const find = (end: number) => stored.find((checkpoint) => checkpoint.units === end + 1);
    const kept: Checkpoint<Image>[] = [];
    let start = 0;

    for (const end of [...candidates].reverse()) {
        const prefix = prefixes.get(end);
        const cached = find(end);
        if (
            prefix &&
            cached &&
            cached.structure === prefix.structure &&
            prefix.layers.every(
                (layer) =>
                    !damaged.has(layer.id) &&
                    cached.revisions.get(layer.id) === frame.revisionOf(layer.id)
            )
        ) {
            executor.restore(cached.image);
            start = end + 1;
            break;
        }
    }

    for (const end of candidates) {
        if (end < start) {
            const below = find(end);
            if (below) kept.push(below);
            continue;
        }
        executor.run(units.slice(start, end + 1));
        start = end + 1;
        const prefix = prefixes.get(end);
        if (!prefix) continue;
        const cached = find(end);
        const updatable =
            !damage ||
            (cached !== undefined &&
                cached.structure === prefix.structure &&
                prefix.layers.every(
                    (layer) =>
                        damaged.has(layer.id) ||
                        cached.revisions.get(layer.id) === frame.revisionOf(layer.id)
                ));
        if (!updatable) continue;
        const image = executor.store(cached?.image, damage ? out : null);
        if (image === null) continue;
        kept.push({
            units: end + 1,
            structure: prefix.structure,
            revisions: new Map(
                prefix.layers.map((layer) => [layer.id, frame.revisionOf(layer.id)])
            ),
            image
        });
    }

    executor.run(units.slice(start));
    return kept;
}
