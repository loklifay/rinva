import { parseHexInput } from '#lib/utils.js';

/** Which inputs count as a color; not every field accepts `#rgb`. */
export interface HexPolicy {
    short: boolean;
}

/**
 * Text color input with a draft: typed text is emitted only once it is a color per `policy`, and
 * leaving the field restores the current color.
 */
export class HexDraft {
    #draft = $state('');
    #edited = $state(false);
    readonly #value: () => string;
    readonly #onchange: (color: string) => void;
    readonly #policy: HexPolicy;

    constructor(value: () => string, onchange: (color: string) => void, policy: HexPolicy) {
        this.#value = value;
        this.#onchange = onchange;
        this.#policy = policy;
    }

    get shown(): string {
        return this.#edited ? this.#draft : this.#value();
    }

    input(next: string): void {
        this.#draft = next;
        this.#edited = true;
        const color = parseHexInput(next, this.#policy);
        if (color) this.#onchange(color);
    }

    blur(): void {
        this.#edited = false;
    }
}
