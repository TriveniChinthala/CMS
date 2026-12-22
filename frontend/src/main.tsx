import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
// Roadmap #68 — imported for its side effect, and BEFORE App, so i18next is
// initialised by the time the first component renders. See i18n/index.ts.
import "./i18n";
import { registerServiceWorker } from "./lib/pwa";

// A dropdown that opens inside a dialog can make the browser report "ResizeObserver loop completed with undelivered
// notifications": a harmless notice (nothing is broken and it is not logged), but it arrives as an error event with no
// Error object, which the dev error overlay shows as "(unknown runtime error)". Swallow just that notice, in the capture
// phase so it runs before the overlay's own listener.
window.addEventListener(
  "error",
  (event) => {
    if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) event.stopImmediatePropagation();
  },
  true,
);

createRoot(document.getElementById("root")!).render(<App />);

// Roadmap #17 — PWA installability + offline shell. Registered AFTER the first
// render and never awaited: the service worker is an enhancement, and the app
// must not wait on (or fail because of) it. It is a no-op in dev builds and in
// browsers that cannot register one — see lib/pwa.ts.
void registerServiceWorker();
