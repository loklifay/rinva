import type { ModalTone } from '#lib/components/ui/modalTone.js';
import type { IconName } from '#lib/icons.js';
import { createQuestionQueue } from './questionQueue.svelte';

export interface ConfirmOptions {
    title: string;
    message: string;
    confirmLabel: string;
    variant?: 'danger' | 'primary';
    icon?: IconName;
    tone?: ModalTone;
}

/** Yes/no questions asked from code; rendered by `ConfirmHost`. */
export const confirmStore = createQuestionQueue<ConfirmOptions, boolean>();

export function confirm(options: ConfirmOptions): Promise<boolean> {
    return confirmStore.ask(options);
}
