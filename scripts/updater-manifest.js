import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, join } from 'path';

const args = process.argv.slice(2);

function option(name) {
    const eq = args.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const idx = args.indexOf(`--${name}`);
    if (idx === -1) return null;
    const value = args[idx + 1];
    if (!value || value.startsWith('--')) {
        console.error(`The --${name} flag needs a value`);
        process.exit(1);
    }
    return value;
}

function fail(message) {
    console.error(message);
    process.exit(1);
}

const dir = option('dir');
if (!dir) {
    fail(
        'Usage: updater-manifest.js --dir <directory> [--out <file>] [--tag vYYYY.M.D]\n' +
            '                          [--repo owner/name] [--notes-file <file>] [--date <RFC 3339>]'
    );
}

const conf = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf-8'));

if (!conf.plugins?.updater?.pubkey) {
    fail(
        'plugins.updater.pubkey in src-tauri/tauri.conf.json is empty: a build without an embedded\n' +
            'public key rejects every update, so the manifest is useless to it.'
    );
}

function repoFromEndpoint() {
    const endpoint = conf.plugins?.updater?.endpoints?.[0];
    if (!endpoint) return null;
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(endpoint);
    return match ? match[1] : null;
}

const repo = option('repo') ?? repoFromEndpoint();
if (!repo) {
    fail('Could not determine the repository: pass --repo owner/name');
}

const tag = option('tag') ?? `v${conf.version}`;
const version = tag.replace(/^v/, '');
if (version !== conf.version) {
    fail(
        `Tag ${tag} does not match the build version ${conf.version}: the manifest would announce\n` +
            'a version that is not among the artifacts.'
    );
}

const signatureFile = readdirSync(dir).find((name) => name.endsWith('-setup.exe.sig'));
if (!signatureFile) {
    fail(
        `${dir} has no *-setup.exe.sig file. The update signature is produced by a build with\n` +
            '`createUpdaterArtifacts` or by `tauri signer sign`.'
    );
}

const installer = basename(signatureFile, '.sig');
if (!readdirSync(dir).includes(installer)) {
    fail(`Signature ${signatureFile} exists, but ${installer} itself is missing next to it`);
}
if (!installer.includes(version)) {
    fail(`Installer ${installer} is not from version ${version}`);
}

const notesFile = option('notes-file');
const manifest = {
    version,
    notes: notesFile ? readFileSync(notesFile, 'utf-8').trim() : '',
    pub_date: option('date') ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    platforms: {
        'windows-x86_64': {
            signature: readFileSync(join(dir, signatureFile), 'utf-8').trim(),
            url: `https://github.com/${repo}/releases/download/${tag}/${installer}`
        }
    }
};

const out = option('out') ?? join(dir, 'latest.json');
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`${out}:`);
console.log(`  version    ${manifest.version}`);
console.log(`  published  ${manifest.pub_date}`);
console.log(`  url        ${manifest.platforms['windows-x86_64'].url}`);
console.log(`  signature  ${manifest.platforms['windows-x86_64'].signature.length} characters`);
console.log(`  notes      ${manifest.notes ? `${manifest.notes.length} characters` : 'empty'}`);
