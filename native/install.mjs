#!/usr/bin/env node
// Register or unregister the Southpaw Sessions Native Messaging host for
// Firefox and Chromium browsers (Chrome, Edge, Brave, Chromium, Vivaldi).
//
// Usage:
//   node native/install.mjs               # install for Firefox + Chromium browsers
//   node native/install.mjs --status      # show current registration
//   node native/install.mjs --uninstall   # remove registration and generated files
//
// Zero runtime dependencies — uses only Node built-ins (and HKCU `reg.exe` on
// Windows, which requires no administrator privileges).
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHROMIUM_EXTENSION_ID } from '../tools/build-chromium.mjs';

export const HOST_NAME = 'southpaw_sessions_sync';
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOST_SCRIPT = join(ROOT, 'native', 'host.mjs');

const WIN_FIREFOX_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const WIN_CHROMIUM_KEYS = [
  ['Chrome', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`],
  ['Edge', `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`],
  ['Brave', `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`],
  ['Chromium', `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`],
  ['Vivaldi', `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${HOST_NAME}`],
];

export function getFirefoxAddonId() {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  return manifest.browser_specific_settings.gecko.id;
}

export function getInstallDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'SouthpawSessions', 'native');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'SouthpawSessions', 'native');
  }
  const base = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'SouthpawSessions', 'native');
}

export function getDefaultSyncFile() {
  return join(resolve(getInstallDir(), '..'), 'sync.json');
}

/** Build Firefox and Chromium Native Messaging host manifest objects. */
export function buildHostManifests({ launcherPath, firefoxId = getFirefoxAddonId(), chromiumIds = [CHROMIUM_EXTENSION_ID] }) {
  const base = {
    name: HOST_NAME,
    description: 'Southpaw Sessions local cross-browser sync host',
    path: launcherPath,
    type: 'stdio',
  };
  return {
    firefox: { ...base, allowed_extensions: [firefoxId] },
    chromium: { ...base, allowed_origins: chromiumIds.map((id) => `chrome-extension://${id}/`) },
  };
}

function writeLauncher(installDir) {
  mkdirSync(installDir, { recursive: true });
  if (process.platform === 'win32') {
    const launcher = join(installDir, 'southpaw-sync-host.cmd');
    // Absolute node.exe + host.mjs paths ensure browsers can launch the host
    // even when started without the user's interactive PATH.
    const body = `@echo off\r\n"${process.execPath}" "${HOST_SCRIPT}" %*\r\n`;
    writeFileSync(launcher, body, 'utf8');
    return launcher;
  }
  const launcher = join(installDir, 'southpaw-sync-host.sh');
  const body = `#!/usr/bin/env sh\nexec "${process.execPath}" "${HOST_SCRIPT}" "$@"\n`;
  writeFileSync(launcher, body, 'utf8');
  chmodSync(launcher, 0o755);
  return launcher;
}

