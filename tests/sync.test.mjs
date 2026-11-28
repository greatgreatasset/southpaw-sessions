// Unit tests for local cross-browser sync:
//  - pure 2-way merge engine (extension/lib/sync-merge.js)
//  - IndexedDB exportSyncSnapshot / applySyncSnapshot + deletion markers (db.js)
//  - Native Messaging host stdio framing, multi-chunk (>1 MB), locking (native/host.mjs)
//  - Native Messaging host manifest generation (native/install.mjs)
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as db from '../extension/lib/db.js';
import * as sessions from '../extension/lib/sessions.js';
import {
  emptySyncDoc,
  mergeSyncDocs,
  syncContentEqual,
  syncCounts,
} from '../extension/lib/sync-merge.js';
import { HOST_NAME, buildHostManifests } from '../native/install.mjs';
import { CHROMIUM_EXTENSION_ID } from '../tools/build-chromium.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOST_PATH = join(ROOT, 'native', 'host.mjs');

beforeEach(async () => {
  await db.closeDb();
  globalThis.indexedDB = new IDBFactory();
});

const mkSession = (id, name, updatedAt, urls, extra = {}) => ({
  id,
  kind: 'saved',
  name,
  createdAt: 1000,
  updatedAt,
  tabCount: urls.length,
  windowCount: 1,
  fp: `${name.toLowerCase()}|0`,
  windows: [{ tabs: urls.map((u, i) => ({ t: `t${i}`, url: u, title: `T${i}` })) }],
  ...extra,
});

test('mergeSyncDocs is commutative, idempotent, and resolves edits, purges, checks, tombstones and undo', () => {
  const a = emptySyncDoc();
  a.sessions.s1 = mkSession('s1', 'From Firefox', 2000, ['https://a.test/1']);
  a.sessions.s2 = mkSession('s2', 'Old Name', 1500, ['https://b.test/1']);
  a.sessions.s3 = mkSession('s3', 'Will Be Purged', 1200, ['https://c.test/1']);
  a.checks['https://a.test/1'] = { url: 'https://a.test/1', status: 'unknown', checkedAt: 100 };
  a.tombstones['g|https://del.test/'] = { key: 'g|https://del.test/', url: 'https://del.test/', scope: 'global', createdAt: 500, title: 'Gone' };
  a.tombstones['g|https://undone.test/'] = { key: 'g|https://undone.test/', url: 'https://undone.test/', scope: 'global', createdAt: 500 };
  a.undo.u1 = { uid: 'u1', at: 500, type: 'removeTabs', label: 'Removed 1', payload: { count: 1, sessions: [], tombstoneKeys: [] } };
  a.undo.u2 = { uid: 'u2', at: 600, type: 'removeTabs', label: 'Erased on B', payload: { count: 1, sessions: [], tombstoneKeys: [] } };

  const b = emptySyncDoc();
  b.sessions.s2 = mkSession('s2', 'Renamed on Chrome', 3000, ['https://b.test/1', 'https://b.test/2']);
  b.sessions.s4 = mkSession('s4', 'From Chrome', 2500, ['https://d.test/1']);
  b.purgedSessions.s3 = 2000;
  b.checks['https://a.test/1'] = { url: 'https://a.test/1', status: 'dead', httpCode: 404, checkedAt: 200 };
  b.removedTombstones['g|https://undone.test/'] = 800;
  b.erasedUndo.u2 = 900;

  const ab = mergeSyncDocs(a, b);
  const ba = mergeSyncDocs(b, a);
  assert.equal(syncContentEqual(ab, ba), true, 'merge is commutative');
  assert.equal(syncContentEqual(ab, mergeSyncDocs(ab, ab)), true, 'merge is idempotent');

  assert.deepEqual(Object.keys(ab.sessions).sort(), ['s1', 's2', 's4'], 's3 stays purged');
  assert.equal(ab.sessions.s2.name, 'Renamed on Chrome', 'newer updatedAt wins');
  assert.equal(ab.checks['https://a.test/1'].status, 'dead', 'newer checkedAt wins');
  assert.ok('g|https://del.test/' in ab.tombstones);
  assert.equal('g|https://undone.test/' in ab.tombstones, false, 'undone tombstone stays removed');
  assert.deepEqual(Object.keys(ab.undo), ['u1'], 'erased undo stays erased');
  assert.deepEqual(syncCounts(ab), { sessions: 3, trashed: 0, checks: 1, tombstones: 1, undo: 1 });
});

