/**
 * `npm run build:app` — the desktop app, with whatever this machine can
 * build of it.
 *
 * The plugin host (vst-host/, C++ on JUCE) is an optional part: where the
 * MSVC toolchain is installed it is built first and shipped beside the app
 * (src-tauri/tauri.vst.conf.json adds it to the bundle); where it can't be
 * built, the app builds without it and plugins are simply off.
 *
 *   REFTHING_NO_VST_HOST=1   leave the host out even if it could be built
 *
 * Update packages are signed only where the signing key is in the
 * environment (TAURI_SIGNING_PRIVATE_KEY — the release workflow has it, and
 * does not go through this script). Without it the app and its installer
 * are built unsigned-for-updates (src-tauri/tauri.unsigned.conf.json)
 * instead of the build failing after both are already made.
 *
 * Any arguments are passed on to `tauri build`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const hostExe = join(root, 'vst-host', 'build', 'refthing-vst-host.exe');
const withHost = process.platform === 'win32' && process.env.REFTHING_NO_VST_HOST !== '1';

function run(command) {
  // One command line through the shell: npx is a .cmd on Windows.
  const result = spawnSync(command, { cwd: root, stdio: 'inherit', shell: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

let bundleHost = false;
if (withHost) {
  // -IfPossible: no toolchain is a notice, not a failure.
  const status = run(
    'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-vst-host.ps1 -IfPossible',
  );
  if (status !== 0) process.exit(status);
  bundleHost = existsSync(hostExe);
}
if (!bundleHost) console.log('Building without the plugin host: plugins (VST) will be off.');

const canSign = Boolean(
  process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH,
);
if (!canSign) console.log('No update-signing key here: building without the update package.');

const args = [
  ...(bundleHost ? ['--config', 'src-tauri/tauri.vst.conf.json'] : []),
  ...(canSign ? [] : ['--config', 'src-tauri/tauri.unsigned.conf.json']),
  ...process.argv.slice(2),
];
process.exit(run(['npx', 'tauri', 'build', ...args].join(' ')));
