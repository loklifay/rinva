import { isImageSide } from '#lib/limits.js';
import type { LayerStyle } from '#lib/types/designer.js';
import { ADJUSTMENT_KINDS, isInstantAdjustment } from '../adjustments/types';
import {
    correctionLabelKey,
    normalizeCorrection,
    type Correction,
    type StoredCorrection
} from '../corrections';
import { EXPORT_FORMATS, type ExportFormat } from '../exportImage';
import { FILL_KINDS } from '../fills';
import { FILTER_KINDS } from '../filters/types';
import { normalizeLayerStyle } from '../layerStyleFormat';
import { isPatternRef } from '../patterns';

/** Step schema version. A step of another version is not run: unknown fields may alter it. */
export const RECORDED_STEP_VERSION = 1;

/**
 * A document command expressed as data. Sizes, angles and corrections come from the
 * recording; the target layer is the one active at playback time.
 */
export type StepCommand =
    | { kind: 'correctPixels'; correction: Correction }
    | { kind: 'addCorrectionLayer'; correction: Correction }
    | { kind: 'setLayerCorrection'; correction: Correction }
    | { kind: 'layerStyle'; style: LayerStyle | null }
    | { kind: 'imageSize'; width: number; height: number; smooth: boolean }
    | { kind: 'canvasSize'; width: number; height: number; anchorX: Anchor; anchorY: Anchor }
    | { kind: 'rotate'; angle: number; smooth: boolean }
    | { kind: 'flip'; axis: 'horizontal' | 'vertical' }
    | { kind: 'crop'; x: number; y: number; width: number; height: number; angle: number }
    | { kind: 'selectAll' }
    | { kind: 'deselect' }
    | { kind: 'invertSelection' }
    | { kind: 'newLayer' }
    | { kind: 'deleteLayer' }
    | { kind: 'duplicateLayer' }
    | { kind: 'mergeDown' }
    | { kind: 'mergeVisible' }
    | { kind: 'stampVisible' }
    | { kind: 'flatten' }
    | { kind: 'save' }
    | {
          kind: 'export';
          format: ExportFormat;
          quality: number;
          lossless: boolean;
          scale: number;
      };

export type StepKind = StepCommand['kind'];

type Anchor = 0 | 1 | 2;

export interface RecordedStep {
    version: typeof RECORDED_STEP_VERSION;
    id: string;
    enabled: boolean;
    /** Pause on the step and open the command dialog with the recorded parameters. */
    dialog: boolean;
    command: StepCommand;
}

/** A step this build cannot read; stored verbatim, and playback stops on it. */
export interface UnreadableStep {
    id: string;
    command: null;
    raw: unknown;
}

export type ActionStep = RecordedStep | UnreadableStep;