function unixManifestTargets() {
  const home = homedir();
  if (process.platform === 'darwin') {
    return {
      firefox: [join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts', `${HOST_NAME}.json`)],
      chromium: [
        join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts', `${HOST_NAME}.json`),
        join(home, 'Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts', `${HOST_NAME}.json`),
        join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', `${HOST_NAME}.json`),
        join(home, 'Library', 'Application Support', 'Chromium', 'NativeMessagingHosts', `${HOST_NAME}.json`),
        join(home, 'Library', 'Application Support', 'Vivaldi', 'NativeMessagingHosts', `${HOST_NAME}.json`),
      ],
    };
  }
  return {
    firefox: [join(home, '.mozilla', 'native-messaging-hosts', `${HOST_NAME}.json`)],
    chromium: [
      join(home, '.config', 'google-chrome', 'NativeMessagingHosts', `${HOST_NAME}.json`),
      join(home, '.config', 'microsoft-edge', 'NativeMessagingHosts', `${HOST_NAME}.json`),
      join(home, '.config', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', `${HOST_NAME}.json`),
      join(home, '.config', 'chromium', 'NativeMessagingHosts', `${HOST_NAME}.json`),
      join(home, '.config', 'vivaldi', 'NativeMessagingHosts', `${HOST_NAME}.json`),
    ],
  };
}

function regAdd(key, value) {
  execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'], { stdio: 'pipe' });
}

function regDelete(key) {
  try {
    execFileSync('reg', ['delete', key, '/f'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function regQuery(key) {
  try {
    const out = execFileSync('reg', ['query', key, '/ve'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const m = out.match(/REG_SZ\s+(.+)/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

export function installHost({ extraChromiumIds = [] } = {}) {
  const installDir = getInstallDir();
  const launcherPath = writeLauncher(installDir);
  const chromiumIds = [...new Set([CHROMIUM_EXTENSION_ID, ...extraChromiumIds.filter(Boolean)])];
  const manifests = buildHostManifests({ launcherPath, chromiumIds });

  if (process.platform === 'win32') {
    const fxPath = join(installDir, 'host-firefox.json');
    const crPath = join(installDir, 'host-chromium.json');
    writeFileSync(fxPath, `${JSON.stringify(manifests.firefox, null, 2)}\n`, 'utf8');
    writeFileSync(crPath, `${JSON.stringify(manifests.chromium, null, 2)}\n`, 'utf8');
    regAdd(WIN_FIREFOX_KEY, fxPath);
    for (const [, key] of WIN_CHROMIUM_KEYS) regAdd(key, crPath);
    return { installDir, launcherPath, firefoxManifest: fxPath, chromiumManifest: crPath, chromiumIds, syncFile: getDefaultSyncFile() };
  }

  const targets = unixManifestTargets();
  for (const p of targets.firefox) {
    mkdirSync(resolve(p, '..'), { recursive: true });
    writeFileSync(p, `${JSON.stringify(manifests.firefox, null, 2)}\n`, 'utf8');
  }
  for (const p of targets.chromium) {
    mkdirSync(resolve(p, '..'), { recursive: true });
    writeFileSync(p, `${JSON.stringify(manifests.chromium, null, 2)}\n`, 'utf8');
  }
  return { installDir, launcherPath, chromiumIds, syncFile: getDefaultSyncFile() };
}

export function uninstallHost() {
  const installDir = getInstallDir();
  if (process.platform === 'win32') {
    regDelete(WIN_FIREFOX_KEY);
    for (const [, key] of WIN_CHROMIUM_KEYS) regDelete(key);
  } else {
    const targets = unixManifestTargets();
    for (const p of [...targets.firefox, ...targets.chromium]) {
      if (existsSync(p)) unlinkSync(p);
    }
  }
  rmSync(installDir, { recursive: true, force: true });
}

function showStatus() {
  console.log(`Host name:       ${HOST_NAME}`);
  console.log(`Firefox ID:      ${getFirefoxAddonId()}`);
  console.log(`Chromium ID:     ${CHROMIUM_EXTENSION_ID}`);
  console.log(`Sync file:       ${getDefaultSyncFile()}`);
  if (process.platform === 'win32') {
    console.log(`Firefox reg:     ${regQuery(WIN_FIREFOX_KEY) ?? '(not registered)'}`);
    for (const [label, key] of WIN_CHROMIUM_KEYS) {
      console.log(`${(label + ' reg:').padEnd(17)}${regQuery(key) ?? '(not registered)'}`);
    }
  } else {
    const targets = unixManifestTargets();
    for (const p of [...targets.firefox, ...targets.chromium]) {
      console.log(`${existsSync(p) ? 'installed' : 'missing  '}  ${p}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes('--uninstall')) {
    uninstallHost();
    console.log('Uninstalled Southpaw Sessions local sync host (your sync.json file was kept).');
  } else if (args.includes('--status')) {
    showStatus();
  } else {
    const extraChromiumIds = args.filter((a) => a.startsWith('--chrome-id=')).map((a) => a.split('=')[1]);
    const res = installHost({ extraChromiumIds });
    console.log('Installed Southpaw Sessions local cross-browser sync host:');
    console.log(`  Launcher:    ${res.launcherPath}`);
    console.log(`  Sync file:   ${res.syncFile}`);
    console.log(`  Firefox ID:  ${getFirefoxAddonId()}`);
    console.log(`  Chromium ID: ${res.chromiumIds.join(', ')}`);
    console.log('');
    console.log('Next step: open Southpaw Sessions -> Settings -> turn on');
    console.log('"Sync library across browsers on this computer" in each browser.');
  }
}
