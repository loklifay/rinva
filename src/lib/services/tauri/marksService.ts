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

/** Change of one mark. The file keeps the other as it stores it. */
export type MarkEdit = Pick<Marks, 'rating'> | Pick<Marks, 'label'>;

export async function setMark(path: string, change: MarkEdit): Promise<void> {
    return await invoke('set_mark', { path, change });
}

/** Marks of a batch of files, in the order of the given paths. */
export async function getMarksBatch(requestId: number, paths: string[]): Promise<Marks[]> {
    return await invoke<Marks[]>('get_marks_batch', { requestId, paths });
}
