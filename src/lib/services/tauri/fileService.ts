import { Channel, invoke } from '@tauri-apps/api/core';
import { fileNameOf, withFileName } from '#lib/paths.js';
import { reportOwnWrites } from '#lib/services/own-writes.js';
import type { BehaviorSettings, GroupBy, ImageEntry, SortBy, SortOrder } from '#lib/types/index.js';
import type { FileFailure } from './metadataService';

/**
 * Opaque file version from the backend (file index, length, write time). A command given one
 * refuses with `file.outdated` if the file at the path is no longer that version.
 */
export type FileRevision = string;

/**
 * What a write does with a file under its name: `replace` covers only the version the dialog or
 * the designer saw, `overwrite` any file, `refuse` fails with `file.exists`.
 */
export type ExistingDestination = 'refuse' | 'overwrite' | { replace: FileRevision };

/** Version of the file under a name from the save dialog, `null` when the name is free. */
export async function destinationRevision(path: string): Promise<FileRevision | null> {
    return await invoke<FileRevision | null>('destination_revision', { path });
}

/** `recursive` includes files of all subfolders except hidden folders and links. */
export async function listImages(directory: string, recursive: boolean): Promise<ImageEntry[]> {
    return await invoke<ImageEntry[]>('list_images', { directory, recursive });
}

/**
 * Listing entries for the given files, without enumerating directories.
 * Unsupported and inaccessible paths are omitted from the result.
 */
export async function entriesForPaths(paths: string[]): Promise<ImageEntry[]> {
    return await invoke<ImageEntry[]>('entries_for_paths', { paths });
}

export interface ListingProbe {
    entries: ImageEntry[];
    folders: string[];
    uncertain: boolean;
}

/**
 * What listing `directory` would report for each path, without enumerating it. `folders`
 * are paths that are now subfolders; `uncertain` means some path could not be read.
 */
export async function probeListingPaths(
    directory: string,
    recursive: boolean,
    paths: string[]
): Promise<ListingProbe> {
    return await invoke<ListingProbe>('probe_listing_paths', { directory, recursive, paths });
}

/** Files Explorer asked to open together; `null` when there is no batch. Taken once. */
export async function takeOpenFiles(): Promise<string[] | null> {
    return await invoke<string[] | null>('take_open_files');
}

export async function getDirectoryFromFile(filePath: string): Promise<string> {
    return await invoke<string>('get_directory_from_file', { filePath });
}

export interface ExplorerSort {
    by: SortBy;
    order: SortOrder;
    groupBy: GroupBy;
    groupOrder: SortOrder;
}

/** Sort of an open Explorer window showing this folder; `null` when there is none. */
export async function getExplorerSort(directory: string): Promise<ExplorerSort | null> {
    return await invoke<ExplorerSort | null>('get_explorer_sort', { directory });
}

/** Name ranks by `StrCmpLogicalW`, matching Explorer's name order exactly. */
export async function getNaturalNameOrder(names: string[]): Promise<number[]> {
    return await invoke<number[]>('get_natural_name_order', { names });
}

export async function getSupportedExtensions(): Promise<string[]> {
    return await invoke<string[]>('get_supported_extensions');
}

/** Extensions the app opens as a folder of images. */
export async function getArchiveExtensions(): Promise<string[]> {
    return await invoke<string[]>('get_archive_extensions');
}

/**
 * Archive contents as listing entries. Only the ZIP central directory is read; the
 * returned paths do not exist on disk until first accessed.
 */
export async function listArchiveImages(path: string): Promise<ImageEntry[]> {
    return await invoke<ImageEntry[]>('list_archive_images', { path });
}

/**
 * Type names from Explorer's "Type" column, in extension order; an extension unknown to
 * the system yields an empty string.
 */
export async function getTypeNames(extensions: string[]): Promise<string[]> {
    return await invoke<string[]>('get_type_names', { extensions });
}

/** Formats the app can write; used as the save-dialog filter. */
export async function getWritableExtensions(): Promise<string[]> {
    return await invoke<string[]>('get_writable_extensions');
}

export type ListingEvent =
    | { kind: 'batch'; data: ImageEntry[] }
    | { kind: 'progress'; data: number }
    | { kind: 'complete'; data: number };

/**
 * Resolves to the number of entries sent, once the listing is complete. Each request has
 * its own channel, so a cancelled listing of the previous folder cannot reach the handler.
 */
export async function listImagesStreaming(
    requestId: number,
    directory: string,
    recursive: boolean,
    batchSize: number,
    onEvent: (event: ListingEvent) => void
): Promise<number> {
    const channel = new Channel<ListingEvent>();
    channel.onmessage = onEvent;
    return await invoke<number>('list_images_streaming', {
        requestId,
        directory,
        recursive,
        batchSize,
        onEvent: channel
    });
}

