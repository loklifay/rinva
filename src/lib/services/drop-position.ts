/** Tauri reports the drop position in physical window pixels. */
export function isDropOver(
    element: Element | null,
    position: { x: number; y: number },
    pixelRatio: number = window.devicePixelRatio || 1
): boolean {
    if (!element) return false;
    const x = position.x / pixelRatio;
    const y = position.y / pixelRatio;
    const rect = element.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}
