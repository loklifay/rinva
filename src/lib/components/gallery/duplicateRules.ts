/**
 * Auto-marking rules for the duplicates window. Each rule replaces the whole marking, so its
 * result does not depend on earlier manual marks.
 */

import { folderOf, pathKey } from '#lib/paths.js';

interface RuleImage {
    path: string;
    modified: number;
    isBest: boolean;
}

interface RuleGroup {
    images: RuleImage[];
}

/**
 * Keeps the newest or oldest copy per group and marks the rest. Ties keep the suggested best,
 * else the first.
 */
export function markAllButByDate(
    groups: readonly RuleGroup[],
    keep: 'newest' | 'oldest'
): Set<string> {
    const marked = new Set<string>();
    const better = (candidate: RuleImage, current: RuleImage) => {
        if (candidate.modified === current.modified) return candidate.isBest && !current.isBest;
        return keep === 'newest'
            ? candidate.modified > current.modified
            : candidate.modified < current.modified;
    };

    for (const group of groups) {
        const [first, ...rest] = group.images;
        if (!first) continue;
        const kept = rest.reduce(
            (current, image) => (better(image, current) ? image : current),
            first
        );
        for (const image of group.images) {
            if (image !== kept) marked.add(image.path);
        }
    }
    return marked;
}

/** Folders containing duplicates with the copy count in each. */
export function foldersInGroups(groups: readonly RuleGroup[]): { folder: string; count: number }[] {
    const counts = new Map<string, { folder: string; count: number }>();
    for (const group of groups) {
        for (const image of group.images) {
            const folder = folderOf(image.path);
            const key = pathKey(folder);
            const entry = counts.get(key);
            if (entry) entry.count += 1;
            else counts.set(key, { folder, count: 1 });
        }
    }
    return [...counts.values()].sort((a, b) => a.folder.localeCompare(b.folder));
}

/**
 * Marks copies in the chosen folders. A group entirely inside them keeps one copy unmarked (the
 * suggested best, else the first) so a photo is never wiped out. `spared` counts such groups.
 */
export function markInFolders(
    groups: readonly RuleGroup[],
    folders: Iterable<string>
): { marked: Set<string>; spared: number } {
    const chosen = new Set([...folders].map(pathKey));
    const marked = new Set<string>();
    let spared = 0;

    for (const group of groups) {
        const hits = group.images.filter((image) => chosen.has(pathKey(folderOf(image.path))));
        if (hits.length === 0) continue;

        let keep: RuleImage | undefined;
        if (hits.length === group.images.length) {
            keep = hits.find((image) => image.isBest) ?? hits[0];
            spared += 1;
        }
        for (const image of hits) {
            if (image !== keep) marked.add(image.path);
        }
    }
    return { marked, spared };
}
