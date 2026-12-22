import type { ImageMetadata, ListEdit, MetadataPatch } from '#lib/services/tauri/index.js';

/** Caption text fields in editor display order. */
export const TEXT_FIELDS = [
    'title',
    'headline',
    'description',
    'copyright',
    'credit',
    'source',
    'instructions',
    'city',
    'state',
    'country'
] as const;

export type TextField = (typeof TEXT_FIELDS)[number];

export const MULTILINE_FIELDS: ReadonlySet<TextField> = new Set(['description', 'instructions']);

const LIST_FIELDS = ['creators', 'keywords'] as const;

export type ListField = (typeof LIST_FIELDS)[number];

/** List values across the selection: on every file, or on only some. */
export interface ListState {
    all: string[];
    partial: string[];
}

/** Per field, the shared value or a flag that values differ. */
export interface BatchSummary {
    text: Record<TextField, { value: string; mixed: boolean }>;
    lists: Record<ListField, ListState>;
}

function summarizeList(files: readonly ImageMetadata[], field: ListField): ListState {
    const owners = new Map<string, number>();
    for (const file of files) {
        for (const item of new Set(file[field])) owners.set(item, (owners.get(item) ?? 0) + 1);
    }
    const all: string[] = [];
    const partial: string[] = [];
    for (const [item, count] of owners) (count === files.length ? all : partial).push(item);
    return { all, partial };
}

/** A field is shared only when every file has the same value. */
export function summarize(files: readonly ImageMetadata[]): BatchSummary {
    const text = Object.fromEntries(
        TEXT_FIELDS.map((field) => {
            const first = files[0]?.[field] ?? '';
            const mixed = files.some((file) => file[field] !== first);
            return [field, { value: mixed ? '' : first, mixed }];
        })
    ) as BatchSummary['text'];
    return {
        text,
        lists: {
            creators: summarizeList(files, 'creators'),
            keywords: summarizeList(files, 'keywords')
        }
    };
}

function listEdit(before: ListState, after: ListState): ListEdit | null {
    const kept = new Set([...after.all, ...after.partial]);
    const remove = [...before.all, ...before.partial].filter((item) => !kept.has(item));
    const add = after.all.filter((item) => !before.all.includes(item));
    if (add.length === 0 && remove.length === 0) return null;
    return { add: after.all, remove };
}

/**
 * Fields of one file's form that differ from what was read. An edited list removes the values
 * read and adds the form's, so values added by another program since stay.
 */
export function changedFields(read: ImageMetadata, edited: ImageMetadata): MetadataPatch {
    const patch: MetadataPatch = {};
    for (const field of TEXT_FIELDS) {
        if (edited[field] !== read[field]) patch[field] = edited[field];
    }
    for (const field of LIST_FIELDS) {
        if (JSON.stringify(edited[field]) !== JSON.stringify(read[field])) {
            patch[field] = { add: [...edited[field]], remove: [...read[field]] };
        }
    }
    return patch;
}

/** The form's order with its own additions, followed by values changed in the file since `read`. */
function rebaseList(
    read: readonly string[],
    edited: readonly string[],
    fresh: readonly string[]
): string[] {
    if (JSON.stringify(edited) === JSON.stringify(read)) return [...fresh];
    return [
        ...edited.filter((item) => fresh.includes(item) || !read.includes(item)),
        ...fresh.filter((item) => !read.includes(item) && !edited.includes(item))
    ];
}

/** An edited text field stays, lists take the additions and removals of both sides. */
export function rebaseDraft(
    read: ImageMetadata,
    edited: ImageMetadata,
    fresh: ImageMetadata
): ImageMetadata {
    const draft: ImageMetadata = { ...fresh };
    for (const field of TEXT_FIELDS) {
        if (edited[field] !== read[field]) draft[field] = edited[field];
    }
    for (const field of LIST_FIELDS) {
        draft[field] = rebaseList(read[field], edited[field], fresh[field]);
    }
    return draft;
}

/**
 * Only changed fields. A mixed field left empty is untouched: empty means "keep each file's
 * value", not "clear all".
 */
export function buildPatch(
    summary: BatchSummary,
    text: Record<TextField, string>,
    lists: Record<ListField, ListState>
): MetadataPatch {
    const patch: MetadataPatch = {};
    for (const field of TEXT_FIELDS) {
        const before = summary.text[field];
        const after = text[field].trim();
        const changed = before.mixed ? after !== '' : after !== before.value;
        if (changed) patch[field] = after;
    }
    const creators = listEdit(summary.lists.creators, lists.creators);
    if (creators) patch.creators = creators;
    const keywords = listEdit(summary.lists.keywords, lists.keywords);
    if (keywords) patch.keywords = keywords;
    return patch;
}
