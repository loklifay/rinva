import { existsSync, readFileSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';

const args = process.argv.slice(2);
const autoCommit = args.includes('--commit');
const useToday = args.includes('--today');

const USAGE = 'Usage: sync-version.js [--today | --version YYYY.M.D] [--commit]';

function parseVersionArg() {
    const eq = args.find((a) => a.startsWith('--version='));
    if (eq) return eq.slice('--version='.length);
    const idx = args.indexOf('--version');
    if (idx !== -1) {
        const value = args[idx + 1];
        if (!value || value.startsWith('--')) {
            console.error(USAGE);
            process.exit(1);
        }
        return value;
    }
    return null;
}

function today() {
    const now = new Date();
    return `${now.getFullYear()}.${now.getMonth() + 1}.${now.getDate()}`;
}

const CALENDAR_VERSION = /^(\d{4})\.([1-9]\d?)\.([1-9]\d?)$/;

function calendarVersionError(value) {
    const match = CALENDAR_VERSION.exec(value);
    if (!match) {
        return `expected a calendar YYYY.M.D without leading zeros, e.g. ${today()}`;
    }
    const [year, month, day] = match.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    const exists =
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day;
    return exists ? null : 'no such date in the calendar';
}

function compareVersions(left, right) {
    const parts = (value) => value.split('-')[0].split('.').map(Number);
    const a = parts(left);
    const b = parts(right);
    for (let i = 0; i < 3; i += 1) {
        if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
    }
    return 0;
}

const explicitVersion = parseVersionArg();
if (explicitVersion && useToday) {
    console.error('The --version and --today flags are mutually exclusive.\n' + USAGE);
    process.exit(1);
}

const pkg = JSON.parse(readFileSync('package.json', 'utf-8'));
const targetVersion = explicitVersion ?? (useToday ? today() : null);
const version = targetVersion ?? pkg.version;

const versionError = targetVersion ? calendarVersionError(targetVersion) : null;
if (versionError) {
    console.error(`Invalid version "${targetVersion}": ${versionError}`);
    process.exit(1);
}

if (targetVersion && compareVersions(targetVersion, pkg.version) < 0) {
    console.error(
        `Version ${targetVersion} is older than the current ${pkg.version}: no installed copy would ever update to it.`
    );
    process.exit(1);
}

const changed = [];

function replaceInFile(path, pattern, replacement) {
    if (!existsSync(path)) {
        console.warn(`  ! ${path} not found, skipped`);
        return;
    }
    const content = readFileSync(path, 'utf-8');
    const updated = content.replace(pattern, replacement);
    if (content !== updated) {
        writeFileSync(path, updated);
        changed.push(path);
        console.log(`  ${path} → ${version}`);
    }
}

function syncLockVersion(lockPath, packageName) {
    const entry = new RegExp(
        String.raw`(\[\[package\]\]\r?\nname = "${packageName}"\r?\nversion = )"[^"]*"`
    );
    if (existsSync(lockPath) && !entry.test(readFileSync(lockPath, 'utf-8'))) {
        console.warn(`  ! ${lockPath}: package "${packageName}" not found, skipped`);
        return;
    }
    replaceInFile(lockPath, entry, `$1"${version}"`);
}

function git(gitArgs, { interactive = false } = {}) {
    const result = spawnSync('git', gitArgs, {
        encoding: 'utf-8',
        stdio: interactive ? 'inherit' : 'pipe'
    });
    if (result.error) {
        console.error(`Failed to run git: ${result.error.message}`);
        process.exit(1);
    }
    if (result.status !== 0) {
        console.error(`\ngit ${gitArgs.join(' ')} exited with code ${result.status}`);
        if (result.stderr) console.error(result.stderr.trim());
        process.exit(result.status ?? 1);
    }
    return result.stdout ?? '';
}

console.log(`Syncing version ${version}:`);

if (targetVersion) {
    replaceInFile('package.json', /("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
}

replaceInFile('src-tauri/Cargo.toml', /^(version\s*=\s*)"[^"]*"/m, `$1"${version}"`);

replaceInFile('src-tauri/tauri.conf.json', /("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);

replaceInFile('src-tauri/onnx-plugin/Cargo.toml', /^(version\s*=\s*)"[^"]*"/m, `$1"${version}"`);

replaceInFile(
    'src-tauri/svg-thumbnailer/Cargo.toml',
    /^(version\s*=\s*)"[^"]*"/m,
    `$1"${version}"`
);

syncLockVersion('src-tauri/Cargo.lock', 'rinva');
syncLockVersion('src-tauri/onnx-plugin/Cargo.lock', 'rinva-onnx');
syncLockVersion('src-tauri/svg-thumbnailer/Cargo.lock', 'rinva-svg-thumb');

if (changed.length === 0) {
    console.log('\nAll files already up to date.');
} else if (autoCommit) {
    const preStaged = git(['diff', '--cached', '--name-only'])
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !changed.includes(line));
    if (preStaged.length > 0) {
        console.warn(
            `\nWarning: the index already holds unrelated files; they will be included in the commit:\n  ${preStaged.join('\n  ')}`
        );
    }

    git(['add', '--', ...changed]);
    git(['commit', '-m', `chore: bump version to ${version}`], { interactive: true });
    console.log(`\nCommitted ${changed.length + preStaged.length} files.`);
} else {
    console.log(`\n${changed.length} files updated.`);
}

if (
    targetVersion &&
    spawnSync('git', ['rev-parse', '-q', '--verify', `refs/tags/v${version}`]).status === 0
) {
    console.warn(
        `\nWarning: tag v${version} already exists. The scheme has no same-day patch; a fix ships under the next day's date.`
    );
}
