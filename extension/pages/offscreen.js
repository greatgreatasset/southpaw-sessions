// Offscreen helper for Chromium MV3: Service Workers do not have
// URL.createObjectURL, so lib/backup.js passes the serialized backup Blob here
// over a MessageChannel to obtain a blob: URL for downloads.download(), then
// revokes it once the download completes.
(() => {
  /** @type {Set<string>} */
  const active = new Set();

  navigator.serviceWorker?.addEventListener('message', (ev) => {
    const port = ev.ports?.[0];
    const msg = ev.data;
    if (!port || !msg) return;
    if (msg.cmd === 'create' && msg.blob instanceof Blob) {
      const url = URL.createObjectURL(msg.blob);
      active.add(url);
      port.postMessage({ ok: true, url });
    } else if (msg.cmd === 'revoke' && typeof msg.url === 'string') {
      URL.revokeObjectURL(msg.url);
      active.delete(msg.url);
      port.postMessage({ ok: true, remaining: active.size });
    } else {
      port.postMessage({ ok: false, error: 'unknown offscreen command' });
    }
  });
})();
