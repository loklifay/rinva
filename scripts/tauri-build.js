import cli from '@tauri-apps/cli';
import { releaseEnv } from './release-rustflags.js';

// `tauri build` with the release rustflags. Arguments are passed through to the CLI.
Object.assign(process.env, releaseEnv());
await cli.run(['build', ...process.argv.slice(2)], 'tauri');
