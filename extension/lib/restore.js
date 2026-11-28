// Open saved tabs back into the browser. Runs in the background script — the
// popup that asked for it closes the moment a new window takes focus.
import { blockedPageUrl, lazyPageUrl } from './capture.js';
import { ext, isFirefox } from './ext.js';
import { isOpenableUrl } from './url.js';

/** @typedef {import('./model.js').Win} Win */
/** @typedef {import('./model.js').Tab} Tab */

/**
 * `about:reader?url=<encoded>` -> the article URL (opened in reader mode on Firefox).
 * @param {string} url
 */
function readerTarget(url) {
  if (!/^about:reader\?/i.test(url)) return null;
  try {
    return new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('url');
  } catch {
    return null;
  }
}

/**
 * Create one tab. Tries the cheapest form first (unloaded), then falls back:
 * loaded tab -> placeholder page for addresses the browser refuses to open.
 * @param {Tab | {url: string, title?: string, pinned?: boolean}} tab
 * @param {{windowId: number, lazy: boolean, index?: number}} opts
 * @returns {Promise<{live: browser.tabs.Tab, lazyPlaceholder: boolean} | null>}
 */
async function createTab(tab, { windowId, lazy, index }) {
  /** @type {browser.tabs._CreateCreateProperties} */
  const base = { windowId, active: false };
  if (index != null) base.index = index;
  if (tab.pinned) base.pinned = true;

  const reader = readerTarget(tab.url);
  const url = reader ?? tab.url;
  const chromium = !isFirefox;
  /** @type {{props: browser.tabs._CreateCreateProperties, lazyPlaceholder: boolean}[]} */
  const attempts = [];

  if (isOpenableUrl(url, { chromium }) && url !== 'about:blank') {
    if (lazy && !tab.pinned && !reader && /^https?:/i.test(url)) {
      if (isFirefox) {
        // Firefox creates unloaded tabs directly with a saved title.
        attempts.push({ props: { ...base, url, discarded: true, title: tab.title || url }, lazyPlaceholder: false });
      } else {
        // Chromium rejects `discarded` / `title` on tabs.create and wipes URLs
        // discarded before commit, so use a lightweight local placeholder that
        // sets the saved title, is then discarded to zero RAM, and redirects on visit.
        attempts.push({ props: { ...base, url: lazyPageUrl(url, tab.title) }, lazyPlaceholder: true });
      }
    }
    if (reader && isFirefox) {
      attempts.push({ props: { ...base, url, openInReaderMode: true }, lazyPlaceholder: false });
    }
    attempts.push({ props: { ...base, url }, lazyPlaceholder: false });
  } else if (url === 'about:blank') {
    attempts.push({ props: { ...base, url }, lazyPlaceholder: false });
  }
  attempts.push({ props: { ...base, url: blockedPageUrl(tab.url, tab.title) }, lazyPlaceholder: false });

  for (const { props, lazyPlaceholder } of attempts) {
    try {
      const live = await ext.tabs.create(props);
      return { live, lazyPlaceholder };
    } catch {
      // Try the next, more conservative form.
    }
  }
  return null;
}

/** Recreate tab groups in a window (no-op where the API is missing). */
async function restoreGroups(windowId, win, created) {
  if (!win.groups?.length || typeof ext.tabs.group !== 'function') return;
  for (const g of win.groups) {
    const tabIds = created.filter((c) => c.saved.g === g.k && !c.saved.pinned).map((c) => c.live.id);
    if (!tabIds.length) continue;
    try {
      const groupId = await ext.tabs.group({ tabIds, createProperties: { windowId } });
      /** @type {any} */
      const update = {};
      if (g.title) update.title = g.title;
      if (g.color) update.color = g.color;
      if (g.collapsed) update.collapsed = true;
      if (Object.keys(update).length) await /** @type {any} */ (ext).tabGroups?.update?.(groupId, update);
    } catch {
      // Grouping is a nicety; the tabs themselves are already open.
    }
  }
}

/**
 * Discard Chromium lazy-placeholder tabs once each has committed its title.
 * Runs after grouping because Chromium keeps tab-group membership across
 * discard (whereas discarding beforehand changes tab IDs).
 * @param {number} windowId
 * @param {number[]} tabIds
 */
