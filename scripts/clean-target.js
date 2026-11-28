#!/usr/bin/env node
import { readdirSync, statSync, rmSync, existsSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';

const args = process.argv.slice(2);
const all = args.includes('--all');

const TARGETS = ['src-tauri/target', 'src-tauri/onnx-plugin/target'];
const CRATES = ['src-tauri', 'src-tauri/onnx-plugin'];

const OWN_ENTRIES = new Set([
    'debug',
    'release',
    'release-tests',
    'package',
    'tmp',
    'CACHEDIR.TAG',
    '.rustc_info.json',
    '.rustdoc_fingerprint.json'
]);

function looksLikeTriple(name) {
    return /^[a-z0-9_]+(-[a-z0-9_.]+){2,3}$/.test(name);
}

let freed = 0;

function sizeOf(path) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return 0;
    if (!stat.isDirectory()) return stat.size;

    let total = 0;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
        total += sizeOf(join(path, entry.name));
    }
    return total;
}

function gb(bytes) {
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function cleanIncremental(target) {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;

        const path = join(target, entry.name, 'incremental');
        if (!existsSync(path)) continue;

        const bytes = sizeOf(path);
        freed += bytes;
        rmSync(path, { recursive: true, force: true });
        console.log(`  ${gb(bytes).padStart(10)}  ${path}`);
    }
}

function cleanForeignTargets(target) {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (OWN_ENTRIES.has(entry.name) || !looksLikeTriple(entry.name)) continue;
        if (entry.name === HOST_TRIPLE) continue;

        const path = join(target, entry.name);
        const bytes = sizeOf(path);
        freed += bytes;
        rmSync(path, { recursive: true, force: true });
        console.log(`  ${gb(bytes).padStart(10)}  ${path}  (foreign platform)`);
    }
}

const HOST_TRIPLE = (() => {
    try {
        const output = execFileSync('rustc', ['-vV'], { encoding: 'utf-8', shell: true });
        return output.match(/^host:\s*(\S+)$/m)?.[1] ?? '';
    } catch {
        return null;
    }
})();

for (const target of TARGETS) {
    if (!existsSync(target)) continue;
    cleanIncremental(target);
    if (HOST_TRIPLE !== null) cleanForeignTargets(target);
}

if (HOST_TRIPLE === null) {
    console.warn('  ! rustc not found: foreign platform directories skipped');
}

if (all) {
    for (const crate of CRATES) {
        const target = join(crate, 'target');
        if (!existsSync(target)) continue;

        const before = sizeOf(target);
        console.log(`  cargo clean in ${crate}…`);
        execFileSync('cargo', ['clean'], { cwd: crate, stdio: 'inherit', shell: true });
        freed += before - sizeOf(target);
    }
}

console.log(
    freed === 0
        ? '\nNothing to clean.'
        : `\nFreed ${gb(freed)}.${all ? '' : ' For a full clean, pass --all.'}`
);
