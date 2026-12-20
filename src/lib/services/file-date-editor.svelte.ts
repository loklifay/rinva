import { logError } from '#lib/services/diagnostics.js';
import { untrack } from 'svelte';
import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { setFileDates, type FileDates } from '#lib/services/tauri/index.js';
import { formatDateForInput, formatDateTimeDisplay, formatTimeForInput } from '#lib/utils.js';

export type FileDateKind = 'created' | 'modified';

export type FileDateEditor = ReturnType<typeof createFileDates>['created'];

export type FileDateRowData = ReturnType<typeof createFileDates>['rows'][number];

/** Rows with the date formatted for the locale; rows without a date are dropped. */
export function shownDateRows(rows: FileDateRowData[], locale: string | undefined) {
    return rows.flatMap((row) => {
        const display = formatDateTimeDisplay(row.timestamp, locale);
        return display ? [{ ...row, display }] : [];
    });
}

/**
 * Created and modified dates in the panel, each editable. A save carries a generation that
 * [`target`] bumps on file change, so results never land in another file's state.
 */
export function createFileDates() {
    let dates = $state<FileDates | null>(null);
    /** File that `dates` belongs to; lags behind `path` while browsing. */
    let datesPath = $state<string | null>(null);
    let path = $state<string | null>(null);
    let generation = 0;

    /** Dates still shown for another file must not be edited. Cache copies are read-only. */
    function editable(): boolean {
        return path !== null && datesPath === path && !galleryStore.readOnly;
    }

    function createEditor(kind: FileDateKind) {
        let editing = $state(false);
        let date = $state('');
        let time = $state('');
        let saving = $state(false);

        function reset(timestamp: number | null | undefined) {
            if (timestamp === null || timestamp === undefined) {
                date = '';
                time = '';
                return;
            }
            // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read immediately, never stored
            const value = new Date(timestamp * 1000);
            date = formatDateForInput(value);
            time = formatTimeForInput(value);
        }

        function close() {
            editing = false;
            saving = false;
            reset(null);
        }

        async function save() {
            const savePath = path;
            const saveGeneration = generation;
            if (saving || !savePath || !editable()) return;

            const translate = get(t);
            // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read immediately, never stored
            const parsed = new Date(`${date}T${time || '00:00'}`);
            const timestamp = Math.floor(parsed.getTime() / 1000);
            if (!Number.isFinite(timestamp)) {
                toast.error(translate('exifEditor.saveFailed'));
                return;
            }

            saving = true;
            try {
                await setFileDates(
                    savePath,
                    kind === 'created' ? timestamp : null,
                    kind === 'modified' ? timestamp : null
                );
            } catch (e) {
                logError(`Failed to set ${kind} date`, e);
                toast.error(translate('exifEditor.saveFailed'));
                if (generation === saveGeneration) saving = false;
                return;
            }

            if (dates && datesPath === savePath) {
                dates =
                    kind === 'created'
                        ? { ...dates, created: timestamp }
                        : { ...dates, modified: timestamp };
            }
            if (generation === saveGeneration) {
                editing = false;
                saving = false;
            }
        }

        return {
            get editing() {
                return editing;
            },
            set editing(value: boolean) {
                editing = value && editable();
            },
            get editable() {
                return editable();
            },
            get date() {
                return date;
            },
            set date(value: string) {
                date = value;
            },
            get time() {
                return time;
            },
            set time(value: string) {
                time = value;
            },
            get saving() {
                return saving;
            },

            reset,
            close,
            save,

            /** Escape restores the fields to the file's value, discarding the draft. */
            keydown(event: KeyboardEvent) {
                if (event.key === 'Enter') {
                    void save();
                } else if (event.key === 'Escape') {
                    editing = false;
                    reset(dates?.[kind]);
                }
            }
        };
    }

    const created = createEditor('created');
    const modified = createEditor('modified');

    return {
        get dates() {
            return dates;
        },
        created,
        modified,

        get rows() {
            return [
                {
                    kind: 'created' as FileDateKind,
                    labelKey: 'details.created',
                    timestamp: dates?.created ?? null,
                    editor: created
                },
                {
                    kind: 'modified' as FileDateKind,
                    labelKey: 'details.modified',
                    timestamp: dates?.modified ?? null,
                    editor: modified
                }
            ];
        },

        /** In-flight saves become foreign; shown dates stay until [`loaded`]. */
        target(next: string | null) {
            // Callers run inside effects, which must not come to depend on the path they set.
            if (next === untrack(() => path)) return;
            path = next;
            generation++;
            created.close();
            modified.close();
        },

        clear() {
            dates = null;
            datesPath = null;
        },

        loaded(from: string, next: FileDates | null) {
            if (from !== path) return;
            dates = next;
            datesPath = from;
            created.reset(next?.created);
            modified.reset(next?.modified);
        }
    };
}
