import { clamp01, hexToHsv, hsvToHex, type Hsv } from '#lib/services/color.js';

/**
 * Colour picker popup at the cursor (Alt+Shift+right button): hue on the ring, saturation and
 * brightness in the inner square. Coordinates are canvas CSS pixels.
 */
export interface ColorHud {
    /** Circle centre. */
    x: number;
    y: number;
    hsv: Hsv;
    /** Colour before opening, shown by one half of the swatch. */
    initial: string;
}

const SQUARE = 96;
const RING_INNER = 72;
const RING_OUTER = 92;
const MARKER = 5;

/**
 * Places the circle so the current colour's point in the square lies under the cursor, so
 * opening changes nothing.
 */
export function openColorHud(x: number, y: number, color: string): ColorHud {
    const hsv = hexToHsv(color);
    return {
        x: x - (hsv.s - 0.5) * SQUARE,
        y: y - (0.5 - hsv.v) * SQUARE,
        hsv,
        initial: color
    };
}

/**
 * Colour under the cursor. On the ring and beyond it the hue is chosen; inside, the square
 * applies, clamped to its edge.
 */
export function pickColorHud(hud: ColorHud, x: number, y: number): ColorHud {
    const dx = x - hud.x;
    const dy = y - hud.y;
    if (Math.hypot(dx, dy) >= RING_INNER) {
        const turn = Math.atan2(dy, dx) / (Math.PI * 2);
        return { ...hud, hsv: { ...hud.hsv, h: (((turn % 1) + 1) % 1) * 360 } };
    }
    return {
        ...hud,
        hsv: {
            h: hud.hsv.h,
            s: clamp01(dx / SQUARE + 0.5),
            v: clamp01(0.5 - dy / SQUARE)
        }
    };
}

export function colorHudHex(hud: ColorHud): string {
    return hsvToHex(hud.hsv);
}

function marker(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.beginPath();
    ctx.arc(x, y, MARKER, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, MARKER, 0, Math.PI * 2);
    ctx.stroke();
}

export function drawColorHud(ctx: CanvasRenderingContext2D, hud: ColorHud, dpr: number): void {
    const { x, y, hsv } = hud;
    const half = SQUARE / 2;
    const left = x - half;
    const top = y - half;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = 'rgba(20, 20, 20, 0.85)';
    ctx.beginPath();
    ctx.arc(x, y, RING_OUTER + 4, 0, Math.PI * 2);
    ctx.fill();

    const hues = ctx.createConicGradient(0, x, y);
    for (let step = 0; step <= 6; step++) {
        hues.addColorStop(step / 6, hsvToHex({ h: step * 60, s: 1, v: 1 }));
    }
    ctx.fillStyle = hues;
    ctx.beginPath();
    ctx.arc(x, y, RING_OUTER, 0, Math.PI * 2);
    ctx.arc(x, y, RING_INNER, 0, Math.PI * 2, true);
    ctx.fill();

    ctx.fillStyle = hsvToHex({ h: hsv.h, s: 1, v: 1 });
    ctx.fillRect(left, top, SQUARE, SQUARE);
    const white = ctx.createLinearGradient(left, 0, left + SQUARE, 0);
    white.addColorStop(0, '#ffffff');
    white.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = white;
    ctx.fillRect(left, top, SQUARE, SQUARE);
    const black = ctx.createLinearGradient(0, top, 0, top + SQUARE);
    black.addColorStop(0, 'rgba(0, 0, 0, 0)');
    black.addColorStop(1, '#000000');
    ctx.fillStyle = black;
    ctx.fillRect(left, top, SQUARE, SQUARE);

    const swatch = RING_OUTER + 14;
    ctx.fillStyle = hud.initial;
    ctx.fillRect(x, y + swatch, 24, 14);
    ctx.fillStyle = colorHudHex(hud);
    ctx.fillRect(x - 24, y + swatch, 24, 14);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.strokeRect(x - 24.5, y + swatch - 0.5, 49, 15);

    marker(ctx, left + hsv.s * SQUARE, top + (1 - hsv.v) * SQUARE);
    const angle = (hsv.h / 360) * Math.PI * 2;
    const middle = (RING_INNER + RING_OUTER) / 2;
    marker(ctx, x + Math.cos(angle) * middle, y + Math.sin(angle) * middle);

    ctx.restore();
}
