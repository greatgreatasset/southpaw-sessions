// Real cross-browser end-to-end sync test:
// Drives BOTH headless Firefox AND headless Chrome talking through the real
// installed Native Messaging host (southpaw_sessions_sync) against a throwaway
// sync file (SOUTHPAW_SYNC_FILE). Neither your real browser profiles nor your
// real %LOCALAPPDATA%\SouthpawSessions\sync.json are touched.
//
//   npm run e2e:sync
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { By } from 'selenium-webdriver';
import { installHost } from '../../native/install.mjs';
import { CHROMIUM_EXTENSION_ID } from '../../tools/build-chromium.mjs';
import {
  BASE as FIREFOX_BASE,
  buildAddon,
  buildChromiumAddon,
  cleanup,
  inPage,
  launch,
  launchChromium,
  makeTempDir,
  until,
} from './harness.mjs';

const tmp = makeTempDir('southpaw-sync-e2e-');
const syncFile = join(tmp, 'sync.json');
// Child browser processes (and the Native Messaging hosts they spawn) inherit this.
process.env.SOUTHPAW_SYNC_FILE = syncFile;

const results = [];
let fxDriver;
let crDriver;
let crBase = '';

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}${note ? ` — ${note}` : ''} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${String(e?.message ?? e).split('\n').join('\n        ')}`);
  }
}

const getSaved = (driver) => inPage(driver, `
  const db = await import(browser.runtime.getURL('lib/db.js'));
  const metas = await db.listMeta();
  const data = await db.getAllData();
  return metas.filter((m) => m.kind === 'saved').map((m) => ({
    id: m.id, name: m.name, deletedAt: m.deletedAt ?? null,
    urls: (data.get(m.id) ?? []).flatMap((w) => w.tabs.map((t) => t.url)),
  }));
