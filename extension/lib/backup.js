// File backups of the whole library into Downloads/<folder>/.
//
// Lessons from the add-on this replaces, which wrote a full backup every time
// its background page loaded and filled a folder with thousands of identical
// files:
//   - A backup is written only when the library CHANGED since the last one.
//   - Never more often than the configured interval.
//   - One file per day (the day's file is overwritten as the day goes on),
//     and only the newest N day-files are kept. Disk use is bounded.
//   - A library that suddenly shrank is written to a separate file instead of
//     overwriting the good backup, and an empty library is never backed up.
import * as db from './db.js';
import { ext } from './ext.js';
import { SOUTHPAW_FORMAT } from './importers/index.js';
import { KIND, countTabs } from './model.js';
import { getSettings } from './settings.js';

const STATE_KEY = 'backupState';
const OFFSCREEN_PAGE = 'pages/offscreen.html';

/**
 * @typedef {object} BackupFile
 * @property {number} id        downloads id
 * @property {string} filename  path relative to Downloads
 * @property {number} at
 * @property {number} sessions
 * @property {number} tabs
 * @property {number} bytes
 */

/**
 * @typedef {object} BackupState
 * @property {number} lastAt
 * @property {number} lastChangedAt   library stamp covered by the last backup
 * @property {number} lastSessions
 * @property {number} lastTabs
 * @property {BackupFile[]} files     newest first
 * @property {string | null} lastError
 * @property {{at: number, from: number, to: number, file: string} | null} warning
 */

/** @returns {Promise<BackupState>} */
export async function getBackupState() {
  const stored = (await ext.storage.local.get(STATE_KEY))[STATE_KEY] ?? {};
  return {
    lastAt: stored.lastAt ?? 0,
    lastChangedAt: stored.lastChangedAt ?? 0,
    lastSessions: stored.lastSessions ?? 0,
    lastTabs: stored.lastTabs ?? 0,
    files: Array.isArray(stored.files) ? stored.files : [],
    lastError: stored.lastError ?? null,
    warning: stored.warning ?? null,
  };
}

async function setBackupState(state) {
  await ext.storage.local.set({ [STATE_KEY]: state });
}

export async function dismissBackupWarning() {
  const state = await getBackupState();
  state.warning = null;
  await setBackupState(state);
}

/**
 * Everything worth restoring: saved sessions (including the trash), recent
 * automatic snapshots, dead-link verdicts, deletion tombstones, the log of
 * removed links, settings. The live autosave and its checkpoints are left
 * out — they describe a browser run, not the library.
 */
export async function buildBackup() {
  const [metas, data, checks, tombstones, removed, settings] = await Promise.all([
    db.listMeta(), db.getAllData(), db.getAllChecks(), db.listTombstones(), db.listUndo(), getSettings(),
  ]);
  const sessions = metas
    .filter((m) => m.kind !== KIND.CURRENT && m.kind !== KIND.CHECKPOINT)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((m) => ({ ...m, windows: data.get(m.id) ?? [] }));
  const saved = sessions.filter((s) => s.kind === KIND.SAVED && !s.deletedAt);
  const manifest = ext.runtime.getManifest();
  return {
    format: SOUTHPAW_FORMAT,
    version: 1,
    createdAt: new Date().toISOString(),
    app: { name: manifest.name, version: manifest.version },
    counts: {
      sessions: saved.length,
      tabs: saved.reduce((n, s) => n + countTabs(s.windows), 0),
      checks: checks.size,
      tombstones: tombstones.length,
      removed: removed.length,
    },
    sessions,
    checks: [...checks.values()],
    tombstones: tombstones.map(({ key: _key, ...rest }) => rest),
    // The auto-increment `id` is local to a profile; `uid` identifies an entry.
    removed: removed.map(({ id: _id, ...rest }) => ({ ...rest, uid: db.undoUid(rest) })),
    settings,
  };
}

/**
 * @param {object} backup
 * @param {boolean} compress
 * @returns {Promise<{blob: Blob, ext: string}>}
 */
export async function serializeBackup(backup, compress) {
  const json = JSON.stringify(backup);
  if (!compress) return { blob: new Blob([json], { type: 'application/json' }), ext: 'json' };
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
  const blob = await new Response(stream).blob();
  return { blob: new Blob([blob], { type: 'application/gzip' }), ext: 'json.gz' };
}

/**
 * Ask the Chromium offscreen document to create or revoke a blob URL (Service
 * Workers lack URL.createObjectURL).
 * @param {Record<string, any>} msg
 */
async function offscreenCall(msg) {
  const offscreen = /** @type {any} */ (ext).offscreen;
  const runtime = /** @type {any} */ (ext.runtime);
  const docUrl = ext.runtime.getURL(OFFSCREEN_PAGE);
  const existing = typeof runtime.getContexts === 'function'
    ? await runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [docUrl] })
    : [];
  if (!existing.length) {
    try {
      await offscreen.createDocument({
        url: docUrl,
        reasons: ['BLOBS'],
        justification: 'Create a temporary blob URL to write a backup file via chrome.downloads.',
      });
    } catch (e) {
      // Another call created the document concurrently; proceed to look it up.
      if (!/single offscreen document/i.test(String(e))) throw e;
    }
  }
  const clients = /** @type {any} */ (globalThis).clients;
  const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  const client = all.find((c) => c.url === docUrl);
  if (!client) throw new Error('offscreen document unavailable');
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('offscreen document timed out')), 10000);
    ch.port1.onmessage = (ev) => {
      clearTimeout(timer);
      if (ev.data?.ok) resolve(ev.data);
      else reject(new Error(ev.data?.error || 'offscreen error'));
    };
    client.postMessage(msg, [ch.port2]);
  });
}

