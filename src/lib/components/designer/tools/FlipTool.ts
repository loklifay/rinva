import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';

/**
 * Flips the whole document; invoked from menus and keys, so the direction is a constructor
 * argument.
 */
export class FlipTool extends BaseTool {
    readonly type: ToolType = 'flip';

    private readonly direction: 'horizontal' | 'vertical';

    constructor(direction: 'horizontal' | 'vertical' = 'horizontal') {
        super();
        this.direction = direction;
    }

    getCursor(): string {
        return 'default';
    }

    onMouseDown(_point: BrushPoint, ctx: ToolContext): void {
        this.flip(ctx);
    }

    flip(ctx: ToolContext): void {
        ctx.canvasApi?.transformDocument({
            flipX: this.direction === 'horizontal',
            flipY: this.direction === 'vertical'
        });
    }
}
