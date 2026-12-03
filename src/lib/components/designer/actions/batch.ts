import { isCancelled, isFileExists } from '#lib/errors.js';
import { joinPath, splitExtension, withFileName } from '#lib/paths.js';
import { runTransfer, type TransferDeps, type TransferFailure } from '#lib/services/transfer.js';
import type { PngBytes } from '#lib/types/designer.js';
import type { ExportFormat } from '../exportImage';
import type { ActionStep } from './steps';

/** Where the batch result is written. */
export type BatchDestination =
    | { kind: 'suffix'; suffix: string }
    | { kind: 'folder'; folder: string }
    /** Replaces the source; the batch asks for consent before the first file. */
    | { kind: 'overwrite' };

/** `source` keeps the source format, which is the only format used when overwriting. */
export type BatchFormat = 'source' | ExportFormat;

export interface ActionBatchOptions {
    steps: readonly ActionStep[];
    destination: BatchDestination;
    format: BatchFormat;
    /** Quality of lossy JPEG and WebP, 1-100. */
    quality: number;
    /** What a failure on one file does: skip it or stop the batch. */
    onError: 'skip' | 'stop';
}

export interface BatchSaveArgs {
    path: string;
    quality: number | null;
    /** Source whose ICC, EXIF and XMP are copied into the result. */
    metadataFrom: string;
    existing: 'refuse' | 'overwrite';
    requestId: number;
}

export interface ActionBatchDeps extends Pick<
    TransferDeps,
    'suggestName' | 'trash' | 'restore' | 'ask'
> {
    /** Opens the file, runs the steps and flattens the document to PNG. */
    render(source: string, steps: readonly ActionStep[]): Promise<PngBytes>;
    save(png: PngBytes, args: BatchSaveArgs): Promise<unknown>;
    /** Cancellation key of a write in the shared registry (`nextBatchId`). */
    nextRequestId(): number;
    /** Runs the write `requestId` so that cancelling the batch can abort it. */
    track?<T>(requestId: number, work: () => Promise<T>): Promise<T>;
    onProgress?(done: number, total: number): void;
    /** The user cancelled the batch. */
    stopped(): boolean;
}

export interface ActionBatchOutcome {
    done: number;
    skipped: number;
    failed: TransferFailure[];
    /** The user cancelled. */
    cancelled: boolean;
    /** Failure that stopped the batch when `onError` is `stop`. */
    halted: TransferFailure | null;
}

/** Result path for a source. Overwriting never changes the format. */
export function batchTarget(
    source: string,
    destination: BatchDestination,
    format: BatchFormat
): string {
    if (destination.kind === 'overwrite') return source;
    const parts = splitExtension(source);
    const extension = format === 'source' ? parts.extension : format;
    const name = `${parts.stem}${destination.kind === 'suffix' ? destination.suffix : ''}.${extension}`;
    return destination.kind === 'suffix'
        ? withFileName(source, name)
        : joinPath(destination.folder, name);
}

/**
 * Runs the action over the files; name conflicts go through `runTransfer`.
 * A document is rendered once per file, and a retry only rewrites the cached PNG.
 */
export async function runActionBatch(
    paths: readonly string[],
    options: ActionBatchOptions,
    deps: ActionBatchDeps
): Promise<ActionBatchOutcome> {
    /** PNG of the current file, kept for a conflict retry. The next file replaces it. */
    let rendered: { source: string; png: PngBytes } | null = null;
    const stop: { halted: TransferFailure | null } = { halted: null };
    const overwrite = options.destination.kind === 'overwrite';
    const quality =
        options.format === 'png' ? null : Math.round(Math.min(100, Math.max(1, options.quality)));

    const steps = paths.map((source) => ({
        source,
        target: batchTarget(source, options.destination, overwrite ? 'source' : options.format)
    }));

    const outcome = await runTransfer(steps, {
        operation: 'convert',
        perform: async (source, target) => {
            try {
                let png = rendered?.source === source ? rendered.png : null;
                if (!png) {
                    rendered = null;
                    png = await deps.render(source, options.steps).catch((error: unknown) => {
                        throw deps.stopped() ? cancelled() : error;
                    });
                    rendered = { source, png };
                }
                if (deps.stopped()) throw cancelled();
                const requestId = deps.nextRequestId();
                const bytes = png;
                const save = () =>
                    deps.save(bytes, {
                        path: target,
                        quality,
                        metadataFrom: source,
                        existing: overwrite ? 'overwrite' : 'refuse',
                        requestId
                    });
                await (deps.track ? deps.track(requestId, save) : save());
                rendered = null;
                return target;
            } catch (error) {
                if (!isFileExists(error)) rendered = null;
                if (options.onError === 'stop' && !isFileExists(error) && !isCancelled(error)) {
                    stop.halted = { source, error, stranded: [] };
                }
                throw error;
            }
        },
        suggestName: deps.suggestName,
        trash: deps.trash,
        restore: deps.restore,
        ask: deps.ask,
        stopped: () => deps.stopped() || stop.halted !== null,
        onProgress: deps.onProgress
    });

    return {
        done: outcome.done.length,
        skipped: outcome.skipped,
        failed: outcome.failed,
        cancelled: outcome.cancelled && stop.halted === null,
        halted: stop.halted
    };
}

/** Batch cancellation shaped like a backend error; `runTransfer` recognises it by code. */
export function cancelled(): { code: string; params: Record<string, string>; detail: string } {
    return { code: 'cancelled', params: {}, detail: 'cancelled' };
}