export async function checkDirectoryAccessible(
    directory: string,
    timeoutMs: number = 3000
): Promise<boolean> {
    return await invoke<boolean>('check_directory_accessible', { directory, timeoutMs });
}

/**
 * `revision` is `null` if it could not be read: the file is moved, but the move cannot be undone.
 * `sidecarFailures` are sidecars that stayed at the old location during a cross-volume move.
 */
export interface Moved {
    revision: FileRevision | null;
    sidecarFailures: FileFailure[];
}

/** With `expected`, a source that is no longer that version fails with `file.outdated`. */
export async function moveFile(from: string, to: string, expected?: FileRevision): Promise<Moved> {
    const moved = await invoke<Moved>('move_file', { from, to, expected: expected ?? null });
    reportOwnWrites([from, to]);
    return moved;
}

export interface Copied {
    path: string;
    /** `null` if it could not be read: the copy exists, but the copying cannot be undone. */
    revision: FileRevision | null;
}

/** An existing destination fails with `file.exists`. */
export async function copyFile(from: string, to: string): Promise<Copied> {
    const copy = await invoke<Copied>('copy_file', { from, to });
    reportOwnWrites([copy.path]);
    return copy;
}

/** Copies beside the original under the first free name `name (N).ext`. */
export async function duplicateFile(path: string): Promise<Copied> {
    const copy = await invoke<Copied>('duplicate_file', { path });
    reportOwnWrites([copy.path]);
    return copy;
}

/** A currently free name `name (N).ext` for the path; the name is not reserved. */
export async function suggestFreeName(path: string): Promise<string> {
    return await invoke<string>('suggest_free_name', { path });
}

export interface Renamed {
    path: string;
    revision: FileRevision | null;
}

/** With `expected`, a file that is no longer that version fails with `file.outdated`. */
export async function renameFile(
    path: string,
    newName: string,
    expected?: FileRevision
): Promise<Renamed> {
    const renamed = await invoke<Renamed>('rename_file', {
        path,
        newName,
        expected: expected ?? null
    });
    reportOwnWrites([path, renamed.path]);
    return renamed;
}

export interface BatchRenameEntry {
    path: string;
    new_name: string;
    /** The whole batch is refused unless the file is this version or one made from it in the app. */
    expected?: FileRevision;
}

export interface BatchRenameResult {
    old_path: string;
    new_path: string;
    success: boolean;
    error: string | null;
    /** Version of the renamed file for undo, `null` when it failed. */
    revision: FileRevision | null;
}

/** `new_path` keeps the folder as `entries` spell it, so it matches the gallery list. */
export async function batchRename(entries: BatchRenameEntry[]): Promise<BatchRenameResult[]> {
    const answer = await invoke<BatchRenameResult[]>('batch_rename', { entries });
    const results = answer.map((r) =>
        r.success ? { ...r, new_path: withFileName(r.old_path, fileNameOf(r.new_path)) } : r
    );
    const renames = new Map(
        results.filter((r) => r.success).map((r) => [r.old_path, r.new_path] as const)
    );
    reportOwnWrites([...renames].flat(), renames);
    return results;
}

export async function isDirectory(path: string): Promise<boolean> {
    return await invoke<boolean>('is_directory', { path });
}

/** Sent with the command because the settings file lags behind the store until the autosave. */
export type ClipboardCopySettings = Pick<
    BehaviorSettings,
    | 'anonymizeCopyName'
    | 'copyFormat'
    | 'copyWebpQuality'
    | 'copyWebpFormats'
    | 'copyWebpOnlySmaller'
>;

export async function copyFilesToClipboard(
    paths: readonly string[],
    settings: ClipboardCopySettings
): Promise<void> {
    return await invoke('copy_files_to_clipboard', { paths, settings });
}

/** Puts the files on the clipboard as cut: pasting in Explorer moves them. */
export async function cutFilesToClipboard(
    paths: readonly string[],
    withSidecars: boolean
): Promise<void> {
    return await invoke('cut_files_to_clipboard', { paths, withSidecars });
}

/**
 * Puts the pixels on the clipboard, for pasting into editors and messengers.
 * {@link copyFilesToClipboard} puts the file references that Explorer expects.
 */
export async function copyImageToClipboard(
    path: string,
    settings: ClipboardCopySettings
): Promise<void> {
    return await invoke('copy_image_to_clipboard', { path, settings });
}

/**
 * PNG bytes are sent raw, without a JSON wrapper. Returns the clipboard sequence number of the
 * written contents, `null` where it is unknown.
 */
export async function copyPngToClipboard(png: Uint8Array<ArrayBuffer>): Promise<number | null> {
    return await invoke<number | null>('copy_png_to_clipboard', png);
}

/** Windows' clipboard sequence number, which changes with every clipboard write, or `null`. */
export async function clipboardSequence(): Promise<number | null> {
    return await invoke<number | null>('clipboard_sequence');
}

