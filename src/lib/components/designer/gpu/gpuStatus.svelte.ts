import type { CpuReason } from './gpuSupport';

/**
 * Why the screen is composited entirely on the CPU: GPU compositing is disabled, WebGL2 is
 * missing, the context was lost (remote desktop, driver crash), the document exceeds what the
 * GPU accepts or the video memory limit, or the executor failed.
 */
export type GpuOffReason = 'disabled' | 'unavailable' | 'lost' | 'tooLarge' | 'memory' | 'failed';

export interface GpuStatus {
    /** False until the designer has been opened. */
    known: boolean;
    active: boolean;
    reason: GpuOffReason | null;
    /** What the canvas composited in the last GPU frame. */
    cpuParts: CpuReason[];
}

/** Current screen composite mode, shown in the designer settings. `gpuPresenter.ts` decides it. */
export const gpuStatus: GpuStatus = $state({
    known: false,
    active: false,
    reason: null,
    cpuParts: []
});