/** Encode a Blob as a data: URL (fallback when neither createObjectURL nor offscreen exists). */
async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

/**
 * Produce a downloadable URL for `blob` in both window/event-page contexts and
 * Chromium MV3 Service Workers.
 * @param {Blob} blob
 * @returns {Promise<{url: string, cleanup: () => Promise<void>}>}
 */
async function createDownloadUrl(blob) {
  if (typeof URL.createObjectURL === 'function') {
    const url = URL.createObjectURL(blob);
    return { url, cleanup: async () => { URL.revokeObjectURL(url); } };
  }
  const offscreen = /** @type {any} */ (ext).offscreen;
  if (offscreen && /** @type {any} */ (globalThis).clients) {
    try {
      const { url } = await offscreenCall({ cmd: 'create', blob });
      return {
        url,
        cleanup: async () => {
          try {
            const res = await offscreenCall({ cmd: 'revoke', url });
            if (res.remaining === 0) await offscreen.closeDocument().catch(() => {});
          } catch {
            await offscreen.closeDocument().catch(() => {});
          }
        },
      };
    } catch {
      // Fall back to a data URL if the offscreen document could not be opened.
    }
  }
  return { url: await blobToDataUrl(blob), cleanup: async () => {} };
}

const pad = (n) => String(n).padStart(2, '0');
const dayStamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Wait until a download finishes; resolves with its final size. */
async function waitForDownload(id, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [item] = await ext.downloads.search({ id });
    if (!item) throw new Error('download disappeared');
    if (item.state === 'complete') return item.fileSize ?? item.totalBytes ?? 0;
    if (item.state === 'interrupted') throw new Error(`download failed (${item.error ?? 'interrupted'})`);
    if (Date.now() > deadline) throw new Error('download timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** @type {Promise<any> | null} */
let running = null;

/**
 * Write a backup file if one is due.
 * @param {{force?: boolean}} [opts]  force: the user asked for it — ignore the
 *                                    "unchanged" and interval checks
 * @returns {Promise<{ok: true, file: BackupFile, shrunk: boolean}
 *                 | {ok: false, skipped: 'disabled' | 'unchanged' | 'too-soon' | 'empty', retryAt?: number}
 *                 | {ok: false, error: string}>}
 */
export function runBackup(opts = {}) {
  if (running) return running;
  running = doBackup(opts).finally(() => {
    running = null;
  });
  return running;
}

async function doBackup({ force = false }) {
  const settings = await getSettings();
  const state = await getBackupState();
  const { libraryChangedAt = 0 } = await ext.storage.local.get('libraryChangedAt');
  const now = Date.now();

  if (!force) {
    if (!settings.backupEnabled) return { ok: false, skipped: 'disabled' };
    if (libraryChangedAt <= state.lastChangedAt) return { ok: false, skipped: 'unchanged' };
    const retryAt = state.lastAt + settings.backupMinIntervalMin * 60000;
    if (now < retryAt) return { ok: false, skipped: 'too-soon', retryAt };
  }

  /** @type {(() => Promise<void>) | null} */
  let cleanupUrl = null;
  try {
    const backup = await buildBackup();
    const { sessions, tabs } = backup.counts;
    if (sessions === 0) return { ok: false, skipped: 'empty' };

    // Losing most of the library between two backups smells like a browser
    // malfunction, not like tidying up: keep the earlier file intact.
    const shrunk = state.lastSessions >= 10 && sessions < state.lastSessions * 0.5;
    const d = new Date(now);
    const { blob, ext: fileExt } = await serializeBackup(backup, settings.backupCompress);
    const suffix = shrunk ? `-shrunk-${pad(d.getHours())}${pad(d.getMinutes())}` : '';
    const filename = `${settings.backupFolder}/southpaw-backup-${dayStamp(d)}${suffix}.${fileExt}`;

    const dl = await createDownloadUrl(blob);
    cleanupUrl = dl.cleanup;
    const id = await ext.downloads.download({ url: dl.url, filename, conflictAction: 'overwrite', saveAs: false });
    const bytes = (await waitForDownload(id)) || blob.size;

    /** @type {BackupFile} */
    const file = { id, filename, at: now, sessions, tabs, bytes };
    // The same day's file was overwritten: drop the stale history entry.
    const replaced = state.files.filter((f) => f.filename === filename);
    for (const f of replaced) await ext.downloads.erase({ id: f.id }).catch(() => {});
    let files = [file, ...state.files.filter((f) => f.filename !== filename)];

    // Rotation: keep the newest N files, delete the rest from disk.
    for (const old of files.slice(settings.backupKeepDays)) {
      await ext.downloads.removeFile(old.id).catch(() => {});
      await ext.downloads.erase({ id: old.id }).catch(() => {});
    }
    files = files.slice(0, settings.backupKeepDays);

    await setBackupState({
      lastAt: now,
      lastChangedAt: Math.max(libraryChangedAt, state.lastChangedAt),
      lastSessions: sessions,
      lastTabs: tabs,
      files,
      lastError: null,
      warning: shrunk ? { at: now, from: state.lastSessions, to: sessions, file: filename } : state.warning,
    });
    return { ok: true, file, shrunk };
  } catch (e) {
    const error = String(/** @type {any} */ (e)?.message ?? e);
    await setBackupState({ ...state, lastError: `${new Date(now).toLocaleString()}: ${error}` });
    return { ok: false, error };
  } finally {
    if (cleanupUrl) await cleanupUrl().catch(() => {});
  }
}
