/**
 * Module-level buffers reused across frames, often document-sized. Each module registers how to
 * drop its own and recreates it on next use, so closing the designer frees them all at once.
 */
const releasers = new Set<() => void>();

export function registerScratch(release: () => void): void {
    releasers.add(release);
}

/** Called when the designer canvas goes away. */
export function releaseScratchBuffers(): void {
    for (const release of releasers) release();
}
