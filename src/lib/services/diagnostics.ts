import { invoke } from '@tauri-apps/api/core';
import { isBackendError } from '#lib/errors.js';

/**
 * Records a failure in the backend log that the user need not see. A failure of the
 * logging call itself is swallowed.
 */
function report(level: 'warn' | 'error', message: string, error: unknown): void {
    const detail =
        error instanceof Error
            ? error.message
            : isBackendError(error)
              ? `${error.code}: ${error.detail}`
              : String(error ?? '');
    const line = detail ? `${message}: ${detail}` : message;

    if (level === 'error') console.error(line);
    else console.warn(line);

    invoke('log_frontend', { level, message: line }).catch(() => {});
}

/** A failure the app continues past. */
export function logWarning(message: string, error?: unknown): void {
    report('warn', message, error);
}

/** A failure that leaves part of the work undone. */
export function logError(message: string, error?: unknown): void {
    report('error', message, error);
}
