import type {
    ShapeKind,
    ShapeLayerData,
    TextLayerData,
    ToolOptions,
    ToolType
} from '#lib/types/designer.js';
import { IDENTITY } from './vectorLayers';

/**
 * Links the option bar to a vector layer: selecting a layer copies its parameters into the tool
 * and bar edits write back. One function pair per kind, as field names differ.
 */

export function textOptionsOf(data: TextLayerData): Partial<ToolOptions> {
    return {
        textFont: data.font,
        textSize: data.size,
        textBold: data.bold,
        textItalic: data.italic,
        textUnderline: data.underline,
        textStrikethrough: data.strikethrough,
        textAlign: data.align,
        textLetterSpacing: data.letterSpacing,
        textOutlineWidth: data.outlineWidth,
        textOutlineColor: data.outlineColor,
        textShadow: data.shadowEnabled,
        textShadowColor: data.shadowColor,
        textShadowBlur: data.shadowBlur
    };
}

export function withTextOptions(data: TextLayerData, options: ToolOptions): TextLayerData {
    return {
        ...data,
        font: options.textFont,
        size: options.textSize,
        bold: options.textBold,
        italic: options.textItalic,
        underline: options.textUnderline,
        strikethrough: options.textStrikethrough,
        align: options.textAlign,
        letterSpacing: options.textLetterSpacing,
        outlineWidth: options.textOutlineWidth,
        outlineColor: options.textOutlineColor,
        shadowEnabled: options.textShadow,
        shadowColor: options.textShadowColor,
        shadowBlur: options.textShadowBlur
    };
}

export function newText(
    options: ToolOptions,
    color: string,
    x: number,
    y: number,
    boxWidth: number | null
): TextLayerData {
    return withTextOptions(
        {
            text: '',
            x,
            y,
            boxWidth,
            font: options.textFont,
            size: options.textSize,
            bold: false,
            italic: false,
            underline: false,
            strikethrough: false,
            align: 'left',
            letterSpacing: 0,
            color,
            outlineColor: options.textOutlineColor,
            outlineWidth: 0,
            shadowEnabled: false,
            shadowColor: options.textShadowColor,
            shadowBlur: 0,
            shadowOffsetX: 2,
            shadowOffsetY: 2,
            transform: IDENTITY
        },
        options
    );
}

export const SHAPE_TOOLS: Partial<Record<ToolType, ShapeKind>> = {
    'shape-rectangle': 'rectangle',
    'shape-ellipse': 'ellipse',
    'shape-triangle': 'triangle',
    'shape-polygon': 'polygon',
    'shape-star': 'star',
    'shape-line': 'line'
};

export function shapeOptionsOf(data: ShapeLayerData): Partial<ToolOptions> {
    return {
        size: data.strokeWidth,
        opacity: data.opacity,
        shapeFill: data.fill !== null,
        shapeStroke: data.stroke !== null,
        shapeSides: data.sides
    };
}

/** A re-enabled fill or stroke takes the other half's color, else the primary color. */
export function withShapeOptions(
    data: ShapeLayerData,
    options: ToolOptions,
    foreground: string
): ShapeLayerData {
    const fallback = data.fill ?? data.stroke ?? foreground;
    return {
        ...data,
        strokeWidth: options.size,
        opacity: options.opacity,
        sides: options.shapeSides,
        fill: options.shapeFill ? (data.fill ?? fallback) : null,
        stroke: options.shapeStroke ? (data.stroke ?? fallback) : null
    };
}

export function newShape(
    shape: ShapeKind,
    options: ToolOptions,
    color: string,
    frame: { x: number; y: number; width: number; height: number }
): ShapeLayerData {
    return {
        shape,
        ...frame,
        sides: Math.max(3, options.shapeSides),
        fill: options.shapeFill && shape !== 'line' ? color : null,
        stroke: options.shapeStroke || shape === 'line' ? color : null,
        strokeWidth: options.size,
        opacity: options.opacity,
        transform: IDENTITY
    };
}
