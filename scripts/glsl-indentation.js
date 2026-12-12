/**
 * Vite plugin for builds: drops line indentation inside the template literals of the GLSL
 * modules. The minifier keeps string contents as written, and GLSL ignores leading whitespace.
 */

const SHADER_MODULES = /[\\/]designer[\\/]gpu[\\/](?:shaders|filterShaders)\.ts$/;

/**
 * @param {unknown} node
 * @param {Array<{ start: number, end: number, value: { raw: string } }>} found
 */
function collectTemplateElements(node, found) {
    if (Array.isArray(node)) {
        for (const child of node) collectTemplateElements(child, found);
        return;
    }
    if (!node || typeof node !== 'object') return;
    const record = /** @type {Record<string, unknown>} */ (node);
    if (record.type === 'TemplateElement') {
        found.push(/** @type {any} */ (record));
        return;
    }
    for (const value of Object.values(record)) collectTemplateElements(value, found);
}

/**
 * Removes spaces and tabs after each line break of every template literal part in `code`.
 *
 * @param {string} code
 * @param {unknown} program ESTree program of `code`.
 */
export function stripTemplateIndentation(code, program) {
    /** @type {Array<{ start: number, end: number, value: { raw: string } }>} */
    const elements = [];
    collectTemplateElements(program, elements);
    elements.sort((a, b) => b.start - a.start);
    let result = code;
    for (const element of elements) {
        const raw = result.slice(element.start, element.end);
        if (raw !== element.value.raw) {
            throw new Error(
                `template element span ${element.start}..${element.end} is not its text`
            );
        }
        const stripped = raw.replace(/\n[ \t]+/g, '\n');
        result = result.slice(0, element.start) + stripped + result.slice(element.end);
    }
    return result;
}

/** @returns {import('vite').Plugin} */
export function glslIndentation() {
    return {
        name: 'rinva:glsl-indentation',
        apply: 'build',
        enforce: 'post',
        transform: {
            filter: { id: SHADER_MODULES },
            handler(code) {
                return { code: stripTemplateIndentation(code, this.parse(code)), map: null };
            }
        }
    };
}