test('mergeSyncDocs handles clearTombstones, re-deletion after clear, and stripped details', () => {
  const a = emptySyncDoc();
  a.tombstones['g|https://old.test/'] = { key: 'g|https://old.test/', url: 'https://old.test/', scope: 'global', createdAt: 1000, title: 'Old' };
  a.tombstones['g|https://fresh.test/'] = { key: 'g|https://fresh.test/', url: 'https://fresh.test/', scope: 'global', createdAt: 3000, title: 'Fresh' };
  a.tombstones['g|https://strip.test/'] = { key: 'g|https://strip.test/', url: 'https://strip.test/', scope: 'global', createdAt: 3000, title: 'Secret', original: 'https://strip.test/?x=1' };

  const b = emptySyncDoc();
  b.tombstonesClearedAt = 2000;
  b.tombstones['g|https://strip.test/'] = { key: 'g|https://strip.test/', url: 'https://strip.test/', scope: 'global', createdAt: 3000, strippedAt: 3500 };

  const m = mergeSyncDocs(a, b);
  assert.equal('g|https://old.test/' in m.tombstones, false, 'cleared before 2000');
  assert.equal('g|https://fresh.test/' in m.tombstones, true, 'deleted after 2000 survives');
  assert.equal(m.tombstones['g|https://strip.test/'].title, undefined, 'detail stripping propagates');
  assert.equal(m.tombstones['g|https://strip.test/'].original, undefined);
});

test('db exportSyncSnapshot and applySyncSnapshot sync two DBs while keeping auto snapshots separate', async () => {
  // Browser A: one saved session + one local autosave snapshot + removed link + check.
  const sA = await sessions.createSession({
    name: 'Firefox Work',
    windows: [{ tabs: [{ url: 'https://one.test/', title: 'One' }, { url: 'https://two.test/', title: 'Two' }] }],
  });
  await db.putSession({
    id: 'auto:current',
    kind: 'current',
    name: 'Current browser session',
    windows: [{ tabs: [{ url: 'https://firefox-only-live.test/', title: 'Live' }] }],
  });
  const fullA = await db.getSession(sA.id);
  const removed = await sessions.removeTabs([{ sessionId: sA.id, t: fullA.windows[0].tabs[1].t }], { tombstone: 'global' });
  await db.putChecks([{ url: 'https://one.test/', status: 'alive', httpCode: 200, checkedAt: 5000 }]);
  const snapA = await db.exportSyncSnapshot();
  assert.equal('auto:current' in snapA.sessions, false, 'auto snapshots never enter sync');

  // Switch to fresh Browser B (separate IndexedDB).
  await db.closeDb();
  globalThis.indexedDB = new IDBFactory();
  await db.putSession({
    id: 'auto:current',
    kind: 'current',
    name: 'Current browser session',
    windows: [{ tabs: [{ url: 'https://chrome-only-live.test/', title: 'Chrome Live' }] }],
  });
  const sB = await sessions.createSession({
    name: 'Chrome Research',
    windows: [{ tabs: [{ url: 'https://three.test/', title: 'Three' }] }],
  });

  // Merge A -> B and apply to B.
  const snapB1 = await db.exportSyncSnapshot();
  const merged1 = mergeSyncDocs(snapA, snapB1);
  const res1 = await db.applySyncSnapshot(merged1);
  assert.equal(res1.changed, true);

  const metasB = await db.listMeta();
  assert.deepEqual(metasB.filter((m) => m.kind === 'saved').map((m) => m.name).sort(), ['Chrome Research', 'Firefox Work']);
  const liveB = await db.getSession('auto:current');
  assert.equal(liveB.windows[0].tabs[0].url, 'https://chrome-only-live.test/', 'local autosave untouched');
  assert.equal((await db.getAllChecks()).get('https://one.test/').status, 'alive');
  assert.equal((await db.listTombstones()).length, 1);
  assert.equal((await db.listUndo()).length, 1);

  // On B: put back the link removed on A, and purge Chrome Research permanently.
  const [undoEntry] = await db.listUndo();
  await sessions.undo(undoEntry.id);
  await sessions.purgeSessions([sB.id]);
  const snapB2 = await db.exportSyncSnapshot();
  assert.ok(snapB2.purgedSessions[sB.id] > 0);
  assert.ok(Object.keys(snapB2.removedTombstones).length === 1);
  assert.ok(Object.keys(snapB2.erasedUndo).length === 1);

  // Merge B's changes back against A's snapshot: link is restored, Chrome Research is purged.
  const merged2 = mergeSyncDocs(snapA, snapB2);
  assert.deepEqual(Object.keys(merged2.sessions), [sA.id]);
  assert.equal(merged2.sessions[sA.id].windows[0].tabs.length, 2, 'undone link restored');
  assert.equal(Object.keys(merged2.tombstones).length, 0);
  assert.equal(Object.keys(merged2.undo).length, 0);
  assert.ok(removed.undoId != null);
});

// ---- Native Messaging host stdio protocol tests -----------------------------

function frameMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Spawn native/host.mjs, send framed messages, and read framed responses until `result`. */
function runHost(syncFile, messages) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [HOST_PATH], {
      env: { ...process.env, SOUTHPAW_SYNC_FILE: syncFile },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let buf = Buffer.alloc(0);
    const received = [];
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
        buf = buf.subarray(4 + len);
        received.push(msg);
        if (msg.op === 'result') child.stdin.end();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`host exited ${code}: ${stderr}`));
      else resolvePromise({ received, stderr });
    });
    for (const m of messages) child.stdin.write(frameMessage(m));
  });
}

async function hostSync(syncFile, doc, chunkChars = 256 * 1024) {
  const raw = JSON.stringify(doc);
  const total = Math.max(1, Math.ceil(raw.length / chunkChars));
  const msgs = [{ op: 'sync-begin', total }];
  for (let seq = 0; seq < total; seq++) {
    msgs.push({ op: 'chunk', seq, data: raw.slice(seq * chunkChars, (seq + 1) * chunkChars) });
  }
  msgs.push({ op: 'sync-end' });
  const { received } = await runHost(syncFile, msgs);
  const result = received.at(-1);
  assert.equal(result.op, 'result');
  if (result.chunked) {
    const chunks = received.filter((m) => m.op === 'chunk').sort((a, b) => a.seq - b.seq);
    result.doc = JSON.parse(chunks.map((c) => c.data).join(''));
  }
  return result;
}

test('native host handles ping, stat, atomic merge, idempotent re-sync, and >1 MB chunking', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'southpaw-host-test-'));
  const syncFile = join(tmp, 'sync.json');
  try {
    const ping = (await runHost(syncFile, [{ op: 'ping' }])).received[0];
    assert.equal(ping.ok, true);
    assert.equal(ping.exists, false);
    assert.equal(ping.rev, 0);
    assert.equal(ping.file, syncFile);

    // Browser A pushes a large (>1.2 MB) library to verify multi-chunk framing in both directions.
    const docA = emptySyncDoc();
    const bigTabs = Array.from({ length: 15000 }, (_, i) => `https://example.test/large/item/${i}?title=long-padding-text`);
    docA.sessions.big = mkSession('big', 'Huge Library', 2000, bigTabs);
    assert.ok(JSON.stringify(docA).length > 1_200_000, 'fixture exceeds 1 MB Native Messaging limit');

    const r1 = await hostSync(syncFile, docA);
    assert.equal(r1.ok, true);
    assert.equal(r1.rev, 1);
    assert.equal(r1.wrote, true);
    assert.equal(r1.unchanged, true, 'sender already has merged content');
    assert.ok(existsSync(syncFile));
    assert.equal(existsSync(`${syncFile}.lock`), false, 'lock cleaned up');

    // Re-syncing identical content must NOT bump rev or rewrite disk.
    const r2 = await hostSync(syncFile, docA);
    assert.equal(r2.rev, 1);
    assert.equal(r2.wrote, false);
    assert.equal(r2.unchanged, true);

    // Fast stat reports rev 1 without loading the big file.
    const st = (await runHost(syncFile, [{ op: 'stat' }])).received[0];
    assert.equal(st.exists, true);
    assert.equal(st.rev, 1);

    // Browser B (empty, with one new session) syncs and receives the >1.2 MB merged doc via chunks.
    const docB = emptySyncDoc();
    docB.sessions.small = mkSession('small', 'From Chrome', 3000, ['https://chrome.test/']);
    const r3 = await hostSync(syncFile, docB);
    assert.equal(r3.ok, true);
    assert.equal(r3.rev, 2);
    assert.equal(r3.wrote, true);
    assert.equal(r3.unchanged, false);
    assert.equal(r3.chunked, true);
    assert.deepEqual(Object.keys(r3.doc.sessions).sort(), ['big', 'small']);
    assert.equal(r3.doc.sessions.big.windows[0].tabs.length, 15000);

    const onDisk = JSON.parse(readFileSync(syncFile, 'utf8'));
    assert.equal(onDisk.rev, 2);
    assert.deepEqual(Object.keys(onDisk.sessions).sort(), ['big', 'small']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildHostManifests produces valid Firefox and Chromium Native Messaging manifests', () => {
  const m = buildHostManifests({ launcherPath: 'C:\\Southpaw\\host.cmd' });
  assert.equal(m.firefox.name, HOST_NAME);
  assert.equal(m.firefox.type, 'stdio');
  assert.deepEqual(m.firefox.allowed_extensions, ['southpaw-sessions@kirk.local']);
  assert.equal('allowed_origins' in m.firefox, false);

  assert.equal(m.chromium.name, HOST_NAME);
  assert.equal(m.chromium.type, 'stdio');
  assert.deepEqual(m.chromium.allowed_origins, [`chrome-extension://${CHROMIUM_EXTENSION_ID}/`]);
  assert.equal('allowed_extensions' in m.chromium, false);
});
