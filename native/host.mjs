#!/usr/bin/env node
// Native Messaging host for Southpaw Sessions local cross-browser sync.
// Spawned on demand by Firefox or Chromium over stdin/stdout (4-byte LE
// length-prefixed JSON), merges into a single atomic local JSON file, and exits
// as soon as the browser disconnects the port.
//
// IMPORTANT: stdout is reserved strictly for Native Messaging binary frames.
// Never call console.log() here; write diagnostics only to process.stderr.
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SYNC_VERSION,
  emptySyncDoc,
  mergeSyncDocs,
  sanitizeSyncDoc,
  syncContentEqual,
  syncCounts,
} from '../extension/lib/sync-merge.js';

const CHUNK_CHARS = 256 * 1024;
const LOCK_STALE_MS = 15000;
const LOCK_TIMEOUT_MS = 5000;

export function defaultSyncFile() {
  if (process.env.SOUTHPAW_SYNC_FILE) return process.env.SOUTHPAW_SYNC_FILE;
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'SouthpawSessions', 'sync.json');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'SouthpawSessions', 'sync.json');
  }
  const base = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'SouthpawSessions', 'sync.json');
}

const syncFile = defaultSyncFile();
const revFile = `${syncFile}.rev`;
const lockFile = `${syncFile}.lock`;

function ensureDir() {
  mkdirSync(dirname(syncFile), { recursive: true });
}

function writeAtomic(target, content) {
  ensureDir();
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
}

/** Fast revision check without parsing a large sync.json file. */
function readStat() {
  if (!existsSync(syncFile)) return { exists: false, rev: 0, updatedAt: 0 };
  if (existsSync(revFile)) {
    try {
      const meta = JSON.parse(readFileSync(revFile, 'utf8'));
      if (Number.isFinite(meta?.rev)) {
        return { exists: true, rev: meta.rev, updatedAt: meta.updatedAt || 0 };
      }
    } catch {
      // Fall through to reading syncFile.
    }
  }
  try {
    const doc = sanitizeSyncDoc(JSON.parse(readFileSync(syncFile, 'utf8')));
    return { exists: true, rev: doc.rev, updatedAt: doc.updatedAt };
  } catch {
    return { exists: true, rev: 0, updatedAt: 0 };
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Acquire a short-lived advisory lockfile around read-merge-write. */
function withLock(fn) {
  ensureDir();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = null;
  for (;;) {
    try {
      fd = openSync(lockFile, 'wx');
      break;
    } catch (e) {
      if (/** @type {any} */ (e)?.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - statSync(lockFile).mtimeMs;
        if (age > LOCK_STALE_MS) {
          unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for another browser sync to finish.');
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (fd != null) closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(lockFile);
    } catch {
      // ignore
    }
  }
}

function readDiskDoc() {
  if (!existsSync(syncFile)) return { exists: false, doc: emptySyncDoc() };
  const raw = readFileSync(syncFile, 'utf8');
  return { exists: true, doc: sanitizeSyncDoc(JSON.parse(raw)) };
}

function handleSync(incomingRaw) {
  const incoming = sanitizeSyncDoc(incomingRaw);
  return withLock(() => {
    const { exists, doc: disk } = readDiskDoc();
    const merged = mergeSyncDocs(disk, incoming);
    const wrote = !exists || !syncContentEqual(disk, merged);
    if (wrote) {
      merged.rev = (disk.rev || 0) + 1;
      merged.updatedAt = Date.now();
      writeAtomic(syncFile, JSON.stringify(merged));
      writeAtomic(revFile, JSON.stringify({ rev: merged.rev, updatedAt: merged.updatedAt }));
    } else {
      merged.rev = disk.rev || 0;
      merged.updatedAt = disk.updatedAt || 0;
      if (!existsSync(revFile)) {
        writeAtomic(revFile, JSON.stringify({ rev: merged.rev, updatedAt: merged.updatedAt }));
      }
    }
    const unchanged = syncContentEqual(incoming, merged);
    return { merged, rev: merged.rev, wrote, unchanged, counts: syncCounts(merged) };
  });
}

// ---- Native Messaging stdio framing -----------------------------------------

function sendMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(head);
  process.stdout.write(body);
}

/** @type {string[] | null} */
let incomingChunks = null;

function dispatch(msg) {
  try {
    if (!msg || typeof msg !== 'object') {
      sendMessage({ op: 'result', ok: false, error: 'Malformed message.' });
      return;
    }
    if (msg.op === 'ping' || msg.op === 'stat') {
      const st = readStat();
      sendMessage({ op: 'result', ok: true, version: SYNC_VERSION, file: syncFile, ...st });
      return;
    }
    if (msg.op === 'sync-begin') {
      incomingChunks = new Array(Math.max(0, Number(msg.total) || 0));
      return;
    }
    if (msg.op === 'chunk') {
      if (!incomingChunks) {
        sendMessage({ op: 'result', ok: false, error: 'Unexpected chunk before sync-begin.' });
        return;
      }
      incomingChunks[msg.seq] = msg.data;
      return;
    }
    if (msg.op === 'sync-end') {
      if (!incomingChunks) {
        sendMessage({ op: 'result', ok: false, error: 'Unexpected sync-end before sync-begin.' });
        return;
      }
      const raw = incomingChunks.join('');
      incomingChunks = null;
      const res = handleSync(JSON.parse(raw));
      if (res.unchanged) {
        sendMessage({
          op: 'result',
          ok: true,
          file: syncFile,
          rev: res.rev,
          wrote: res.wrote,
          unchanged: true,
          counts: res.counts,
        });
      } else {
        const outStr = JSON.stringify(res.merged);
        const total = Math.max(1, Math.ceil(outStr.length / CHUNK_CHARS));
        for (let seq = 0; seq < total; seq++) {
          sendMessage({ op: 'chunk', seq, total, data: outStr.slice(seq * CHUNK_CHARS, (seq + 1) * CHUNK_CHARS) });
        }
        sendMessage({
          op: 'result',
          ok: true,
          file: syncFile,
          rev: res.rev,
          wrote: res.wrote,
          unchanged: false,
          chunked: true,
          counts: res.counts,
        });
      }
      return;
    }
    sendMessage({ op: 'result', ok: false, error: `Unknown op: ${msg.op}` });
  } catch (e) {
    const error = String(/** @type {any} */ (e)?.message ?? e);
    process.stderr.write(`[southpaw-sync] ${error}\n`);
    sendMessage({ op: 'result', ok: false, error });
  }
}

let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const len = buffer.readUInt32LE(0);
    if (buffer.length < 4 + len) break;
    const payload = buffer.subarray(4, 4 + len).toString('utf8');
    buffer = buffer.subarray(4 + len);
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch (e) {
      sendMessage({ op: 'result', ok: false, error: `Invalid JSON: ${/** @type {any} */ (e)?.message ?? e}` });
      continue;
    }
    dispatch(parsed);
  }
});

process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
