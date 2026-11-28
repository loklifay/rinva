/** Size of an element's content box, excluding padding. */
export interface ContentSize {
    width: number;
    height: number;
}

/** Synchronous equivalent of `contentRect` from [`ResizeObserver`]. */
function contentSizeOf(element: Element): ContentSize {
    const style = getComputedStyle(element);
    return {
        width: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        height:
            element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    };
}

/**
 * The first measurement is applied immediately so the grid is not zero-width until the
 * debounce ends; later ones are debounced.
 */
export function observeSize(
    element: Element,
    onResize: (size: ContentSize) => void,
    delayMs = 150
): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const observer = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;

        const { width, height } = entry.contentRect;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            onResize({ width, height });
        }, delayMs);
    });

    observer.observe(element);
    onResize(contentSizeOf(element));

    return () => {
        if (timer !== null) clearTimeout(timer);
        observer.disconnect();
    };
}