`);

async function enableSyncInSettings(driver, base) {
  await driver.get(`${base}/pages/manager.html`);
  await until(async () => (await driver.findElements(By.css('#btn-settings'))).length > 0, { what: 'manager settings button' });
  await driver.findElement(By.css('#btn-settings')).click();
  await until(async () => (await driver.findElements(By.css('dialog .settings'))).length > 0, { what: 'settings dialog' });
  const box = await driver.findElement(By.xpath("//dialog//label[contains(., 'Sync library across browsers')]//input[@type='checkbox']"));
  await box.click();
  await until(async () => (await inPage(driver, `
    const s = await import(browser.runtime.getURL('lib/settings.js'));
    return (await s.getSettings()).syncEnabled;
  `)) === true, { what: 'syncEnabled saved' });
  await driver.findElement(By.css('dialog .dialog-actions .btn.primary')).click();
}

try {
  // Ensure the Native Messaging host is registered for Firefox + Chromium.
  installHost();
  const fxAddon = buildAddon();
  const crAddonDir = buildChromiumAddon();
  console.log(`Firefox <-> Chrome sync e2e (temp sync file ${syncFile})`);

  fxDriver = await launch({ addon: fxAddon, profileDir: join(tmp, 'fx-prof'), downloadDir: join(tmp, 'fx-dl') });
  const cr = await launchChromium({ addonDir: crAddonDir, profileDir: join(tmp, 'cr-prof'), downloadDir: join(tmp, 'cr-dl'), browser: 'chromium' });
  crDriver = cr.driver;
  crBase = cr.base;

  await step('Chromium extension keeps its pinned deterministic ID', async () => {
    assert.equal(cr.extId, CHROMIUM_EXTENSION_ID);
    return cr.extId;
  });

  await step('enable sync via Settings in Firefox and Chrome', async () => {
    await enableSyncInSettings(fxDriver, FIREFOX_BASE);
    await enableSyncInSettings(crDriver, crBase);
    await until(() => existsSync(syncFile), { what: 'sync.json created on disk' });
  });

  await step('session saved in Firefox appears automatically when opening Chrome popup', async () => {
    await inPage(fxDriver, `
      const s = await import(browser.runtime.getURL('lib/sessions.js'));
      const db = await import(browser.runtime.getURL('lib/db.js'));
      await s.createSession({
        name: 'Saved in Firefox',
        windows: [{ tabs: [
          { url: 'https://example.com/fx-1', title: 'FX One' },
          { url: 'https://example.com/fx-2', title: 'FX Two' },
        ] }],
      });
      await db.putSession({
        id: 'auto:current', kind: 'current', name: 'Current browser session',
        windows: [{ tabs: [{ url: 'https://example.com/fx-live-only', title: 'FX Live' }] }],
      });
    `);
    // Wait for Firefox's debounced auto-push (400 ms) to finish writing rev > 1.
    await until(async () => {
      const st = await inPage(fxDriver, 'return (await browser.storage.local.get("syncState")).syncState ?? null;');
      return st?.counts?.sessions === 1;
    }, { what: 'Firefox auto-push' });

    // Open Chrome's toolbar popup — it automatically pulls from the host on open.
    await crDriver.get(`${crBase}/popup/popup.html`);
    await until(async () => {
      const rows = await crDriver.findElements(By.css('#sessions .row .name'));
      for (const r of rows) if ((await r.getText()) === 'Saved in Firefox') return true;
      return false;
    }, { what: 'Firefox session to appear in Chrome popup' });

    const crSaved = await getSaved(crDriver);
    assert.equal(crSaved.length, 1);
    assert.deepEqual(crSaved[0].urls, ['https://example.com/fx-1', 'https://example.com/fx-2']);
    // Firefox's live autosave must not leak into Chrome.
    const crLive = await inPage(crDriver, `
      const db = await import(browser.runtime.getURL('lib/db.js'));
      return db.getSession('auto:current');
    `);
    const crLiveUrls = crLive ? crLive.windows.flatMap((w) => w.tabs.map((t) => t.url)) : [];
    assert.ok(!crLiveUrls.includes('https://example.com/fx-live-only'), 'autosave stayed per-browser');
  });

  await step('edits and new sessions in Chrome sync back to Firefox automatically', async () => {
    await inPage(crDriver, `
      const s = await import(browser.runtime.getURL('lib/sessions.js'));
      const db = await import(browser.runtime.getURL('lib/db.js'));
      const [fx] = (await db.listMeta()).filter((m) => m.kind === 'saved');
      await s.renameSession(fx.id, 'Renamed in Chrome');
      const full = await db.getSession(fx.id);
      await s.removeTabs([{ sessionId: fx.id, t: full.windows[0].tabs[1].t }], { tombstone: 'global' });
      await s.createSession({
        name: 'Saved in Chrome',
        windows: [{ tabs: [{ url: 'https://example.com/cr-1', title: 'CR One' }] }],
      });
    `);
    await until(async () => {
      const st = await inPage(crDriver, 'return (await browser.storage.local.get("syncState")).syncState ?? null;');
      return st?.counts?.sessions === 2 && st?.counts?.tombstones === 1;
    }, { what: 'Chrome auto-push' });

    // Open Firefox's popup — it pulls Chrome's changes automatically.
    await fxDriver.get(`${FIREFOX_BASE}/popup/popup.html`);
    await until(async () => {
      const rows = await fxDriver.findElements(By.css('#sessions .row .name'));
      const names = [];
      for (const r of rows) names.push(await r.getText());
      return names.includes('Saved in Chrome') && names.includes('Renamed in Chrome');
    }, { what: 'Chrome changes to appear in Firefox popup' });

    const fxSaved = await getSaved(fxDriver);
    const renamed = fxSaved.find((x) => x.name === 'Renamed in Chrome');
    assert.deepEqual(renamed.urls, ['https://example.com/fx-1']);
    const fxUndoCount = await inPage(fxDriver, `
      const db = await import(browser.runtime.getURL('lib/db.js'));
      return (await db.listUndo()).length;
    `);
    assert.equal(fxUndoCount, 1, 'removed-links log synced to Firefox');
  });

  await step('purging a session in Firefox removes it from Chrome (no resurrection)', async () => {
    await inPage(fxDriver, `
      const s = await import(browser.runtime.getURL('lib/sessions.js'));
      const db = await import(browser.runtime.getURL('lib/db.js'));
      const target = (await db.listMeta()).find((m) => m.name === 'Saved in Chrome');
      await s.purgeSessions([target.id]);
    `);
    await until(async () => {
      const st = await inPage(fxDriver, 'return (await browser.storage.local.get("syncState")).syncState ?? null;');
      return st?.counts?.sessions === 1;
    }, { what: 'Firefox purge push' });

    await crDriver.get(`${crBase}/popup/popup.html`);
    await until(async () => {
      const list = await getSaved(crDriver);
      return list.length === 1 && list[0].name === 'Renamed in Chrome';
    }, { what: 'Chrome to reflect purge' });
  });
} catch (e) {
  results.push({ name: 'harness', ok: false });
  console.log(`  FAIL  harness\n        ${e?.stack ?? e}`);
} finally {
  await fxDriver?.quit().catch(() => {});
  await crDriver?.quit().catch(() => {});
  cleanup(tmp);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
