/**
 * Whether this window is a pop-out (one conversation, or the composer). They
 * are entry points of their own: the app's pages, settings included, are not
 * in them.
 */
export function isPopOutWindow(): boolean {
  const params = new URLSearchParams(window.location.search);
  return params.has("compose") || (params.has("thread") && params.has("account"));
}
