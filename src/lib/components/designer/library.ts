import type { LayerStyle } from '#lib/types/designer.js';
import type { DesignerLibraryStyle } from '#lib/types/settings.js';
import { normalizeLayerStyle } from './layerStyleFormat';
import { isPatternRef } from './patterns';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads styles from hand-editable settings, dropping malformed entries and duplicate ids. */
export function readLibraryStyles(stored: readonly unknown[] | undefined): DesignerLibraryStyle[] {
    const seen = new Set<string>();
    const styles: DesignerLibraryStyle[] = [];
    for (const item of stored ?? []) {
        if (!isRecord(item)) continue;
        const { id, name } = item;
        if (typeof id !== 'string' || id === '' || seen.has(id)) continue;
        if (typeof name !== 'string' || name.trim() === '' || !isRecord(item.style)) continue;
        const style = normalizeLayerStyle(item.style, isPatternRef);
        if (!style) continue;
        seen.add(id);
        styles.push({ id, name, style });
    }
    return styles;
}

/** Copies via JSON because `structuredClone` rejects reactive proxies. */
export function cloneStyle(style: LayerStyle): LayerStyle {
    return JSON.parse(JSON.stringify(style)) as LayerStyle;
}

export function addLibraryStyle(
    styles: DesignerLibraryStyle[],
    name: string,
    style: LayerStyle
): DesignerLibraryStyle[] {
    return [...styles, { id: crypto.randomUUID(), name, style: cloneStyle(style) }];
}

export function renameLibraryStyle(
    styles: DesignerLibraryStyle[],
    id: string,
    name: string
): DesignerLibraryStyle[] {
    const trimmed = name.trim();
    if (!trimmed) return styles;
    return styles.map((item) => (item.id === id ? { ...item, name: trimmed } : item));
}

export function removeLibraryStyle(
    styles: DesignerLibraryStyle[],
    id: string
): DesignerLibraryStyle[] {
    return styles.filter((item) => item.id !== id);
}
