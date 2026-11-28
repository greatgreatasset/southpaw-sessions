// Pure 2-way merge engine for cross-browser local sync.
// Shared by both the browser extension (extension/lib/sync.js) and the
// Native Messaging host (native/host.mjs). Zero browser or Node dependencies.

export const SYNC_FORMAT = 'southpaw-sessions-sync';
export const SYNC_VERSION = 1;

/**
 * @typedef {object} SyncDoc
 * @property {'southpaw-sessions-sync'} format
 * @property {1} version
 * @property {number} rev
 * @property {number} updatedAt
 * @property {Record<string, any>} sessions           saved sessions (including trash) keyed by id
 * @property {Record<string, number>} purgedSessions  session id -> purgedAt ms
 * @property {Record<string, any>} checks             dead-link verdicts keyed by canonical url
 * @property {Record<string, any>} tombstones         deleted-link tombstones keyed by key
 * @property {Record<string, number>} removedTombstones key -> removedAt ms
 * @property {number} tombstonesClearedAt             ms of last "Forget deleted links"
 * @property {Record<string, any>} undo               removed-links log entries keyed by uid
 * @property {Record<string, number>} erasedUndo      uid -> erasedAt ms
 */

/** @returns {SyncDoc} */
export function emptySyncDoc() {
  return {
    format: SYNC_FORMAT,
    version: SYNC_VERSION,
    rev: 0,
    updatedAt: 0,
    sessions: {},
    purgedSessions: {},
    checks: {},
    tombstones: {},
    removedTombstones: {},
    tombstonesClearedAt: 0,
    undo: {},
    erasedUndo: {},
  };
}

/** Deterministic deep-key-sorted JSON serialization for equality and tie-breaks. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** Clean a timestamp map (`Record<string, number>`). */
function cleanStampMap(raw) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    if (k && Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

/**
 * Coerce arbitrary parsed JSON into a well-formed SyncDoc.
 * @param {any} raw
 * @returns {SyncDoc}
 */
export function sanitizeSyncDoc(raw) {
  const doc = emptySyncDoc();
  if (!raw || typeof raw !== 'object') return doc;
  if (raw.format && raw.format !== SYNC_FORMAT) {
    throw new Error(`unsupported sync file format: ${raw.format}`);
  }
  if (raw.version && Number(raw.version) > SYNC_VERSION) {
    throw new Error(`sync file was written by a newer Southpaw Sessions (v${raw.version})`);
  }
  doc.rev = Math.max(0, Math.floor(Number(raw.rev) || 0));
  doc.updatedAt = Math.max(0, Number(raw.updatedAt) || 0);
  doc.purgedSessions = cleanStampMap(raw.purgedSessions);
  doc.removedTombstones = cleanStampMap(raw.removedTombstones);
  doc.tombstonesClearedAt = Math.max(0, Number(raw.tombstonesClearedAt) || 0);
  doc.erasedUndo = cleanStampMap(raw.erasedUndo);

  if (raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
    for (const [id, s] of Object.entries(raw.sessions)) {
      if (!s || typeof s !== 'object' || s.id !== id || s.kind !== 'saved' || !Array.isArray(s.windows)) continue;
      doc.sessions[id] = s;
    }
  }
  if (raw.checks && typeof raw.checks === 'object' && !Array.isArray(raw.checks)) {
    for (const [url, c] of Object.entries(raw.checks)) {
      if (!c || typeof c !== 'object' || c.url !== url || typeof c.status !== 'string') continue;
      doc.checks[url] = c;
    }
  }
  if (raw.tombstones && typeof raw.tombstones === 'object' && !Array.isArray(raw.tombstones)) {
    for (const [key, t] of Object.entries(raw.tombstones)) {
      if (!t || typeof t !== 'object' || t.key !== key || typeof t.url !== 'string') continue;
      doc.tombstones[key] = t;
    }
  }
  if (raw.undo && typeof raw.undo === 'object' && !Array.isArray(raw.undo)) {
    for (const [uid, e] of Object.entries(raw.undo)) {
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') continue;
      const { id: _localId, ...rest } = e;
      doc.undo[uid] = { ...rest, uid };
    }
  }
  return doc;
}

/** Merge two `Record<string, number>` timestamp maps keeping the max per key. */
function mergeStampMaps(a, b) {
  /** @type {Record<string, number>} */
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (!out[k] || v > out[k]) out[k] = v;
  }
  return out;
}

