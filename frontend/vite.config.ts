import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import fs from "fs";
import runtimeErrorOverlay from "@replit/vite-plugin-runtime-error-modal";

// Vite does not inject `.env` into process.env before this file is evaluated.
// loadEnv(..., "") loads all keys (not only VITE_*) from frontend/.env.
const envDir = import.meta.dirname;
const fileEnv = loadEnv(process.env.NODE_ENV ?? "development", envDir, "");
const env = { ...fileEnv, ...process.env };

const rawPort = env.PORT;

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided. Set it in frontend/.env",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const basePath = env.BASE_PATH;

if (!basePath) {
  throw new Error(
    "BASE_PATH environment variable is required but was not provided. Set it in frontend/.env",
  );
}

const apiTarget = env.VITE_API_TARGET ?? "http://127.0.0.1:3000";

// The version label's offline fallback (lib/brand.ts APP_VERSION) comes from
// the same place the backend's deploy version does (services/appVersion.ts
// resolveDeployVersion): APP_VERSION, else the repo-root VERSION file — so it
// cannot drift from the server's label (tracker L2).
function deployVersion(): string {
  let raw = env.APP_VERSION ?? "";
  if (!raw) {
    try { raw = fs.readFileSync(path.resolve(import.meta.dirname, "..", "VERSION"), "utf8").split(/\r?\n/)[0] ?? ""; } catch { raw = ""; }
  }
  raw = raw.trim().replace(/^v/i, "");
  return raw ? `v${raw}` : "";
}

/** Ensure JS/HTML responses declare UTF-8 so multi-byte punctuation isn't misread. */
function utf8CharsetPlugin() {
  return {
    name: "utf8-charset",
    configureServer(server: { middlewares: { use: (fn: (...args: never[]) => void) => void } }) {
      server.middlewares.use((req: unknown, res: any, next: () => void) => {
        const orig = res.setHeader.bind(res);
        res.setHeader = (name: string, value: unknown) => {
          if (
            String(name).toLowerCase() === "content-type" &&
            typeof value === "string" &&
            !/charset=/i.test(value) &&
            /^(text\/(html|javascript|css)|application\/javascript)/i.test(value)
          ) {
            value = `${value}; charset=utf-8`;
          }
          return orig(name, value);
        };
        next();
      });
    },
  };
}

/**
 * Dev only: browser extensions (MetaMask's inpage.js, password managers, ...) inject scripts into every page and
 * sometimes throw from them ("Failed to connect to MetaMask"). Those errors are not ours, but the runtime-error
 * overlay shows them full-screen over the app. This classic script runs before the overlay's module script, so its
 * capture-phase listeners fire first and stop extension-origin errors from ever reaching the overlay.
 */
function ignoreExtensionErrorsPlugin() {
  const script = `(() => {
  const EXT = /(chrome|moz|safari-web)-extension:\\/\\//i;
  const fromExtension = (e) => {
    if (e && typeof e.filename === "string" && EXT.test(e.filename)) return true;
    const err = e && (e.error || e.reason);
    const stack = err && typeof err.stack === "string" ? err.stack : "";
    return EXT.test(stack);
  };
  const swallow = (e) => { if (fromExtension(e)) { e.stopImmediatePropagation(); e.preventDefault(); } };
  window.addEventListener("error", swallow, true);
  window.addEventListener("unhandledrejection", swallow, true);
})();`;
  return {
    name: "ignore-extension-errors",
    apply: "serve" as const,
    transformIndexHtml() {
      return [{ tag: "script", children: script, injectTo: "head-prepend" as const }];
    },
  };
}

export default defineConfig({
  base: basePath,
  define: {
    __APP_VERSION__: JSON.stringify(deployVersion()),
  },
  plugins: [
    utf8CharsetPlugin(),
    ignoreExtensionErrorsPlugin(),
    react(),
    tailwindcss(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== "production" &&
    process.env.REPL_ID !== undefined
      ? [
          await import("@replit/vite-plugin-cartographer").then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, ".."),
            }),
          ),
          await import("@replit/vite-plugin-dev-banner").then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@assets": path.resolve(import.meta.dirname, "..", "..", "attached_assets"),
    },
    dedupe: ["react", "react-dom"],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    port,
    strictPort: true,
    host: "0.0.0.0",
    allowedHosts: true,
    fs: {
      strict: true,
    },
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        secure: false,
        xfwd: true,
      },
      // DAM public CDN delivery (routes/dam/public.ts) lives outside /api; without
      // this entry a copied /cdn URL opens the SPA instead of the image in dev.
      "/cdn": {
        target: apiTarget,
        changeOrigin: true,
        secure: false,
        xfwd: true,
      },
    },
  },
  preview: {
    port,
    host: "0.0.0.0",
    allowedHosts: true,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        secure: false,
        xfwd: true,
      },
      "/cdn": {
        target: apiTarget,
        changeOrigin: true,
        secure: false,
        xfwd: true,
      },
    },
  },
});
