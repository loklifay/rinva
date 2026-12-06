import { existsSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

// Cargo appends this variable to `target.<triple>.rustflags` from `.cargo/config.toml`, so the
// static CRT set there stays. `RUSTFLAGS` would replace it.
const RUSTFLAGS_VARIABLE = 'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS';

/**
 * The environment for release builds: sources under the Cargo registry are remapped to `cargo`,
 * so panic locations in the binaries keep crate, file and line without the machine's path.
 */
export function releaseEnv(env = process.env) {
    const registry = join(env.CARGO_HOME ?? join(homedir(), '.cargo'), 'registry', 'src');
    const indexes = existsSync(registry)
        ? readdirSync(registry, { withFileTypes: true }).filter((entry) => entry.isDirectory())
        : [];
    const prefixes = indexes.map((entry) => join(registry, entry.name));
    // Cargo splits the variable on whitespace, so a path with a space cannot be passed.
    if (prefixes.length === 0 || prefixes.some((prefix) => /\s/.test(prefix))) {
        console.warn(`Dependency source paths are not remapped: ${registry}`);
        return env;
    }

    const flags = [
        ...prefixes.map((prefix) => `--remap-path-prefix=${prefix}=cargo`),
        '--remap-path-scope=object'
    ];
    const current = env[RUSTFLAGS_VARIABLE];
    return { ...env, [RUSTFLAGS_VARIABLE]: [current, ...flags].filter(Boolean).join(' ') };
}
