import { execFileSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { releaseEnv } from './release-rustflags.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function mb(bytes) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The target directory is passed explicitly, so a shared `CARGO_TARGET_DIR` cannot leave an old DLL
 * to copy.
 */
export function buildDll(crate, artifacts) {
    const crateDir = join(ROOT, 'src-tauri', crate);
    const targetDir = join(crateDir, 'target');
    const distDir = join(crateDir, 'dist');

    const env = { ...releaseEnv() };
    // A target triple would add a directory level to the output path.
    delete env.CARGO_BUILD_TARGET;
    execFileSync('cargo', ['build', '--release', '--target-dir', targetDir], {
        cwd: crateDir,
        env,
        stdio: 'inherit'
    });

    const built = artifacts.map((name) => ({ name, path: join(targetDir, 'release', name) }));
    const missing = built.filter(({ path }) => !existsSync(path)).map(({ path }) => path);
    if (missing.length > 0) throw new Error(`Not built: ${missing.join(', ')}`);

    rmSync(distDir, { recursive: true, force: true });
    mkdirSync(distDir, { recursive: true });
    for (const { name, path } of built) {
        const copy = join(distDir, name);
        copyFileSync(path, copy);
        console.log(`  ${name} → dist (${mb(statSync(copy).size)})`);
    }
    return distDir;
}