/** Pick deterministically between two records with a numeric timestamp getter. */
function pickNewer(a, b, stamp) {
  if (!a) return b;
  if (!b) return a;
  const sa = stamp(a);
  const sb = stamp(b);
  if (sa !== sb) return sa > sb ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

/**
 * Merge two SyncDocs deterministically (commutative, associative, idempotent).
 * Does not mutate either input.
 * @param {SyncDoc} rawA
 * @param {SyncDoc} rawB
 * @returns {SyncDoc}
 */
export function mergeSyncDocs(rawA, rawB) {
  const a = sanitizeSyncDoc(rawA);
  const b = sanitizeSyncDoc(rawB);
  const out = emptySyncDoc();

  out.rev = Math.max(a.rev, b.rev);
  out.updatedAt = Math.max(a.updatedAt, b.updatedAt);

  // 1. Saved sessions (including trash) vs permanent purges.
  out.purgedSessions = mergeStampMaps(a.purgedSessions, b.purgedSessions);
  const sessionIds = new Set([...Object.keys(a.sessions), ...Object.keys(b.sessions)]);
  for (const id of sessionIds) {
    const win = pickNewer(a.sessions[id], b.sessions[id], (s) => Number(s.updatedAt) || Number(s.createdAt) || 0);
    const purgedAt = out.purgedSessions[id] ?? 0;
    const updatedAt = Number(win.updatedAt) || Number(win.createdAt) || 0;
    if (purgedAt > 0 && purgedAt >= updatedAt) continue;
    out.sessions[id] = structuredClone(win);
  }

  // 2. Dead-link verdicts: newest checkedAt wins.
  const checkUrls = new Set([...Object.keys(a.checks), ...Object.keys(b.checks)]);
  for (const url of checkUrls) {
    out.checks[url] = structuredClone(pickNewer(a.checks[url], b.checks[url], (c) => Number(c.checkedAt) || 0));
  }

  // 3. Deleted-link tombstones vs undo removals / "Forget deleted links" / detail stripping.
  out.tombstonesClearedAt = Math.max(a.tombstonesClearedAt, b.tombstonesClearedAt);
  out.removedTombstones = mergeStampMaps(a.removedTombstones, b.removedTombstones);
  const tombKeys = new Set([...Object.keys(a.tombstones), ...Object.keys(b.tombstones)]);
  for (const key of tombKeys) {
    const ta = a.tombstones[key];
    const tb = b.tombstones[key];
    const win = structuredClone(pickNewer(ta, tb, (t) => Number(t.createdAt) || 0));
    const createdAt = Number(win.createdAt) || 0;
    const removedAt = Math.max(out.tombstonesClearedAt, out.removedTombstones[key] ?? 0);
    if (removedAt > 0 && removedAt >= createdAt) continue;
    // Propagate detail stripping (forgetRemovals) or fill in missing title from the other side.
    const strippedAt = Math.max(Number(ta?.strippedAt) || 0, Number(tb?.strippedAt) || 0);
    if (strippedAt > 0 && strippedAt >= createdAt) {
      delete win.title;
      delete win.original;
      win.strippedAt = strippedAt;
    } else if (!win.title) {
      const other = win === ta ? tb : ta;
      if (other?.title) win.title = other.title;
      if (!win.original && other?.original) win.original = other.original;
    }
    out.tombstones[key] = win;
  }

  // 4. Removed-links archive (undo log) vs erased/undone entries.
  out.erasedUndo = mergeStampMaps(a.erasedUndo, b.erasedUndo);
  const undoUids = new Set([...Object.keys(a.undo), ...Object.keys(b.undo)]);
  for (const uid of undoUids) {
    if (out.erasedUndo[uid]) continue;
    out.undo[uid] = structuredClone(pickNewer(a.undo[uid], b.undo[uid], (e) => Number(e.at) || 0));
  }

  return out;
}

/**
 * Canonical content representation (ignoring `rev` and top-level `updatedAt`)
 * so we can detect whether a merge actually changed anything.
 * @param {SyncDoc} doc
 */
export function syncContentSignature(doc) {
  const d = sanitizeSyncDoc(doc);
  return stableStringify({
    sessions: d.sessions,
    purgedSessions: d.purgedSessions,
    checks: d.checks,
    tombstones: d.tombstones,
    removedTombstones: d.removedTombstones,
    tombstonesClearedAt: d.tombstonesClearedAt,
    undo: d.undo,
    erasedUndo: d.erasedUndo,
  });
}

/**
 * True when two SyncDocs hold the exact same library state.
 * @param {SyncDoc} a
 * @param {SyncDoc} b
 */
export function syncContentEqual(a, b) {
  return syncContentSignature(a) === syncContentSignature(b);
}

/** Summary counts for status display and logging. @param {SyncDoc} doc */
export function syncCounts(doc) {
  const sessions = Object.values(doc.sessions ?? {});
  const active = sessions.filter((s) => !s.deletedAt);
  return {
    sessions: active.length,
    trashed: sessions.length - active.length,
    checks: Object.keys(doc.checks ?? {}).length,
    tombstones: Object.keys(doc.tombstones ?? {}).length,
    undo: Object.keys(doc.undo ?? {}).length,
  };
}
