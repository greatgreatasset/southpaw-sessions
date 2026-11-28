#!/usr/bin/env node
// Build the Chromium-compatible extension (Chrome, Edge, Brave, Vivaldi, Opera)
// from extension/ into dist/chromium/ (ready for "Load unpacked") and package
// it as dist/southpaw-sessions-<version>-chromium.zip.
//
// Zero runtime dependencies — uses only Node built-ins.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const SLUG = 'southpaw-sessions';

// Public RSA-2048 SPKI key (base64) embedded in the Chromium manifest so the
// unpacked extension keeps a stable chrome-extension://<id> across folders and
// browsers (required for Native Messaging allowed_origins). No private key is
// stored anywhere.
export const CHROMIUM_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAn7sF/r6vqaYRhvoYC1MOMfj47iYZjzfpdMziXFlWsTosUw2sF9s4qr3pkxoEwiW1NJCrzB+xy0lblz+P3LvilM6Y2qrGHBUVWcDtsjveDJ58/md4dJ3a+6xtlNNx9jPy6Kk7b2L/a6OZHvGbjas2lG5NWe38Tia2YD/3QoVEUQEm0ve/zsKAVuEYVJZAxf/PyuTsj+7mD4ebfzhYBYe1ABWW5qOYicVlRDxClG3jOznWEt7LZ4ZEZ1gpvn/UjrJCiu02uySKniz3o+JJH5rrJ0xJe5ThVTCSE7q6dT/6MGixY8QtlIseqerQM42+X6nNHe3ecvAU2J490MveyfZF5wIDAQAB';

/** Compute Chromium's deterministic extension ID from a base64 SPKI public key. */
export function extensionIdFromKey(base64Key) {
  const hash = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

export const CHROMIUM_EXTENSION_ID = extensionIdFromKey(CHROMIUM_PUBLIC_KEY);

const CHROMIUM_ICONS = {
  16: 'icons/icon-16.png',
  32: 'icons/icon-32.png',
  48: 'icons/icon-48.png',
  128: 'icons/icon-128.png',
};

const CHROMIUM_ACTION_ICONS = {
  16: 'icons/icon-16.png',
  32: 'icons/icon-32.png',
  48: 'icons/icon-48.png',
};

/**
 * Transform the Firefox MV3 manifest into a Chromium MV3 manifest.
 * Pure — does not modify the input object.
 * @param {Record<string, any>} firefoxManifest
 * @returns {Record<string, any>}
 */
export function toChromiumManifest(firefoxManifest) {
  const m = JSON.parse(JSON.stringify(firefoxManifest));
  delete m.browser_specific_settings;
  m.key = CHROMIUM_PUBLIC_KEY;
  m.minimum_chrome_version = '116';
  m.icons = { ...CHROMIUM_ICONS };
  if (m.action) {
    m.action = { ...m.action, default_icon: { ...CHROMIUM_ACTION_ICONS } };
  }
  const entry = Array.isArray(m.background?.scripts) ? m.background.scripts[0] : 'background.js';
  m.background = {
    service_worker: entry,
    ...(m.background?.type ? { type: m.background.type } : {}),
  };
  const perms = Array.isArray(m.permissions) ? [...m.permissions] : [];
  if (!perms.includes('offscreen')) perms.push('offscreen');
  m.permissions = perms;
  return m;
}

// ---- minimal ZIP writer (Deflate + CRC32, UTF-8 names) ----------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Create a standard ZIP buffer from `{ name, data, mtime }` entries.
 * @param {{name: string, data: Buffer, mtime?: Date}[]} entries
 * @returns {Buffer}
 */
export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = entry.data;
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const { dosTime, dosDate } = dosTimeDate(entry.mtime ?? new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4);         // version needed (2.0)
    local.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir header signature
    central.writeUInt16LE(20, 4);         // version made by
    central.writeUInt16LE(20, 6);         // version needed
    central.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// ---- build ------------------------------------------------------------------

/**
 * Copy `srcDir` into `outDir` with a Chromium manifest, and write a zip next to it.
 * @param {{srcDir?: string, outDir?: string, zipDir?: string}} [opts]
 * @returns {{dir: string, zip: string, version: string, fileCount: number}}
 */
export function buildChromium({
  srcDir = join(ROOT, 'extension'),
  outDir = join(ROOT, 'dist', 'chromium'),
  zipDir = join(ROOT, 'dist'),
} = {}) {
  const firefoxManifest = JSON.parse(readFileSync(join(srcDir, 'manifest.json'), 'utf8'));
  const chromiumManifest = toChromiumManifest(firefoxManifest);
  const manifestBuf = Buffer.from(`${JSON.stringify(chromiumManifest, null, 2)}\n`, 'utf8');

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(zipDir, { recursive: true });

  /** @type {{name: string, data: Buffer, mtime: Date}[]} */
  const entries = [];

  const walk = (rel) => {
    const dir = rel ? join(srcDir, rel) : srcDir;
    for (const dirent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (dirent.name.startsWith('.')) continue; // skip .amo-upload-uuid, .DS_Store, etc.
      const nextRel = rel ? posix.join(rel, dirent.name) : dirent.name;
      const srcPath = join(dir, dirent.name);
      const dstPath = join(outDir, nextRel);
      if (dirent.isDirectory()) {
        mkdirSync(dstPath, { recursive: true });
        walk(nextRel);
      } else if (dirent.isFile()) {
        if (nextRel === 'manifest.json') {
          writeFileSync(dstPath, manifestBuf);
          entries.push({ name: nextRel, data: manifestBuf, mtime: new Date() });
        } else {
          copyFileSync(srcPath, dstPath);
          const st = statSync(srcPath);
          entries.push({ name: nextRel, data: readFileSync(srcPath), mtime: st.mtime });
        }
      }
    }
  };
  walk('');

  const zipPath = join(zipDir, `${SLUG}-${chromiumManifest.version}-chromium.zip`);
  writeFileSync(zipPath, buildZip(entries));
  return { dir: outDir, zip: zipPath, version: chromiumManifest.version, fileCount: entries.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = buildChromium();
  console.log(`Built Chromium extension v${res.version} (${res.fileCount} files):`);
  console.log(`  unpacked: ${res.dir}`);
  console.log(`  archive:  ${res.zip}`);
}
