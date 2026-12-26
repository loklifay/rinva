import { existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const MB = 1024 ** 2;

// Limits leave headroom over 19.5 MB for the application and 5.7 MB for the installer.
const ARTIFACTS = [
    {
        name: 'application',
        dir: 'src-tauri/target/release',
        pattern: /^rinva\.exe$/,
        limit: 24 * MB
    },
    {
        name: 'installer',
        dir: 'src-tauri/target/release/bundle/nsis',
        pattern: /-setup\.exe$/,
        limit: 8 * MB
    }
];

function mb(bytes) {
    return `${(bytes / MB).toFixed(2)} MB`;
}

let failed = false;

function fail(message) {
    console.log(`::error::${message}`);
    failed = true;
}

for (const { name, dir, pattern, limit } of ARTIFACTS) {
    const files = existsSync(dir) ? readdirSync(dir).filter((file) => pattern.test(file)) : [];
    if (files.length !== 1) {
        fail(`Expected one ${name} in ${dir}, found ${files.length}: ${files.join(', ') || '-'}`);
        continue;
    }

    const [file] = files;
    const { size } = statSync(join(dir, file));
    if (size > limit) fail(`${file}: ${mb(size)} exceeds the ${mb(limit)} limit`);
    else console.log(`${file}: ${mb(size)} (limit ${mb(limit)})`);
}

if (failed) process.exit(1);