/** The clipboard image as PNG. */
export async function readClipboardImage(): Promise<Uint8Array<ArrayBuffer>> {
    const result = await invoke<ArrayBuffer>('read_clipboard_image');
    return new Uint8Array(result);
}

/** The clipboard image, written to the app cache as a read-only file. */
export async function openClipboardImage(): Promise<ImageEntry> {
    return await invoke<ImageEntry>('open_clipboard_image');
}

export async function clipboardHasImage(): Promise<boolean> {
    return await invoke<boolean>('clipboard_has_image');
}

/**
 * `frame` is the page or animation frame to save. Over its own source with several frames or
 * pages, the backend transforms all of them.
 */
export async function saveImageAs(
    sourcePath: string,
    destPath: string,
    existing: ExistingDestination,
    rotation: number,
    flipHorizontal: boolean,
    flipVertical: boolean,
    invert: boolean = false,
    frame: number = 0
): Promise<void> {
    await invoke('save_image_as', {
        sourcePath,
        destPath,
        existing,
        rotation,
        flipHorizontal,
        flipVertical,
        invert,
        frame
    });
    reportOwnWrites([destPath]);
}

/**
 * Resized sides, relative to the frame as shown. {@link resizedSides} gives the result.
 */
export type ResizeTarget =
    | { kind: 'fit'; width: number; height: number }
    | { kind: 'exact'; width: number; height: number }
    | { kind: 'width'; width: number }
    | { kind: 'height'; height: number }
    | { kind: 'scale'; percent: number };

/** The sides the backend writes for a frame of `source` sides, by the same arithmetic. */
export function resizedSides(
    target: ResizeTarget,
    source: { width: number; height: number }
): { width: number; height: number } {
    const sourceWidth = Math.max(1, source.width);
    const sourceHeight = Math.max(1, source.height);
    const side = (length: number) => Math.max(1, Math.round(length));
    switch (target.kind) {
        case 'exact':
            return { width: Math.max(1, target.width), height: Math.max(1, target.height) };
        case 'fit': {
            const scale = Math.min(
                Math.max(1, target.width) / sourceWidth,
                Math.max(1, target.height) / sourceHeight
            );
            return { width: side(sourceWidth * scale), height: side(sourceHeight * scale) };
        }
        case 'width':
            return {
                width: Math.max(1, target.width),
                height: side((target.width * sourceHeight) / sourceWidth)
            };
        case 'height':
            return {
                width: side((target.height * sourceWidth) / sourceHeight),
                height: Math.max(1, target.height)
            };
        case 'scale':
            return {
                width: side((sourceWidth * target.percent) / 100),
                height: side((sourceHeight * target.percent) / 100)
            };
    }
}

/** A quarter turn in `shown` swaps the file's sides. */
export async function resizeImage(
    sourcePath: string,
    destPath: string,
    existing: ExistingDestination,
    target: ResizeTarget,
    shown: ShownFrame = {}
): Promise<void> {
    await invoke('resize_image', {
        sourcePath,
        destPath,
        existing,
        target,
        shown
    });
    reportOwnWrites([destPath]);
}

export interface CropRegion {
    x: number;
    y: number;
    width: number;
    height: number;
    /** Degrees clockwise the frame is straightened by before the crop. */
    straightenAngle: number;
}

/** Returns the written path. Without `destPath` it is a free sibling name. */
export async function cropImage(
    path: string,
    region: CropRegion,
    shown: ShownFrame,
    destPath: string | null
): Promise<string> {
    const { straightenAngle, ...box } = region;
    const saved = await invoke<string>('crop_image', {
        path,
        ...box,
        rotation: shown.rotation ?? 0,
        flipHorizontal: shown.flipHorizontal ?? false,
        flipVertical: shown.flipVertical ?? false,
        invert: shown.invert ?? false,
        destPath,
        frame: shown.frame ?? 0,
        straighten: straightenAngle === 0 ? null : straightenAngle
    });
    reportOwnWrites([saved]);
    return saved;
}

export async function openInExplorer(path: string): Promise<void> {
    return await invoke('open_in_explorer', { path });
}

export async function copyToClipboard(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
}

export async function openUrl(url: string): Promise<void> {
    return await invoke('open_url', { url });
}

/** Opens the path with the default app; for a directory that is Explorer. */
export async function openWithDefault(path: string): Promise<void> {
    return await invoke('open_with_default', { path });
}

/** System "Open with" dialog for an image. Cancelling is not an error. */
export async function openWithChooser(path: string): Promise<void> {
    return await invoke('open_with_chooser', { path });
}

/** The app's log directory; created if missing. */
export async function getLogsDir(): Promise<string> {
    return await invoke<string>('get_logs_dir');
}

