/** Must match `columns` of `.settings-page` in `settings-tabs.css`. */
const COLUMN_MIN_REM = 22;
const COLUMN_MAX = 3;

/**
 * Splits sections into at most `count` consecutive runs with the shortest tallest run, the way
 * balanced CSS columns would. Returns the index where each run after the first begins.
 */
export function columnStarts(heights: readonly number[], count: number): number[] {
    const n = heights.length;
    const runs = Math.min(count, n);
    if (runs <= 1) return [];

    const prefix = [0];
    for (const height of heights) prefix.push(prefix[prefix.length - 1] + height);
    const span = (from: number, to: number) => prefix[to] - prefix[from];

    // best[k][i]: tallest run when the first i sections fill k runs; cut[k][i]: where run k starts.
    const best = Array.from({ length: runs + 1 }, () => new Array<number>(n + 1).fill(Infinity));
    const cut = Array.from({ length: runs + 1 }, () => new Array<number>(n + 1).fill(0));
    best[0][0] = 0;
    for (let k = 1; k <= runs; k++) {
        for (let i = k; i <= n; i++) {
            for (let j = k - 1; j < i; j++) {
                const tallest = Math.max(best[k - 1][j], span(j, i));
                if (tallest < best[k][i]) {
                    best[k][i] = tallest;
                    cut[k][i] = j;
                }
            }
        }
    }

    const starts: number[] = [];
    let end = n;
    for (let k = runs; k > 1; k--) {
        end = cut[k][end];
        starts.unshift(end);
    }
    return starts;
}

function columnCount(page: HTMLElement): number {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const gap = parseFloat(getComputedStyle(page).columnGap) || 0;
    const fit = Math.floor((page.clientWidth + gap) / (COLUMN_MIN_REM * rem + gap));
    return Math.max(1, Math.min(COLUMN_MAX, fit));
}

/**
 * Fixes each section's column when the tab opens, resizes or gains or loses sections, so a
 * section that grows stays in its column instead of rebalancing the page.
 */
export function stableColumns(page: HTMLElement) {
    let width = -1;

    function layout() {
        const sections = [...page.children].filter(
            (child): child is HTMLElement =>
                child instanceof HTMLElement && child.classList.contains('settings-section')
        );
        for (const section of sections) section.classList.remove('column-start');

        const count = columnCount(page);
        // A wide section spans every column and balances the runs above and below it apart.
        let run: HTMLElement[] = [];
        const flush = () => {
            const heights = run.map(
                (section) =>
                    section.offsetHeight + parseFloat(getComputedStyle(section).marginBottom)
            );
            for (const index of columnStarts(heights, count)) {
                run[index].classList.add('column-start');
            }
            run = [];
        };
        for (const section of sections) {
            if (section.classList.contains('wide')) flush();
            else run.push(section);
        }
        flush();
    }

    const resize = new ResizeObserver(() => {
        if (page.clientWidth === width) return;
        width = page.clientWidth;
        layout();
    });
    const children = new MutationObserver(layout);
    resize.observe(page);
    children.observe(page, { childList: true });

    return {
        destroy() {
            resize.disconnect();
            children.disconnect();
        }
    };
}
