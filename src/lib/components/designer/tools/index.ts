export { BaseTool, type ToolContext } from './BaseTool';
export { BrushTool } from './BrushTool';
export { SelectionTool } from './SelectionTool';
export { LassoTool } from './LassoTool';
export { MagneticLassoTool } from './MagneticLassoTool';
export { MagicWandTool } from './MagicWandTool';
export { GradientTool } from './GradientTool';
export { FillTool } from './FillTool';
export { RetouchTool } from './RetouchTool';
export { EyedropperTool } from './EyedropperTool';
export { HandTool } from './HandTool';
export { CropTool } from './CropTool';
export { PerspectiveCropTool } from './PerspectiveCropTool';
export { RotateTool } from './RotateTool';
export { ZoomTool } from './ZoomTool';
export { FlipTool } from './FlipTool';
export { TextTool } from './TextTool';
export { PenTool } from './PenTool';
export { TransformTool } from './TransformTool';
export { MoveTool } from './MoveTool';
export { ColorReplaceTool } from './ColorReplaceTool';
export { MixBrushTool } from './MixBrushTool';
export { HealingBrushTool } from './HealingBrushTool';
export { PatchTool } from './PatchTool';
export { RemoveTool } from './RemoveTool';
export { ContentAwareMoveTool } from './ContentAwareMoveTool';
export { BgEraserTool } from './BgEraserTool';
export { MagicEraserTool } from './MagicEraserTool';
export { SmudgeTool } from './SmudgeTool';
export { LiquifyTool } from './LiquifyTool';
export { SpongeTool } from './SpongeTool';
export { RedEyeTool } from './RedEyeTool';
export { ShapeTool } from './ShapeTool';
export { SelectionBrushTool } from './SelectionBrushTool';
export { QuickSelectTool } from './QuickSelectTool';
export { SamplingBrushTool } from './SamplingBrushTool';
export { HistoryBrushTool } from './HistoryBrushTool';
export { AssistantTool } from './AssistantTool';

import type { ToolType } from '#lib/types/designer.js';
import type { BaseTool } from './BaseTool';
import { BrushTool } from './BrushTool';
import { HistoryBrushTool } from './HistoryBrushTool';
import { SelectionTool } from './SelectionTool';
import { LassoTool } from './LassoTool';
import { MagneticLassoTool } from './MagneticLassoTool';
import { MagicWandTool } from './MagicWandTool';
import { GradientTool } from './GradientTool';
import { FillTool } from './FillTool';
import { RetouchTool } from './RetouchTool';
import { EyedropperTool } from './EyedropperTool';
import { HandTool } from './HandTool';
import { CropTool } from './CropTool';
import { PerspectiveCropTool } from './PerspectiveCropTool';
import { RotateTool } from './RotateTool';
import { ZoomTool } from './ZoomTool';
import { TextTool } from './TextTool';
import { PenTool } from './PenTool';
import { TransformTool } from './TransformTool';
import { MoveTool } from './MoveTool';
import { ColorReplaceTool } from './ColorReplaceTool';
import { MixBrushTool } from './MixBrushTool';
import { HealingBrushTool } from './HealingBrushTool';
import { PatchTool } from './PatchTool';
import { RemoveTool } from './RemoveTool';
import { ContentAwareMoveTool } from './ContentAwareMoveTool';
import { BgEraserTool } from './BgEraserTool';
import { MagicEraserTool } from './MagicEraserTool';
import { SmudgeTool } from './SmudgeTool';
import { LiquifyTool } from './LiquifyTool';
import { SpongeTool } from './SpongeTool';
import { RedEyeTool } from './RedEyeTool';
import { ShapeTool } from './ShapeTool';
import { SelectionBrushTool } from './SelectionBrushTool';
import { QuickSelectTool } from './QuickSelectTool';
import { SamplingBrushTool } from './SamplingBrushTool';
import { FlipTool } from './FlipTool';
import { AssistantTool } from './AssistantTool';

/** Exhaustive over [`ToolType`], so a tool cannot be declared without being registered. */
const toolFactories: Record<ToolType, () => BaseTool> = {
    move: () => new MoveTool(),
    'select-rectangle': () => new SelectionTool('select-rectangle'),
    'select-ellipse': () => new SelectionTool('select-ellipse'),
    lasso: () => new LassoTool('lasso'),
    'polygon-lasso': () => new LassoTool('polygon-lasso'),
    'magnetic-lasso': () => new MagneticLassoTool(),
    'selection-brush': () => new SelectionBrushTool(),
    'magic-wand': () => new MagicWandTool(),
    'quick-select': () => new QuickSelectTool(),

    brush: () => new BrushTool('brush'),
    pencil: () => new BrushTool('pencil'),
    'color-replace': () => new ColorReplaceTool(),
    'mix-brush': () => new MixBrushTool(),
    eraser: () => new BrushTool('eraser'),
    'bg-eraser': () => new BgEraserTool(),
    'magic-eraser': () => new MagicEraserTool(),
    stamp: () => new BrushTool('stamp'),
    'history-brush': () => new HistoryBrushTool(),
    'healing-brush': () => new HealingBrushTool(),
    remove: () => new RemoveTool(),
    patch: () => new PatchTool(),
    'content-aware-move': () => new ContentAwareMoveTool(),

    gradient: () => new GradientTool(),
    fill: () => new FillTool(),
    'sampling-brush': () => new SamplingBrushTool(),
    text: () => new TextTool(),

    blur: () => new RetouchTool('blur'),
    sharpen: () => new RetouchTool('sharpen'),
    smudge: () => new SmudgeTool(),
    liquify: () => new LiquifyTool(),
    dodge: () => new RetouchTool('dodge'),
    burn: () => new RetouchTool('burn'),
    sponge: () => new SpongeTool(),
    'red-eye': () => new RedEyeTool(),

    'shape-rectangle': () => new ShapeTool('shape-rectangle'),
    'shape-ellipse': () => new ShapeTool('shape-ellipse'),
    'shape-triangle': () => new ShapeTool('shape-triangle'),
    'shape-polygon': () => new ShapeTool('shape-polygon'),
    'shape-star': () => new ShapeTool('shape-star'),
    'shape-line': () => new ShapeTool('shape-line'),

    eyedropper: () => new EyedropperTool(),
    crop: () => new CropTool(),
    'perspective-crop': () => new PerspectiveCropTool(),
    rotate: () => new RotateTool(),
    zoom: () => new ZoomTool(),
    hand: () => new HandTool(),
    transform: () => new TransformTool(),
    pen: () => new PenTool(),
    assistant: () => new AssistantTool(),
    // Flip is a command; it is listed as a tool only for its label and icon.
    flip: () => new FlipTool('horizontal')
};

const toolRegistry = new Map<ToolType, BaseTool>();

export function getTool(type: ToolType): BaseTool | undefined {
    let tool = toolRegistry.get(type);
    if (!tool) {
        tool = toolFactories[type]?.();
        if (tool) toolRegistry.set(type, tool);
    }
    return tool;
}