export function isReadable(step: ActionStep): step is RecordedStep {
    return step.command !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function side(value: unknown): number | null {
    return finite(value) && isImageSide(value) ? value : null;
}

function anchor(value: unknown): Anchor | null {
    return value === 0 || value === 1 || value === 2 ? value : null;
}

function flag(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

const CORRECTION_KINDS = new Set<string>([...ADJUSTMENT_KINDS, ...FILTER_KINDS, ...FILL_KINDS]);

/** Parsed like a layer correction from a project file. */
function correction(value: unknown): Correction | null {
    if (!isRecord(value) || typeof value.kind !== 'string') return null;
    if (!CORRECTION_KINDS.has(value.kind)) return null;
    return normalizeCorrection(value as unknown as StoredCorrection, isPatternRef);
}

function command(value: unknown): StepCommand | null {
    if (!isRecord(value)) return null;
    switch (value.kind) {
        case 'correctPixels':
        case 'addCorrectionLayer':
        case 'setLayerCorrection': {
            const parsed = correction(value.correction);
            return parsed && { kind: value.kind, correction: parsed };
        }
        case 'layerStyle': {
            if (value.style === null) return { kind: 'layerStyle', style: null };
            const style = normalizeLayerStyle(value.style, isPatternRef);
            return style && { kind: 'layerStyle', style };
        }
        case 'imageSize': {
            const width = side(value.width);
            const height = side(value.height);
            if (width === null || height === null) return null;
            return { kind: 'imageSize', width, height, smooth: flag(value.smooth, true) };
        }
        case 'canvasSize': {
            const width = side(value.width);
            const height = side(value.height);
            const anchorX = anchor(value.anchorX);
            const anchorY = anchor(value.anchorY);
            if (width === null || height === null || anchorX === null || anchorY === null) {
                return null;
            }
            return { kind: 'canvasSize', width, height, anchorX, anchorY };
        }
        case 'rotate':
            return finite(value.angle)
                ? { kind: 'rotate', angle: value.angle, smooth: flag(value.smooth, true) }
                : null;
        case 'flip':
            return value.axis === 'horizontal' || value.axis === 'vertical'
                ? { kind: 'flip', axis: value.axis }
                : null;
        case 'crop': {
            const width = side(value.width);
            const height = side(value.height);
            if (!finite(value.x) || !finite(value.y) || width === null || height === null) {
                return null;
            }
            const angle = value.angle === undefined ? 0 : value.angle;
            if (!finite(angle)) return null;
            return { kind: 'crop', x: value.x, y: value.y, width, height, angle };
        }
        case 'export': {
            const format = EXPORT_FORMATS.find((item) => item === value.format);
            if (!format || !finite(value.quality) || !finite(value.scale) || value.scale <= 0) {
                return null;
            }
            return {
                kind: 'export',
                format,
                quality: Math.round(Math.min(100, Math.max(1, value.quality))),
                lossless: flag(value.lossless, false),
                scale: value.scale
            };
        }
        case 'selectAll':
        case 'deselect':
        case 'invertSelection':
        case 'newLayer':
        case 'deleteLayer':
        case 'duplicateLayer':
        case 'mergeDown':
        case 'mergeVisible':
        case 'stampVisible':
        case 'flatten':
        case 'save':
            return { kind: value.kind };
        default:
            return null;
    }
}

/**
 * Step from settings or an actions file. Anything that fails to parse becomes an
 * [`UnreadableStep`]; parsed values are clamped (sizes to the backend limit, corrections
 * and styles by the project normalizers).
 */
export function readStep(raw: unknown): ActionStep {
    const id = isRecord(raw) && typeof raw.id === 'string' && raw.id ? raw.id : newStepId();
    if (!isRecord(raw) || raw.version !== RECORDED_STEP_VERSION) {
        return { id, command: null, raw };
    }
    const parsed = command(raw.command);
    if (!parsed) return { id, command: null, raw };
    return {
        version: RECORDED_STEP_VERSION,
        id,
        enabled: flag(raw.enabled, true),
        dialog: flag(raw.dialog, false) && hasDialog(parsed),
        command: parsed
    };
}

/** Step in stored form; an unreadable step is returned untouched. */
export function storedStep(step: ActionStep): unknown {
    return isReadable(step) ? step : step.raw;
}

export function newStepId(): string {
    return crypto.randomUUID();
}

/**
 * Command that replaces the recorded one when a mergeable command follows it. A layer
 * correction is stored whole, so a new layer is recorded with the latest settings.
 */
export function mergedCommand(previous: StepCommand, next: StepCommand): StepCommand {
    if (previous.kind === 'addCorrectionLayer' && next.kind === 'setLayerCorrection') {
        return { kind: 'addCorrectionLayer', correction: next.correction };
    }
    return next;
}

export function recordStep(command: StepCommand): RecordedStep {
    return {
        version: RECORDED_STEP_VERSION,
        id: newStepId(),
        enabled: true,
        dialog: false,
        command
    };
}

/** Whether the command has a dialog that playback can pause on. */
export function hasDialog(command: StepCommand): boolean {
    switch (command.kind) {
        case 'correctPixels':
        case 'addCorrectionLayer':
        case 'setLayerCorrection':
            return !isInstantAdjustment(command.correction.kind);
        case 'layerStyle':
            return command.style !== null;
        case 'imageSize':
        case 'canvasSize':
        case 'rotate':
        case 'export':
            return true;
        default:
            return false;
    }
}

type Translate = (key: string, options?: { values?: Record<string, string | number> }) => string;

/** Panel label of a step: the command name and its main parameters. */
export function describeStep(command: StepCommand, translate: Translate): string {
    const key = `designer.actions.step.${command.kind}`;
    switch (command.kind) {
        case 'correctPixels':
        case 'addCorrectionLayer':
        case 'setLayerCorrection':
            return translate(key, {
                values: { name: translate(correctionLabelKey(command.correction.kind)) }
            });
        case 'imageSize':
        case 'canvasSize':
            return translate(key, { values: { width: command.width, height: command.height } });
        case 'rotate':
            return translate(key, { values: { angle: command.angle } });
        case 'flip':
            return translate(`${key}.${command.axis}`);
        case 'crop':
            return translate(key, {
                values: {
                    x: Math.round(command.x),
                    y: Math.round(command.y),
                    width: command.width,
                    height: command.height
                }
            });
        case 'export':
            return translate(key, {
                values: { format: command.format.toUpperCase(), scale: command.scale }
            });
        default:
            return translate(key);
    }
}
