// Lightweight placeholder for lazy-restored tabs on Chromium.
// Runs synchronously in <head> so the saved title commits immediately before
// the tab is discarded; when the user later visits the tab it replaces itself
// with the real URL (no extra history entry).
(() => {
  const params = new URLSearchParams(location.search);
  const url = params.get('u') ?? '';
  const title = params.get('t') || url;
  if (title) document.title = title;
  if (!/^https?:/i.test(url)) return;

  let navigated = false;
  const load = () => {
    if (navigated || document.visibilityState !== 'visible') return;
    navigated = true;
    location.replace(url);
  };

  if (document.visibilityState === 'visible') {
    load();
  } else {
    document.addEventListener('visibilitychange', load);
    window.addEventListener('focus', load);
  }
})();
