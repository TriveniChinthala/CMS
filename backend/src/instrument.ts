// Sentry setup. Imported as the very first line of index.ts so it runs
// before app.ts (and thus express()) is evaluated.
//
// This is NOT full OpenTelemetry auto-instrumentation — that would need
// Sentry.init() to run before Express/http/pg are first required, which in
// this codebase is only achievable via Node's `--import` preload flag
// pointing at a SEPARATELY bundled file (see git history for that attempt).
// It doesn't work here: esbuild bundles this whole backend into one
// dist/index.mjs, so `import express from "express"` never triggers a real
// `require("express")` for import-in-the-middle to intercept, and — more
// fundamentally — confirmed by direct testing that Sentry.getClient() was
// non-null inside a separately-preloaded instrument.mjs but null by the time
// index.mjs's own request handlers ran: the two separately-bundled ESM files
// don't share Sentry's client state at all, making the split pointless.
//
// So: no auto-instrumented request/error handling, no automatic per-request
// user scope. Every capture site (see app.ts's error-handling middleware)
// passes user/tenant context explicitly via captureException's second
// argument instead of relying on Sentry.setUser() + ambient scope — this
// works reliably regardless of the instrumentation gaps above.
//
// Reads process.env directly (not src/config/env.ts, which does much more —
// zod validation, defaults, production checks — none of which this file
// needs) to keep this import minimal. It does still need `.env` loaded
// first, though: that normally happens inside config/env.ts, which is
// imported AFTER this file (see index.ts), so process.env.SENTRY_DSN would
// otherwise always read as unset here. dotenv's config() is idempotent and
// never overrides a var that's already set, so calling it again from
// config/env.ts right after is a harmless no-op.
import { config as loadDotenv } from "dotenv";
import * as Sentry from "@sentry/node";

loadDotenv();

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || "development",
    tracesSampleRate: 0.1,
    beforeSend(event) {
      // Strip PII: remove user email from breadcrumbs.
      if (event.breadcrumbs) {
        event.breadcrumbs = event.breadcrumbs.map((b) => {
          if (b.data?.email) b.data.email = "[REDACTED]";
          return b;
        });
      }
      return event;
    },
  });
}
