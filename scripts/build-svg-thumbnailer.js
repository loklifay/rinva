import { execFileSync } from 'child_process';
import { copyFileSync, mkdirSync, rmSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { releaseEnv } from './release-rustflags.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = join(ROOT, 'src-tauri', 'svg-thumbnailer');
const TARGET_DIR = join(PLUGIN_DIR, 'target', 'release');
const DIST_DIR = join(PLUGIN_DIR, 'dist');

const ARTIFACT = 'rinva_svg_thumb.dll';

function mb(bytes) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

execFileSync('cargo', ['build', '--release'], {
    cwd: PLUGIN_DIR,
    env: releaseEnv(),
    stdio: 'inherit'
});

rmSync(DIST_DIR, { recursive: true, force: true });
mkdirSync(DIST_DIR, { recursive: true });

const from = join(TARGET_DIR, ARTIFACT);
const to = join(DIST_DIR, ARTIFACT);
copyFileSync(from, to);
console.log(`  ${ARTIFACT} → dist (${mb(statSync(to).size)})`);
