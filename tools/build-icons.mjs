#!/usr/bin/env node
// Rasterize extension/icons/icon.svg into transparent PNGs (16, 32, 48, 128 px)
// for Chromium manifests (which do not accept SVG icons).
// Uses headless Chrome via the dev dependency selenium-webdriver — run whenever
// icon.svg changes; the generated PNGs are committed in extension/icons/.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Builder, Browser } from 'selenium-webdriver';
import chrome from 'selenium-webdriver/chrome.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ICONS_DIR = join(ROOT, 'extension', 'icons');
const SIZES = [16, 32, 48, 128];

const svg = readFileSync(join(ICONS_DIR, 'icon.svg'), 'utf8');
const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;

const opts = new chrome.Options();
opts.addArguments('--headless=new', '--no-first-run');
const driver = await new Builder().forBrowser(Browser.CHROME).setChromeOptions(opts).build();

try {
  await driver.get('data:text/html,<!doctype html><html><body></body></html>');
  const pngs = await driver.executeAsyncScript(`
    const [src, sizes, done] = arguments;
    const img = new Image();
    img.onload = () => {
      const out = {};
      for (const s of sizes) {
        const c = document.createElement('canvas');
        c.width = s;
        c.height = s;
        const ctx = c.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, s, s);
        out[s] = c.toDataURL('image/png').split(',')[1];
      }
      done({ ok: true, out });
    };
    img.onerror = (e) => done({ ok: false, error: String(e) });
    img.src = src;
  `, dataUrl, SIZES);
  if (!pngs.ok) throw new Error(pngs.error);
  for (const s of SIZES) {
    const file = join(ICONS_DIR, `icon-${s}.png`);
    writeFileSync(file, Buffer.from(pngs.out[s], 'base64'));
    console.log(`wrote ${file}`);
  }
} finally {
  await driver.quit();
}
