/** Injected by Vite from `package.json` at build time. */
declare const __APP_VERSION__: string;

export const APP_VERSION: string = __APP_VERSION__;

export const REPOSITORY = 'https://github.com/loklifay/rinva';

/** Release page of `version`, where a portable copy downloads its update. */
export function releasePage(version: string): string {
    return `${REPOSITORY}/releases/tag/v${version}`;
}
