// Tests for the Chromium build pipeline (manifest transform + zip packaging).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { CHROMIUM_EXTENSION_ID, CHROMIUM_PUBLIC_KEY, ROOT, buildChromium, buildZip, extensionIdFromKey, toChromiumManifest } from '../tools/build-chromium.mjs';

test('toChromiumManifest transforms the Firefox manifest without mutating it', () => {
  const src = JSON.parse(readFileSync(join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const snapshot = JSON.stringify(src);
  const out = toChromiumManifest(src);

  assert.equal(JSON.stringify(src), snapshot, 'input manifest is not mutated');
  assert.equal(out.manifest_version, 3);
  assert.equal(out.version, src.version);
  assert.equal(out.name, src.name);
  assert.equal('browser_specific_settings' in out, false, 'gecko settings stripped');
  assert.equal(out.key, CHROMIUM_PUBLIC_KEY, 'public key pins deterministic extension ID');
  assert.match(CHROMIUM_EXTENSION_ID, /^[a-p]{32}$/);
  assert.equal(extensionIdFromKey(out.key), CHROMIUM_EXTENSION_ID);
  assert.equal(typeof out.minimum_chrome_version, 'string');
  assert.deepEqual(out.background, { service_worker: 'background.js', type: 'module' });
  assert.ok(out.permissions.includes('offscreen'), 'offscreen permission added');
  assert.ok(out.permissions.includes('nativeMessaging'), 'nativeMessaging permission preserved');
  assert.equal(out.permissions.filter((p) => p === 'offscreen').length, 1);
  assert.deepEqual(out.host_permissions, src.host_permissions);
  assert.deepEqual(out.optional_host_permissions, src.optional_host_permissions);
  assert.deepEqual(out.commands, src.commands);

  // Every icon declared in the Chromium manifest must be a PNG that exists in extension/.
  const iconPaths = [...Object.values(out.icons), ...Object.values(out.action.default_icon)];
  assert.ok(iconPaths.length >= 7);
  for (const rel of iconPaths) {
    assert.ok(rel.endsWith('.png'), `icon ${rel} must be PNG`);
    assert.ok(existsSync(join(ROOT, 'extension', rel)), `icon ${rel} exists`);
  }
});

/** Read local file headers out of a ZIP buffer and return a Map<name, Buffer>. */
function readZip(buf) {
  const files = new Map();
  let off = 0;
  while (off + 4 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const uncompSize = buf.readUInt32LE(off + 22);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    assert.equal(data.length, uncompSize, `size mismatch for ${name}`);
    files.set(name, data);
    off = dataStart + compSize;
  }
  return files;
}

test('buildZip round-trips both compressible and tiny entries', () => {
  const payload = Buffer.from('southpaw '.repeat(200), 'utf8');
  const tiny = Buffer.from('hi', 'utf8');
  const zip = buildZip([
    { name: 'a/big.txt', data: payload },
    { name: 'tiny.txt', data: tiny },
  ]);
  const parsed = readZip(zip);
  assert.deepEqual(parsed.get('a/big.txt'), payload);
  assert.deepEqual(parsed.get('tiny.txt'), tiny);
});

test('buildChromium writes an unpacked directory and valid zip archive', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'southpaw-chromium-build-'));
  try {
    const outDir = join(tmp, 'chromium');
    const res = buildChromium({ outDir, zipDir: tmp });
    assert.ok(existsSync(join(outDir, 'manifest.json')));
    assert.ok(existsSync(join(outDir, 'pages', 'lazy.html')));
    assert.ok(existsSync(join(outDir, 'pages', 'offscreen.html')));
    assert.ok(existsSync(join(outDir, 'icons', 'icon-128.png')));
    assert.equal(existsSync(join(outDir, '.amo-upload-uuid')), false, 'dotfiles are excluded');

    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.background.service_worker, 'background.js');
    assert.equal('browser_specific_settings' in manifest, false);

    const zipFiles = readZip(readFileSync(res.zip));
    assert.equal(zipFiles.size, res.fileCount);
    assert.ok(zipFiles.has('manifest.json'));
    assert.ok(zipFiles.has('background.js'));
    assert.ok(zipFiles.has('lib/ext.js'));
    assert.ok(zipFiles.has('icons/icon-128.png'));
    assert.equal(zipFiles.has('.amo-upload-uuid'), false);
    const zippedManifest = JSON.parse(zipFiles.get('manifest.json').toString('utf8'));
    assert.deepEqual(zippedManifest, manifest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
