const RELOAD_KEY = 'soma:asset-preload-reload-at';
const RELOAD_COOLDOWN_MS = 30_000;

export function recoverAssetPreloadError(event, browser = globalThis.window, now = Date.now()) {
  if (!browser?.location?.reload || !browser?.sessionStorage) return false;
  try {
    const lastReload = Number(browser.sessionStorage.getItem(RELOAD_KEY) || 0);
    if (now - lastReload < RELOAD_COOLDOWN_MS) return false;
    browser.sessionStorage.setItem(RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  event.preventDefault();
  browser.location.reload();
  return true;
}
