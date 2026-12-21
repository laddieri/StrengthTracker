/* global __APP_BUILD__ */
// Service worker registration and update lifecycle for the installed PWA.
//
// Standalone PWAs can stay open in memory for days without a reload. This
// module checks for updates whenever the user returns to the app, notifies the
// UI when a new build is ready, and exposes a safe "Force refresh app" helper
// that clears only Cache Storage (never localStorage or IndexedDB workout data).

export const APP_BUILD = typeof __APP_BUILD__ !== "undefined" ? __APP_BUILD__ : "dev";

const listeners = new Set();
let updateReady = false;
let registration = null;
let lastCheckAt = 0;

function markUpdateReady() {
  if (updateReady) return;
  updateReady = true;
  listeners.forEach((fn) => fn(true));
}

export function subscribeUpdateReady(fn) {
  listeners.add(fn);
  if (updateReady) fn(true);
  return () => listeners.delete(fn);
}

// Compare the running Vite entry script against the live /index.html on the
// server to catch updates even if a previous service worker delayed activation.
async function checkLiveBundleMismatch() {
  const current = document.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute("src");
  if (!current) return false; // dev server
  const res = await fetch("/index.html", { cache: "no-store" });
  if (!res.ok) throw new Error("network");
  const html = await res.text();
  const match = html.match(/src="(\/assets\/[^"]+\.js)"/);
  return !!(match && match[1] !== current);
}

function triggerCheck(force = false) {
  const now = Date.now();
  if (!force && now - lastCheckAt < 60_000) return;
  lastCheckAt = now;
  registration?.update().catch(() => {});
  checkLiveBundleMismatch().then((mismatch) => { if (mismatch) markUpdateReady(); }).catch(() => {});
}

export function registerPwaUpdates() {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) markUpdateReady();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" })
      .then((reg) => {
        registration = reg;
        if (reg.waiting && navigator.serviceWorker.controller) markUpdateReady();
        reg.addEventListener("updatefound", () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) {
              markUpdateReady();
            }
          });
        });
      })
      .catch(() => {});
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") triggerCheck(false);
  });
  window.addEventListener("online", () => triggerCheck(true));
}

// Explicit check triggered from Settings. Returns "update" | "current" | "offline".
export async function checkForUpdates() {
  lastCheckAt = Date.now();
  try {
    if (registration) {
      await registration.update();
      if (registration.waiting || registration.installing) {
        markUpdateReady();
        return "update";
      }
    }
    if (await checkLiveBundleMismatch()) {
      markUpdateReady();
      return "update";
    }
    return updateReady ? "update" : "current";
  } catch {
    return "offline";
  }
}

// Activate any waiting service worker and reload into the new build.
export function applyUpdate() {
  try { registration?.waiting?.postMessage({ type: "SKIP_WAITING" }); } catch { /* ignore */ }
  window.location.reload();
}

// Clears ONLY cached app shell / asset files (Cache Storage) and unregisters
// stale service workers, then reloads from the network. Never touches
// localStorage or IndexedDB workout data.
export async function forceRefreshApp() {
  try {
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch { /* best effort */ }
  window.location.reload();
}
