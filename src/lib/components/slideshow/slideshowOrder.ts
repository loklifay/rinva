/** Fisher-Yates shuffle: all n! orders are equally likely. */
export function shuffle<T>(items: readonly T[], random: () => number = Math.random): T[] {
    const result = [...items];
    for (let index = result.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [result[index], result[other]] = [result[other], result[index]];
    }
    return result;
}

/** Random show order with the open image first. */
export function shuffledOrder(
    paths: readonly string[],
    first: string | null,
    random: () => number = Math.random
): string[] {
    const rest = shuffle(
        paths.filter((path) => path !== first),
        random
    );
    return first !== null && paths.includes(first) ? [first, ...rest] : rest;
}

/** Position after a step in a list of `length`; `null` at the end. */
export function stepPosition(
    position: number,
    step: 1 | -1,
    length: number,
    loop: boolean
): number | null {
    const next = position + step;
    if (next >= 0 && next < length) return next;
    if (!loop || length < 2) return null;
    return (next + length) % length;
}
