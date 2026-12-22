/**
 * PWA plumbing — Roadmap #17.
 *
 * Service-worker registration and the Web Push subscribe/unsubscribe dance.
 * Everything here is feature-detected and every failure is non-fatal: a browser
 * without service workers, or a user who declines the notification prompt, gets
 * the ordinary app with nothing broken and nothing logged as an error.
 */

import { apiFetch, apiPost } from "@/lib/api";

/**
 * The app's root, honouring the deployment's BASE_PATH. Not `document.baseURI`: that is the address of the page
 * being shown, so on /app/documents/12 or /v/<token> "sw.js" would resolve to /app/documents/sw.js or /v/sw.js,
 * which the server answers with index.html (a "script has an unsupported MIME type" error) and the scope would be
 * that sub-path instead of the whole app.
 */
function appBase(): string {
  return new URL(import.meta.env.BASE_URL || "/", window.location.origin).href;
}

/** Where the SW lives. */
function swUrl(): string {
  return new URL("sw.js", appBase()).href;
}

function swScope(): string {
  return appBase();
}

/** The public view-only page of a document link in an email: a doctor's browser needs no service worker there. */
function isPublicViewerPage(): boolean {
  return typeof window !== "undefined" && /^\/v(\/|$)/.test(window.location.pathname);
}

export function isServiceWorkerSupported(): boolean {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator;
}

export function isPushSupported(): boolean {
  return (
    isServiceWorkerSupported() &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/**
 * Register the service worker.
 *
 * PRODUCTION ONLY. In dev, Vite serves modules unbundled and rewrites them on
 * every edit; a service worker sitting in front of that is a source of
 * confusing stale-module bugs and nothing else. `import.meta.env.PROD` is the
 * gate, so `pnpm run dev` is unaffected by this feature entirely.
 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!import.meta.env.PROD) return null;
  if (!isServiceWorkerSupported()) return null;
  if (isPublicViewerPage()) return null;
  try {
    return await navigator.serviceWorker.register(swUrl(), { scope: swScope() });
  } catch {
    // An unregisterable SW (http origin, blocked by policy, private mode) must
    // never stop the app from starting.
    return null;
  }
}

/** The VAPID public key has to reach the browser as a Uint8Array. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalised = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(normalised);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export interface PushStatus {
  /** The browser can do this at all. */
  supported: boolean;
  /** The SERVER has VAPID keys configured. Without them there is nothing to offer. */
  configured: boolean;
  /** This browser currently has an active subscription. */
  subscribed: boolean;
  permission: NotificationPermission | "unsupported";
}

export async function getPushStatus(): Promise<PushStatus> {
  if (!isPushSupported()) {
    return { supported: false, configured: false, subscribed: false, permission: "unsupported" };
  }
  let configured = false;
  try {
    const res = await apiFetch<{ configured: boolean }>("/api/push/public-key");
    configured = res.configured;
  } catch {
    configured = false;
  }
  let subscribed = false;
  try {
    const reg = await navigator.serviceWorker.getRegistration(swScope());
    subscribed = Boolean(await reg?.pushManager.getSubscription());
  } catch {
    subscribed = false;
  }
  return { supported: true, configured, subscribed, permission: Notification.permission };
}

export class PushSetupError extends Error {}

/**
 * Ask permission, subscribe with the server's VAPID key, and register the
 * result server-side.
 *
 * The browser's permission prompt IS the consent step for this feature —
 * nothing is registered until the user says yes, and declining leaves no row
 * behind. Must be called from a user gesture, or Chrome ignores the prompt.
 */
export async function enablePush(): Promise<void> {
  if (!isPushSupported()) throw new PushSetupError("This browser cannot show push notifications.");

  const { configured, publicKey } = await apiFetch<{ configured: boolean; publicKey: string | null }>(
    "/api/push/public-key",
  );
  if (!configured || !publicKey) {
    throw new PushSetupError(
      "Push notifications are not configured on this server. Ask an administrator to set the VAPID keys.",
    );
  }

  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new PushSetupError(
      permission === "denied"
        ? "Notifications are blocked for this site. Allow them in your browser settings and try again."
        : "Notification permission was not granted.",
    );
  }

  const reg =
    (await navigator.serviceWorker.getRegistration(swScope())) ??
    (await registerServiceWorker());
  if (!reg) throw new PushSetupError("The app is not installed as a service worker yet.");
  await navigator.serviceWorker.ready;

  // An existing subscription made against a DIFFERENT VAPID key can never be
  // pushed to, so replace it rather than re-registering something inert.
  const existing = await reg.pushManager.getSubscription();
  if (existing) await existing.unsubscribe().catch(() => undefined);

  const subscription = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
  });

  await apiPost("/api/push/subscribe", { subscription: subscription.toJSON() });
}

/**
 * Unsubscribe this browser.
 *
 * The server row is removed FIRST: if the browser-side unsubscribe were to fail
 * afterwards, a stale row would keep generating pushes the user asked to stop.
 * The other way round, the worst case is a row the push service reports as gone
 * on the next attempt, which sendPushToUsers prunes automatically.
 */
export async function disablePush(): Promise<void> {
  if (!isPushSupported()) return;
  const reg = await navigator.serviceWorker.getRegistration(swScope());
  const subscription = await reg?.pushManager.getSubscription();
  if (!subscription) return;

  await apiPost("/api/push/unsubscribe", { endpoint: subscription.endpoint }).catch(() => undefined);
  await subscription.unsubscribe().catch(() => undefined);
}