async function discardLazyTabs(windowId, tabIds) {
  if (!tabIds.length || typeof ext.tabs.discard !== 'function') return;
  const lazyBase = ext.runtime.getURL('pages/lazy.html');
  const remaining = new Set(tabIds);
  const deadline = Date.now() + 5000;
  while (remaining.size && Date.now() < deadline) {
    /** @type {browser.tabs.Tab[]} */
    const tabs = await ext.tabs.query({ windowId }).catch(() => []);
    /** @type {Map<number, browser.tabs.Tab>} */
    const byId = new Map();
    for (const t of tabs) if (t.id != null) byId.set(t.id, t);
    const ready = [];
    for (const id of [...remaining]) {
      const t = byId.get(id);
      if (!t || t.discarded || t.active || (t.url && !t.url.startsWith(lazyBase))) {
        remaining.delete(id);
        continue;
      }
      if (t.status === 'complete' && t.url?.startsWith(lazyBase)) {
        remaining.delete(id);
        ready.push(id);
      }
    }
    if (ready.length) {
      await Promise.all(ready.map((id) => ext.tabs.discard(id).catch(() => {})));
    }
    if (remaining.size) await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * Open windows of saved tabs.
 *
 * mode 'new-window'     — one new browser window per saved window
 * mode 'current-window' — append everything to an existing window
 *
 * @param {Win[]} windows
 * @param {{mode?: 'new-window' | 'current-window', lazy?: boolean, windowId?: number}} [opts]
 * @returns {Promise<{opened: number, failed: number, windows: number}>}
 */
export async function openWindows(windows, { mode = 'new-window', lazy = true, windowId } = {}) {
  const wins = (windows ?? []).filter((w) => w.tabs?.length);
  let opened = 0;
  let failed = 0;
  let windowCount = 0;

  if (mode === 'current-window') {
    const targetId = windowId ?? (await ext.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    for (const win of wins) {
      const created = [];
      const lazyIds = [];
      for (const saved of win.tabs) {
        const res = await createTab(saved, { windowId: targetId, lazy });
        if (res) {
          created.push({ saved, live: res.live });
          if (res.lazyPlaceholder) lazyIds.push(res.live.id);
        } else {
          failed++;
        }
      }
      opened += created.length;
      await restoreGroups(targetId, win, created);
      await discardLazyTabs(targetId, lazyIds);
    }
    return { opened, failed, windows: 0 };
  }

  for (const win of wins) {
    // The new window starts with one blank tab; it is removed once the real
    // tabs exist (a window may never be left with zero tabs).
    const liveWin = await ext.windows.create({});
    const blankIds = (liveWin.tabs ?? []).map((t) => t.id);
    // On Chromium, load the one tab that will be shown immediately without a
    // lazy-placeholder hop; all other non-pinned tabs stay lazy + discarded.
    const eagerIdx = !isFirefox ? Math.max(0, win.tabs.findIndex((t) => !t.pinned)) : -1;
    const created = [];
    const lazyIds = [];
    for (let i = 0; i < win.tabs.length; i++) {
      const saved = win.tabs[i];
      const res = await createTab(saved, { windowId: liveWin.id, lazy: lazy && i !== eagerIdx });
      if (res) {
        created.push({ saved, live: res.live });
        if (res.lazyPlaceholder) lazyIds.push(res.live.id);
      } else {
        failed++;
      }
    }
    if (!created.length) continue; // keep the blank tab; nothing could be opened
    windowCount++;
    opened += created.length;

    // Show the first tab (this is what loads it), then drop the blank one.
    const first = created.find((c) => !c.saved.pinned) ?? created[0];
    try {
      await ext.tabs.update(first.live.id, { active: true });
      if (blankIds.length) await ext.tabs.remove(blankIds);
    } catch {
      // The user may already be interacting with the window.
    }
    await restoreGroups(liveWin.id, win, created);
    await discardLazyTabs(liveWin.id, lazyIds);
  }
  return { opened, failed, windows: windowCount };
}

/**
 * Open a loose list of links.
 * @param {{url: string, title?: string, pinned?: boolean}[]} tabs
 * @param {{mode?: 'new-window' | 'current-window', lazy?: boolean, windowId?: number}} [opts]
 */
export function openLinks(tabs, opts) {
  return openWindows([{ tabs: /** @type {any} */ (tabs) }], opts);
}
