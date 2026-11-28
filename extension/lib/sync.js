// Local cross-browser sync client (Native Messaging).
// Talks to `southpaw_sessions_sync` (native/host.mjs) over connectNative with
// chunked JSON framing so arbitrarily large libraries transfer safely under
// the 1 MB Native Messaging per-message limit.
import * as db from './db.js';
import { ext } from './ext.js';
import { getSettings } from './settings.js';
import { sanitizeSyncDoc } from './sync-merge.js';

export const SYNC_HOST = 'southpaw_sessions_sync';
const STATE_KEY = 'syncState';
const CHUNK_CHARS = 256 * 1024;

/**
 * @typedef {object} SyncState
 * @property {number} lastAt
 * @property {number} lastRev
 * @property {number} lastPushedAt    local `syncDirtyAt` stamp covered by last sync
 * @property {string | null} file     path of the local sync file on disk
 * @property {{sessions: number, trashed: number, checks: number, tombstones: number, undo: number} | null} counts
 * @property {string | null} lastError
 */

/** @returns {Promise<SyncState>} */
export async function getSyncState() {
  const stored = (await ext.storage.local.get(STATE_KEY))[STATE_KEY] ?? {};
  return {
    lastAt: stored.lastAt ?? 0,
    lastRev: stored.lastRev ?? 0,
    lastPushedAt: stored.lastPushedAt ?? 0,
    file: stored.file ?? null,
    counts: stored.counts ?? null,
    lastError: stored.lastError ?? null,
  };
}

async function setSyncState(state) {
  await ext.storage.local.set({ [STATE_KEY]: state });
}

/**
 * Exchange one logical request/response with the native messaging host and
 * close the port immediately so the host process exits.
 * @param {{op: 'ping' | 'stat'} | {op: 'sync', doc: import('./sync-merge.js').SyncDoc}} request
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
function callHost(request, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (typeof ext?.runtime?.connectNative !== 'function') {
      reject(new Error('Native messaging is not available in this browser.'));
      return;
    }
    /** @type {browser.runtime.Port} */
    let port;
    try {
      port = ext.runtime.connectNative(SYNC_HOST);
    } catch (e) {
      reject(new Error(String(/** @type {any} */ (e)?.message ?? e)));
      return;
    }

    let settled = false;
    /** @type {string[]} */
    const chunks = [];
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        port.disconnect();
      } catch {
        // Already disconnected.
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => finish(new Error('Sync host timed out.')), timeoutMs);

    port.onMessage.addListener((rawMsg) => {
      const msg = /** @type {any} */ (rawMsg);
      if (!msg || typeof msg !== 'object') return;
      if (msg.op === 'chunk') {
        chunks[msg.seq] = msg.data;
        return;
      }
      if (msg.op === 'result') {
        if (!msg.ok) {
          finish(new Error(msg.error || 'Sync host reported an error.'));
          return;
        }
        if (msg.chunked) {
          try {
            msg.doc = JSON.parse(chunks.join(''));
          } catch (e) {
            finish(new Error(`Invalid response from sync host: ${/** @type {any} */ (e)?.message ?? e}`));
            return;
          }
        }
        finish(null, msg);
      }
    });

    port.onDisconnect.addListener((p) => {
      const errMsg = /** @type {any} */ (p)?.error?.message
        ?? ext.runtime.lastError?.message
        ?? 'Sync host disconnected. Run install-sync.bat once to set up local sync.';
      finish(new Error(errMsg));
    });

    try {
      if (request.op === 'sync') {
        const raw = JSON.stringify(request.doc);
        const total = Math.max(1, Math.ceil(raw.length / CHUNK_CHARS));
        port.postMessage({ op: 'sync-begin', total });
        for (let seq = 0; seq < total; seq++) {
          port.postMessage({ op: 'chunk', seq, data: raw.slice(seq * CHUNK_CHARS, (seq + 1) * CHUNK_CHARS) });
        }
        port.postMessage({ op: 'sync-end' });
      } else {
        port.postMessage(request);
      }
    } catch (e) {
      finish(new Error(String(/** @type {any} */ (e)?.message ?? e)));
    }
  });
}

/** Check whether the native sync host is installed and reachable. */
export async function pingSyncHost() {
  try {
    const res = await callHost({ op: 'ping' }, 8000);
    return { ok: true, file: res.file ?? null, rev: res.rev ?? 0, exists: !!res.exists, version: res.version ?? 1 };
  } catch (e) {
    return { ok: false, error: String(/** @type {any} */ (e)?.message ?? e) };
  }
}

/** @type {Promise<any> | null} */
let running = null;

/**
 * Perform a full 2-way merge with the local sync file.
 * @param {{force?: boolean}} [opts]
 */
export function syncNow(opts = {}) {
  if (running) return running;
  running = doSync(opts).finally(() => {
    running = null;
  });
  return running;
}

async function doSync({ force = false }) {
  const settings = await getSettings();
  if (!force && !settings.syncEnabled) return { ok: false, skipped: 'disabled' };

  const prevState = await getSyncState();
  const { syncDirtyAt = 0 } = await ext.storage.local.get('syncDirtyAt');
  const now = Date.now();
  try {
    const localDoc = await db.exportSyncSnapshot();
    const res = await callHost({ op: 'sync', doc: localDoc });

    let applied = { changed: false };
    if (!res.unchanged && res.doc) {
      applied = await db.applySyncSnapshot(sanitizeSyncDoc(res.doc));
    }
    await setSyncState({
      lastAt: now,
      lastRev: res.rev ?? prevState.lastRev,
      lastPushedAt: Math.max(syncDirtyAt, prevState.lastPushedAt),
      file: res.file ?? prevState.file,
      counts: res.counts ?? prevState.counts,
      lastError: null,
    });
    return {
      ok: true,
      rev: res.rev,
      file: res.file ?? prevState.file,
      pushed: !!res.wrote,
      pulled: applied.changed,
      counts: res.counts,
    };
  } catch (e) {
    const error = String(/** @type {any} */ (e)?.message ?? e);
    await setSyncState({ ...prevState, lastError: error });
    return { ok: false, error };
  }
}

/**
 * Lightweight check on popup/manager open: sends a tiny `stat` message and only
 * runs a full merge if the shared file changed or local edits haven't been pushed.
 */
export async function syncIfChanged() {
  if (running) return running;
  const settings = await getSettings();
  if (!settings.syncEnabled) return { ok: false, skipped: 'disabled' };

  const state = await getSyncState();
  const { syncDirtyAt = 0 } = await ext.storage.local.get('syncDirtyAt');
  try {
    const stat = await callHost({ op: 'stat' }, 8000);
    const localDirty = syncDirtyAt > state.lastPushedAt;
    const remoteChanged = !stat.exists || stat.rev !== state.lastRev || stat.file !== state.file;
    if (!localDirty && !remoteChanged) {
      return { ok: true, skipped: 'up-to-date', rev: stat.rev };
    }
    return await syncNow();
  } catch (e) {
    const error = String(/** @type {any} */ (e)?.message ?? e);
    await setSyncState({ ...state, lastError: error });
    return { ok: false, error };
  }
}
