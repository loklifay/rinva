import { designerStore } from '#lib/stores/designer.svelte.js';
import type { DocumentOps } from '../documentOps';
import * as layerOps from '../layerOps.svelte';
import type { HistoryPush } from '../layerOps.svelte';
import { isKnownPattern, type PatternRef } from '../patterns';
import { withoutRecording } from './recorder.svelte';
import { hasDialog, isReadable, type ActionStep, type StepCommand } from './steps';

export type ExportCommand = Extract<StepCommand, { kind: 'export' }>;

/** Document operations that execute steps; the same ones menus and dialogs call. */
export type StepOps = Pick<
    DocumentOps,
    | 'beginAdjustment'
    | 'commitAdjustment'
    | 'resampleDocument'
    | 'resizeCanvas'
    | 'rotateDocument'
    | 'transformDocument'
    | 'cropDocument'
    | 'selectAll'
    | 'deselect'
    | 'invertSelection'
>;

/** Where steps run: the visible designer or a batch document. */
export interface PlaybackHost {
    ops: StepOps;
    history: HistoryPush;
    /** A batch writes the result itself and answers `true`. */
    save(): Promise<boolean>;
    exportImage(command: ExportCommand): Promise<boolean>;
    /** Opens the dialog of a pausing step; `false` if closed unapplied. Absent: run as recorded. */
    interactive?(command: StepCommand): Promise<boolean>;
}

function activeLayerId(): string | null {
    return designerStore.state.activeLayerId;
}

/** Whether the command draws a pattern the session lacks, which the default tile would replace. */
function lacksPattern(command: StepCommand): boolean {
    const drawn: PatternRef[] = [];
    if ('correction' in command && command.correction.kind === 'patternFill') {
        drawn.push(command.correction.pattern);
    }
    if (command.kind === 'layerStyle' && command.style) {
        const { patternOverlay, stroke } = command.style;
        if (patternOverlay.enabled) drawn.push(patternOverlay.pattern);
        if (stroke.enabled && stroke.fill === 'pattern') drawn.push(stroke.pattern);
    }
    return !drawn.every(isKnownPattern);
}

/** Executes a step command; `false` if it does not apply to the document. */
export async function executeStep(command: StepCommand, host: PlaybackHost): Promise<boolean> {
    const { ops, history } = host;
    switch (command.kind) {
        case 'correctPixels':
            if (!ops.beginAdjustment()) return false;
            await ops.commitAdjustment(command.correction);
            return true;
        case 'addCorrectionLayer':
            layerOps.addAdjustmentLayer(command.correction, history);
            return true;
        case 'setLayerCorrection': {
            const layerId = activeLayerId();
            return (
                layerId !== null &&
                layerOps.setLayerCorrection(layerId, command.correction, history)
            );
        }
        case 'layerStyle': {
            const layerId = activeLayerId();
            return layerId !== null && layerOps.applyLayerStyle(layerId, command.style, history);
        }
        case 'imageSize':
            ops.resampleDocument(command);
            return true;
        case 'canvasSize':
            ops.resizeCanvas(command);
            return true;
        case 'rotate':
            return ops.rotateDocument(command);
        case 'flip':
            ops.transformDocument(
                command.axis === 'horizontal' ? { flipX: true } : { flipY: true }
            );
            return true;
        case 'crop':
            return ops.cropDocument(command, command.angle);
        case 'selectAll':
            ops.selectAll();
            return true;
        case 'deselect':
            ops.deselect();
            return true;
        case 'invertSelection':
            ops.invertSelection();
            return true;
        case 'newLayer':
            layerOps.addLayer(history);
            return true;
        case 'deleteLayer': {
            const layer = designerStore.getActiveLayer();
            return layer !== null && layerOps.deleteLayers([layer], history);
        }
        case 'duplicateLayer': {
            const layerId = activeLayerId();
            if (layerId === null) return false;
            layerOps.duplicateLayer(layerId, history);
            return true;
        }
        case 'mergeDown': {
            const layerId = activeLayerId();
            return layerId !== null && layerOps.mergeLayerDown(layerId, history);
        }
        case 'mergeVisible':
            return layerOps.mergeVisibleLayers(history);
        case 'stampVisible':
            return layerOps.stampVisibleLayers(history);
        case 'flatten':
            layerOps.flattenImage(history);
            return true;
        case 'save':
            return host.save();
        case 'export':
            return host.exportImage(command);
    }
}

export type PlaybackOutcome =
    | { status: 'done' }
    /** The step failed; the remaining steps were not run. */
    | { status: 'failed'; step: ActionStep }
    /** The step dialog was closed without applying, or playback was stopped externally. */
    | { status: 'cancelled' }
    /** The step comes from a newer version and cannot be run by this build. */
    | { status: 'unreadable'; step: ActionStep };

/** Plays the enabled steps in order. Its own commands are not recorded into an action. */
export function playSteps(
    steps: readonly ActionStep[],
    host: PlaybackHost,
    stopped: () => boolean = () => false
): Promise<PlaybackOutcome> {
    return withoutRecording(async () => {
        for (const step of steps) {
            if (stopped()) return { status: 'cancelled' };
            if (!isReadable(step)) return { status: 'unreadable', step };
            if (!step.enabled) continue;
            if (lacksPattern(step.command)) return { status: 'failed', step };
            if (step.dialog && host.interactive && hasDialog(step.command)) {
                if (!(await host.interactive(step.command))) return { status: 'cancelled' };
                continue;
            }
            if (!(await executeStep(step.command, host))) return { status: 'failed', step };
        }
        return { status: 'done' };
    });
}