/** Where the app keeps settings, cache and log. */
export interface StorageInfo {
    /** Storage sits next to the executable rather than in the user profile. */
    portable: boolean;
    /** Storage root; an empty string when the directory could not be determined. */
    root: string;
    /** Name of the marker file that enables portable mode. */
    marker: string;
}

export async function getStorageInfo(): Promise<StorageInfo> {
    return await invoke<StorageInfo>('get_storage_info');
}

/** Unix seconds, negative before 1970. */
export interface FileDates {
    created: number | null;
    modified: number | null;
}

export async function getFileDates(path: string): Promise<FileDates> {
    return await invoke<FileDates>('get_file_dates', { path });
}

export async function setFileDates(
    path: string,
    created?: number | null,
    modified?: number | null
): Promise<void> {
    await invoke('set_file_dates', { path, created, modified });
    reportOwnWrites([path]);
}

export interface PrinterInfo {
    name: string;
    isDefault: boolean;
    isOnline: boolean;
}

export interface PrintSettings extends PrintLayout {
    printerName: string;
    paperSize: string;
    grayscale: boolean;
}

/**
 * The preview receives only these and the printer resolution, so changing grayscale does not
 * recompute it.
 */
export interface PrintLayout {
    copies: number;
    orientation: string;
    scaleMode: string;
    customScale: number;
    centerOnPage: boolean;
    margins: { top: number; bottom: number; left: number; right: number };
    /** Grid for a portrait sheet; rows and columns swap in landscape. */
    rows: number;
    columns: number;
    /** Gap between cells, in mm. */
    gap: number;
    autoRotate: boolean;
    caption: PrintCaption;
}

export type PrintCaption = 'none' | 'fileName' | 'dateTaken';

/** Rotation, flips and inversion as the viewer shows the image. */
export interface ShownFrame {
    rotation?: number;
    flipHorizontal?: boolean;
    flipVertical?: boolean;
    invert?: boolean;
    /** Page or animation frame the viewer shows, zero when absent. */
    frame?: number;
}

/** The user's view is printed, not the file. */
export interface PrintItem extends ShownFrame {
    path: string;
    /** Version on screen: a file replaced since then is not printed. */
    revision?: FileRevision;
}

export interface PrintRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Preview cell; coordinates are in sheet millimeters. */
export interface PrintPreviewCell {
    item: number;
    image: PrintRect;
    rotated: boolean;
    cover: boolean;
    caption: { rect: PrintRect; text: string } | null;
}

export async function getPrinters(): Promise<PrinterInfo[]> {
    return await invoke<PrinterInfo[]>('get_printers');
}

/** Dots per inch along each axis. */
export interface PrinterDpi {
    x: number;
    y: number;
}

/** Resolution the printer uses for the sheet, which sets the "actual size" of an image. */
export async function getPrinterDpi(
    printerName: string,
    orientation: string,
    paperWidth: number,
    paperHeight: number
): Promise<PrinterDpi> {
    return await invoke<PrinterDpi>('get_printer_dpi', {
        printerName,
        orientation,
        paperWidth,
        paperHeight
    });
}

export interface PaperSize {
    widthMm: number;
    heightMm: number;
}

/**
 * Paper size in millimeters and print orientation, for printing without GDI. Returns the paper
 * the driver put in place of the requested one, `null` when it kept it.
 */
export async function printImages(
    items: PrintItem[],
    settings: PrintSettings,
    paperWidth: number,
    paperHeight: number
): Promise<PaperSize | null> {
    return await invoke<PaperSize | null>('print_images', {
        items,
        settings,
        paperWidth,
        paperHeight
    });
}

/** Preview sheet; `page` is the sheet shown, the last one if the requested sheet no longer exists. */
export interface PrintPreviewPage {
    page: number;
    pageCount: number;
    cells: PrintPreviewCell[];
}

/**
 * Sheet number `page` as printing would lay it out, using the same Rust layout code.
 * Only the images of this sheet are read. `dpi` is `null` when the printer has not told it.
 */
export async function previewPrintPage(
    items: PrintItem[],
    layout: PrintLayout,
    paperWidth: number,
    paperHeight: number,
    page: number,
    dpi: PrinterDpi | null
): Promise<PrintPreviewPage> {
    return await invoke<PrintPreviewPage>('preview_print_page', {
        items,
        layout,
        paperWidth,
        paperHeight,
        page,
        dpi
    });
}

export type WallpaperFit = 'fill' | 'fit' | 'stretch' | 'center' | 'tile';

/** Without `fit` the system's current fit mode is kept. */
export async function setWallpaper(path: string, fit?: WallpaperFit): Promise<void> {
    return await invoke('set_wallpaper', { path, fit: fit ?? null });
}

/** Restores the wallpaper that was set before the last `setWallpaper`. */
export async function restoreWallpaper(): Promise<void> {
    return await invoke('restore_wallpaper');
}
