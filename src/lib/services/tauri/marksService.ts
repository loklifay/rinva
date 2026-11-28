import { invoke } from '@tauri-apps/api/core';

/** Label colors from the Adobe vocabulary; these are the `xmp:Label` values stored in the file. */
export const MARK_LABELS = ['Red', 'Yellow', 'Green', 'Blue', 'Purple'] as const;

export type MarkLabel = (typeof MARK_LABELS)[number];

export interface Marks {
    /** 0 to 5; zero means no rating. */
    rating: number;
    label: MarkLabel | null;
}

export const NO_MARKS: Marks = { rating: 0, label: null };

export async function getMarks(path: string): Promise<Marks> {
    return await invoke<Marks>('get_marks', { path });
}

export async function setMarks(path: string, marks: Marks): Promise<void> {
    return await invoke('set_marks', { path, marks });
}

/** Marks of a batch of files, in the order of the given paths. */
export async function getMarksBatch(requestId: number, paths: string[]): Promise<Marks[]> {
    return await invoke<Marks[]>('get_marks_batch', { requestId, paths });
}
