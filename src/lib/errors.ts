import { get } from 'svelte/store';
import { locale, t } from './i18n';
import { fileNameOf } from './paths';
import { formatFileSize, getErrorMessage } from './utils';

/**
 * Error from a Rust command. `code` keys the dictionary's `errors` section, `params` fill
 * it, `detail` is an English reason shown only for `internal`.
 */
export interface BackendError {
    code: string;
    params: Record<string, string>;
    detail: string;
}

const INTERNAL_CODE = 'internal';
const CANCELLED_CODE = 'cancelled';

/** The user aborted the operation; not reported as an error. */
export function isCancelled(error: unknown): boolean {
    return isBackendError(error) && error.code === CANCELLED_CODE;
}

export function cancellation(): BackendError {
    return { code: CANCELLED_CODE, params: {}, detail: CANCELLED_CODE };
}

/** The destination already exists; the user is asked what to do. */
export function isFileExists(error: unknown): error is BackendError {
    return isBackendError(error) && error.code === 'file.exists';
}

/** The file is no longer the version the operation was meant for, and was left alone. */
export function isFileOutdated(error: unknown): boolean {
    return isBackendError(error) && error.code === 'file.outdated';
}

/** Refusal of a history step whose file version could not be read. */
export function unknownVersion(path: string): BackendError {
    return {
        code: 'file.outdated',
        params: { name: fileNameOf(path) },
        detail: `The version of ${path} is unknown`
    };
}

/** The file changed since it was read or previewed, so the result was not written. */
export function isFileChanged(error: unknown): boolean {
    return isBackendError(error) && error.code === 'file.changed';
}

/**
 * The name is free, but a carried `<stem>.xmp` would be shared with another image, named in
 * `params.name`. Only another name resolves it.
 */
export function isSidecarShared(error: unknown): error is BackendError {
    return isBackendError(error) && error.code === 'file.sidecarShared';
}

export function isUnsupportedFormat(error: unknown): error is BackendError {
    return isBackendError(error) && error.code === 'image.unsupportedFormat';
}

/** The result would drop other frames or pages, or the detail of a file opened downscaled. */
export function isContentWouldBeLost(error: unknown): error is BackendError {
    return (
        isBackendError(error) &&
        (error.code === 'image.framesWouldBeLost' || error.code === 'image.detailWouldBeLost')
    );
}

export function isBackendError(value: unknown): value is BackendError {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return (
        typeof candidate.code === 'string' &&
        typeof candidate.detail === 'string' &&
        typeof candidate.params === 'object' &&
        candidate.params !== null
    );
}

/**
 * A param with the `Bytes` suffix is a raw byte count; the unit is chosen here.
 * The interface language is passed explicitly because `Intl` defaults to the system one.
 */
function humanizeParams(params: Record<string, string>): Record<string, string> {
    const lang = get(locale) ?? undefined;
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(params)) {
        const bytes = name.endsWith('Bytes') ? Number(value) : NaN;
        out[name] = Number.isFinite(bytes) ? formatFileSize(bytes, lang) : value;
    }
    return out;
}

/**
 * Error text in the interface language. An unknown code is shown as an internal error.
 * Never throws: if formatting fails (locale not set, missing substitution), returns `detail`.
 */
export function errorText(error: unknown): string {
    const detail = isBackendError(error) ? error.detail : getErrorMessage(error);

    try {
        const translate = get(t);

        if (isBackendError(error) && error.code !== INTERNAL_CODE) {
            const key = `errors.${error.code}`;
            const text = translate(key, { values: humanizeParams(error.params) });
            if (text !== key) return text;
        }

        return translate(`errors.${INTERNAL_CODE}`, { values: { detail } });
    } catch {
        return detail;
    }
}
