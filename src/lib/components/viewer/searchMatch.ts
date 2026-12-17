/**
 * `current` is `-1` if the shown file is not a match. Until the query was `stepped` through, the
 * first or last match opens unless it is already shown.
 */
export function searchMatchAfter(
    current: number,
    count: number,
    step: 1 | -1,
    stepped: boolean
): number | null {
    if (count === 0) return null;
    const edge = step === 1 ? 0 : count - 1;
    if (current < 0 || (!stepped && current !== edge)) return edge;
    return (current + step + count) % count;
}
