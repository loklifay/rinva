import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';

/**
 * Rotates the whole document by a quarter turn: click is clockwise, Alt+click counterclockwise,
 * arrow keys likewise.
 */
export class RotateTool extends BaseTool {
    readonly type: ToolType = 'rotate';

    getCursor(): string {
        return 'default';
    }

    onMouseDown(_point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        ctx.canvasApi?.transformDocument({ quarterTurns: event.altKey ? 3 : 1 });
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        const turns =
            event.key === 'ArrowRight' || event.key === 'ArrowDown'
                ? 1
                : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                  ? 3
                  : event.code === 'Digit2' || event.code === 'Numpad2'
                    ? 2
                    : 0;
        if (turns === 0) return false;

        event.preventDefault();
        ctx.canvasApi?.transformDocument({ quarterTurns: turns });
        return true;
    }
}
