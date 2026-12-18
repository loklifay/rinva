/**
 * Windows paths with either separator. {@link fileNameOf} is the exact tail for
 * {@link withFileName}; {@link displayNameOf} is for display and differs for roots and
 * trailing separators.
 */

function lastSeparatorIndex(path: string): number {
    return Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
}

/** Tail after the last separator; empty for a path with a trailing separator. */
export function fileNameOf(path: string): string {
    return path.slice(lastSeparatorIndex(path) + 1);
}

/**
 * File stem and extension without the dot, case preserved. A leading dot (`.hidden`)
 * does not start an extension; neither does a missing or trailing dot.
 */
export function splitExtension(path: string): { stem: string; extension: string } {
    const name = fileNameOf(path);
    const dot = name.lastIndexOf('.');
    return dot > 0
        ? { stem: name.slice(0, dot), extension: name.slice(dot + 1) }
        : { stem: name, extension: '' };
}

/** Whether a typed name stays in its folder: `sub\b.jpg` is a path, not a name. */
export function isBareFileName(name: string): boolean {
    return fileNameOf(name) === name;
}

export function withFileName(path: string, name: string): string {
    return path.slice(0, path.length - fileNameOf(path).length) + name;
}

/** Uses the separator style of `directory` so one path never mixes styles. */
export function joinPath(directory: string, name: string): string {
    const separator = directory.includes('/') && !directory.includes('\\') ? '/' : '\\';
    return /[\\/]$/.test(directory) ? directory + name : directory + separator + name;
}

/**
 * Folder of a file: the path up to the last separator, excluding it. A file at a drive
 * root yields `C:`. A path without a separator has no folder.
 */
export function folderOf(path: string): string {
    return path.slice(0, Math.max(lastSeparatorIndex(path), 0));
}

/** Last non-empty segment; a drive root has none, so the path itself is returned. */
export function displayNameOf(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? path;
}

/**
 * `file:` URI for `text/uri-list`; segments are escaped. `\\server\share` becomes
 * `file://server/share`. The `\\?\` and `\\?\UNC\` prefixes are dropped first.
 */
export function fileUriOf(path: string): string {
    const plain = path
        .replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '\\\\')
        .replace(/^[\\/]{2}[?.][\\/]/, '');
    const unc = /^[\\/]{2}(?![\\/])/.test(plain);
    const segments = plain
        .split(/[\\/]/)
        .filter(Boolean)
        .map((segment, index) =>
            index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)
        );
    return (unc ? 'file://' : 'file:///') + segments.join('/');
}

/**
 * Comparison key: `D:\Photos` and `d:/photos/` are equal. A root made only of
 * separators keeps one, so it never equals the empty path.
 */
export function pathKey(path: string): string {
    return path
        .replace(/\//g, '\\')
        .replace(/(?<=.)\\+$/, '')
        .toLowerCase();
}

export function samePath(a: string, b: string): boolean {
    return pathKey(a) === pathKey(b);
}
