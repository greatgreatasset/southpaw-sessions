// Cross-browser WebExtension API handle.
// Firefox exposes `browser`; Chromium exposes `chrome` (newer builds also
// expose `browser`). In MV3 both return Promises for the APIs we use.

/** @type {typeof browser} */
export const ext = /** @type {any} */ (globalThis.browser ?? globalThis.chrome);

/** True in Firefox (moz-extension:), false in Chromium (chrome-extension:). */
export const isFirefox = /^moz-extension:/i.test(ext?.runtime?.getURL?.('') ?? '');
