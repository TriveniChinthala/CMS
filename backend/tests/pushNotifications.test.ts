import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import webpush from "web-push";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  PushValidationError,
  buildPushPayload,
  deletePushSubscription,
  listPushSubscriptions,
  normaliseSubscription,
  resetPushConfigCache,
  savePushSubscription,
  sendPushToUsers,
} from "../src/services/pushNotifications.js";

// ---------------------------------------------------------------------------
// Web Push — Roadmap #17 (Mobile PWA).
//
// WHAT THESE TESTS DO AND DO NOT PROVE — read this before trusting them.
//
// They prove, against a real database and the real `web-push` library:
//   * subscription CRUD, including the re-subscribe-updates-in-place rule
//   * that a subscription is scoped to its user AND its tenant on every path
//   * that a firing event resolves EXACTLY the right subscriptions, and that a
//     push is actually ATTEMPTED for them (the attempt is observed by
//     intercepting webpush.sendNotification)
//   * that the payload carries no document content beyond number/title
//   * that a dead subscription (404/410) is pruned rather than retried forever
//
// They do NOT prove that a notification appears on a phone. Real end-to-end
// delivery requires a browser to create a genuine PushSubscription against
// FCM / Mozilla autopush / Apple, a real VAPID keypair, and a device to receive
// it — none of which a Node test can stand in for. That last mile needs manual
// verification in a browser, and is called out as such in the commit message.
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
});

type Db = ReturnType<typeof makeDb>;

/**
 * A VAPID keypair generated for THIS TEST RUN by the real library, so the
 * configuration path is exercised with keys of the right shape rather than
 * fixtures that might not be valid.
 */
const VAPID = webpush.generateVAPIDKeys();

/**
 * Point config.webPush at the generated pair for the duration of a test.
 *
 * config is a frozen-by-convention object built at import time from the
 * environment; mutating the nested `webPush` bag is the narrowest way to
 * exercise the configured path without re-importing the whole module graph.
 * `resetPushConfigCache()` clears isPushConfigured()'s memo so the change is
 * actually seen.
 */
async function withVapid<T>(fn: () => Promise<T>): Promise<T> {
  const { config } = await import("../src/config/env.js");
  const w = config.webPush as { publicKey: string | null; privateKey: string | null; subject: string };
  const before = { ...w };
  w.publicKey = VAPID.publicKey;
  w.privateKey = VAPID.privateKey;
  w.subject = "mailto:test@sciagen.invalid";
  resetPushConfigCache();
  try {
    return await fn();
  } finally {
    w.publicKey = before.publicKey;
    w.privateKey = before.privateKey;
    w.subject = before.subject;
    resetPushConfigCache();
  }
}

/**
 * Replace webpush.sendNotification for the duration of a call and record every
 * attempt. This is the ONLY thing stubbed in this file: the push service is on
 * the far side of the internet and there is nothing to stand a real one up
 * with. Everything on this side of it — the subscription lookup, the payload,
 * the pruning rule — is the production code path.
 */
interface Attempt { endpoint: string; body: string }
async function captureSends<T>(
  fn: (attempts: Attempt[]) => Promise<T>,
  failWith?: { statusCode: number },
): Promise<T> {
  const attempts: Attempt[] = [];
  const original = webpush.sendNotification;
  (webpush as unknown as { sendNotification: unknown }).sendNotification = async (
    sub: { endpoint: string },
    body: string,
  ) => {
    attempts.push({ endpoint: sub.endpoint, body });
    if (failWith) {
      const err = new Error(`push service said ${failWith.statusCode}`) as Error & { statusCode: number };
      err.statusCode = failWith.statusCode;
      throw err;
    }
    return { statusCode: 201, body: "", headers: {} };
  };
  try {
    return await fn(attempts);
  } finally {
    (webpush as unknown as { sendNotification: unknown }).sendNotification = original;
  }
}

interface Fixture {
  tenantId: number;
  tdb: TenantDb;
  alice: number;
  bob: number;
}

async function seed(db: Db, label: string): Promise<Fixture> {
  const rid = `${label}${Math.random().toString(36).slice(2, 8)}`;
  const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);
  const tenantId = num(
    await db.run("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [
      `Push ${rid}`,
      `push-${rid}`,
    ]),
  );
  const tdb = getTenantDb(db, tenantId);
  const user = async (name: string) =>
    num(
      await tdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
        [`${name}-${rid}@push.test`, name],
      ),
    );
  return { tenantId, tdb, alice: await user("alice"), bob: await user("bob") };
}

let endpointSeq = 0;
function browserSub(label = "dev") {
  endpointSeq++;
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${label}-${endpointSeq}`,
    keys: { p256dh: `p256dh-${label}-${endpointSeq}`, auth: `auth-${label}-${endpointSeq}` },
  };
}

// ---------------------------------------------------------------------------
describe("web push — subscription CRUD", () => {
  it("registers a device and reads it back", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "crud");
      const sub = browserSub("phone");
      const row = await savePushSubscription(fx.tdb, {
        userId: fx.alice,
        subscription: sub,
        userAgent: "Mobile Safari",
      });
      assert.equal(row.endpoint, sub.endpoint);
      assert.equal(row.keys_p256dh, sub.keys.p256dh);
      assert.equal(row.keys_auth, sub.keys.auth);
      assert.equal(row.user_agent, "Mobile Safari");

      const list = await listPushSubscriptions(fx.tdb, fx.alice);
      assert.deepEqual(list.map((s) => s.endpoint), [sub.endpoint]);
    });
  });

  it("re-subscribing from the same browser UPDATES the keys instead of adding a row", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "resub");
      const sub = browserSub("phone");
      await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: sub });

      // The browser renewed the subscription: same endpoint, rotated keys.
      const renewed = { endpoint: sub.endpoint, keys: { p256dh: "new-p256dh", auth: "new-auth" } };
      await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: renewed });

      const list = await listPushSubscriptions(fx.tdb, fx.alice);
      assert.equal(list.length, 1, "one device, one row — a duplicate would double every push");
      assert.equal(list[0]!.keys_p256dh, "new-p256dh");
      assert.equal(list[0]!.keys_auth, "new-auth");
    });
  });

  it("keeps one row per device, so a user can register several", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "multi");
      for (const label of ["phone", "laptop", "tablet"]) {
        await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: browserSub(label) });
      }
      assert.equal((await listPushSubscriptions(fx.tdb, fx.alice)).length, 3);
    });
  });

  it("removes a device; removing again reports 0", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "unsub");
      const sub = browserSub("phone");
      await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: sub });

      assert.equal(await deletePushSubscription(fx.tdb, fx.alice, sub.endpoint), 1);
      assert.equal(await deletePushSubscription(fx.tdb, fx.alice, sub.endpoint), 0);
      assert.deepEqual(await listPushSubscriptions(fx.tdb, fx.alice), []);
    });
  });

  it("refuses a malformed or non-https subscription", () => {
    for (const bad of [
      undefined,
      {},
      { endpoint: "https://x/y" },
      { endpoint: "https://x/y", keys: { p256dh: "a" } },
      { endpoint: "not a url", keys: { p256dh: "a", auth: "b" } },
      // http would put the endpoint in the clear; no real push service uses it.
      { endpoint: "http://fcm.googleapis.com/x", keys: { p256dh: "a", auth: "b" } },
    ]) {
      assert.throws(
        () => normaliseSubscription(bad),
        (e: unknown) => e instanceof PushValidationError && e.code === "invalid_subscription",
        `expected ${JSON.stringify(bad)} to be refused`,
      );
    }
    const ok = normaliseSubscription({
      endpoint: "  https://fcm.googleapis.com/fcm/send/abc  ",
      keys: { p256dh: " k ", auth: " a " },
    });
    assert.deepEqual(ok, {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      keys: { p256dh: "k", auth: "a" },
    });
  });
});

// ---------------------------------------------------------------------------
describe("web push — user and tenant isolation", () => {
  it("one user never sees, nor can delete, another user's device", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "userIso");
      const aliceSub = browserSub("alice-phone");
      const bobSub = browserSub("bob-phone");
      await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: aliceSub });
      await savePushSubscription(fx.tdb, { userId: fx.bob, subscription: bobSub });

      assert.deepEqual(
        (await listPushSubscriptions(fx.tdb, fx.alice)).map((s) => s.endpoint),
        [aliceSub.endpoint],
      );

      // Bob knows Alice's endpoint and asks for it directly.
      assert.equal(
        await deletePushSubscription(fx.tdb, fx.bob, aliceSub.endpoint),
        0,
        "knowing an endpoint must not be enough to silence someone else's phone",
      );
      assert.equal((await listPushSubscriptions(fx.tdb, fx.alice)).length, 1);
    });
  });

  it("a subscription in tenant A is invisible and untouchable from tenant B", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "tenA");
      const b = await seed(db, "tenB");
      const sub = browserSub("a-phone");
      await savePushSubscription(a.tdb, { userId: a.alice, subscription: sub });

      assert.deepEqual(await listPushSubscriptions(b.tdb, a.alice), [], "cross-tenant read sees nothing");
      assert.equal(await deletePushSubscription(b.tdb, a.alice, sub.endpoint), 0);
      assert.equal(await deletePushSubscription(b.tdb, b.alice, sub.endpoint), 0);
      assert.equal((await listPushSubscriptions(a.tdb, a.alice)).length, 1, "tenant A's row survived");
    });
  });
});

// ---------------------------------------------------------------------------
describe("web push — a firing event pushes to the right devices only", () => {
  it("attempts a push to every device of the recipients, and to nobody else", async () => {
    await withRollback(pool, async (_c, db) => {
      await withVapid(async () => {
        const fx = await seed(db, "fire");
        const alicePhone = browserSub("alice-phone");
        const aliceLaptop = browserSub("alice-laptop");
        const bobPhone = browserSub("bob-phone");
        await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: alicePhone });
        await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: aliceLaptop });
        await savePushSubscription(fx.tdb, { userId: fx.bob, subscription: bobPhone });

        await captureSends(async (attempts) => {
          const result = await sendPushToUsers({
            tenantId: fx.tenantId,
            userIds: [fx.alice],
            payload: buildPushPayload({
              eventType: "stage_transition_forward",
              documentId: 55,
              context: { document_number: "HET-2026-0001" },
            }),
            tdb: fx.tdb,
          });

          assert.deepEqual(result, { attempted: 2, sent: 2, pruned: 0, failed: 0 });
          assert.deepEqual(
            attempts.map((a) => a.endpoint).sort(),
            [alicePhone.endpoint, aliceLaptop.endpoint].sort(),
            "both of Alice's devices",
          );
          assert.equal(
            attempts.some((a) => a.endpoint === bobPhone.endpoint),
            false,
            "Bob was not a recipient and must not be pushed to",
          );
        });
      });
    });
  });

  it("an event in tenant A never pushes to a device registered in tenant B", async () => {
    await withRollback(pool, async (_c, db) => {
      await withVapid(async () => {
        const a = await seed(db, "pushIsoA");
        const b = await seed(db, "pushIsoB");
        const bSub = browserSub("b-phone");
        await savePushSubscription(b.tdb, { userId: b.alice, subscription: bSub });

        await captureSends(async (attempts) => {
          // Same numeric user id, different tenant.
          await sendPushToUsers({
            tenantId: a.tenantId,
            userIds: [b.alice],
            payload: buildPushPayload({ eventType: "approval_issued", documentId: 1, context: {} }),
            tdb: a.tdb,
          });
          assert.deepEqual(attempts, []);
        });
      });
    });
  });

  it("is a complete no-op when VAPID keys are not configured", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "unconf");
      await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: browserSub("phone") });
      resetPushConfigCache();

      await captureSends(async (attempts) => {
        const result = await sendPushToUsers({
          tenantId: fx.tenantId,
          userIds: [fx.alice],
          payload: buildPushPayload({ eventType: "approval_issued", documentId: 1, context: {} }),
          tdb: fx.tdb,
        });
        // The test env has no VAPID keys, so the feature reports itself off and
        // nothing is attempted — the same "degrade, never crash" contract the
        // Anthropic / Sentry / backup integrations have.
        assert.deepEqual(result, { attempted: 0, sent: 0, pruned: 0, failed: 0 });
        assert.deepEqual(attempts, []);
      });
    });
  });

  it("PRUNES a subscription the push service reports as gone (404/410)", async () => {
    for (const statusCode of [404, 410]) {
      await withRollback(pool, async (_c, db) => {
        await withVapid(async () => {
          const fx = await seed(db, `prune${statusCode}`);
          await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: browserSub("dead") });

          await captureSends(
            async () => {
              const result = await sendPushToUsers({
                tenantId: fx.tenantId,
                userIds: [fx.alice],
                payload: buildPushPayload({ eventType: "approval_issued", documentId: 1, context: {} }),
                tdb: fx.tdb,
              });
              assert.deepEqual(result, { attempted: 1, sent: 0, pruned: 1, failed: 0 });
            },
            { statusCode },
          );

          assert.deepEqual(
            await listPushSubscriptions(fx.tdb, fx.alice),
            [],
            "a permanently gone subscription is deleted, not retried forever",
          );
        });
      });
    }
  });

  it("KEEPS a subscription after a transient failure, and never throws", async () => {
    await withRollback(pool, async (_c, db) => {
      await withVapid(async () => {
        const fx = await seed(db, "transient");
        await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: browserSub("flaky") });

        await captureSends(
          async () => {
            // 500 from the push service is their problem, not a dead device.
            const result = await sendPushToUsers({
              tenantId: fx.tenantId,
              userIds: [fx.alice],
              payload: buildPushPayload({ eventType: "approval_issued", documentId: 1, context: {} }),
              tdb: fx.tdb,
            });
            assert.deepEqual(result, { attempted: 1, sent: 0, pruned: 0, failed: 1 });
          },
          { statusCode: 500 },
        );

        assert.equal((await listPushSubscriptions(fx.tdb, fx.alice)).length, 1);
      });
    });
  });
});

// ---------------------------------------------------------------------------
describe("web push — payload", () => {
  it("says what happened and links into the app, without carrying document content", () => {
    const p = buildPushPayload({
      eventType: "stage_transition_forward",
      documentId: 42,
      context: {
        document_number: "HET-2026-0007",
        document_title: "Heterostat Detail Aid",
        // Everything below is in the EMAIL for this event. None of it belongs
        // on a lock screen, and none of it may appear in the payload.
        comment: "Please fix the fair-balance statement on slide 4.",
        claim_text: "Reduces cardiovascular events by 31%",
        precheck_summary: "3 off-label phrases detected",
      },
    });

    assert.equal(p.title, "Review needed");
    assert.equal(p.body, "HET-2026-0007 is waiting on your review.");
    assert.equal(p.url, "/app/documents/42");
    assert.equal(p.documentId, 42);

    const serialised = JSON.stringify(p);
    for (const leak of ["fair-balance", "cardiovascular", "off-label"]) {
      assert.equal(serialised.includes(leak), false, `"${leak}" must not reach a lock screen`);
    }
  });

  it("NEVER pushes an MFA one-time code, even if one reaches the fan-out", async () => {
    await withRollback(pool, async (_c, db) => {
      await withVapid(async () => {
        const fx = await seed(db, "otp");
        await savePushSubscription(fx.tdb, { userId: fx.alice, subscription: browserSub("phone") });

        await captureSends(async (attempts) => {
          const { dispatchPushForEvent } = await import("../src/services/pushNotifications.js");
          await dispatchPushForEvent({
            tenantId: fx.tenantId,
            eventType: "mfa_otp",
            documentId: null,
            recipientUserIds: [fx.alice],
            context: { verification_code: "462391", expires_minutes: 10 },
            tdb: fx.tdb,
          });
          // A push renders on a LOCKED screen. Delivering a second factor there
          // hands it to whoever is holding the phone. Today mfa_otp cannot
          // reach sendNotification at all; this pins the guard for the day
          // somebody routes MFA mail through the common pipeline.
          assert.deepEqual(attempts, [], "no push attempt was made for an MFA code");
        });
      });
    });
  });

  it("falls back to the task list when the event has no document", () => {
    const p = buildPushPayload({ eventType: "delegation_assigned", documentId: null, context: {} });
    assert.equal(p.url, "/app/tasks");
    assert.equal(p.title, "Delegation assigned");
  });

  it("has a title and body for every EventType the app can fire", async () => {
    const { TEMPLATE_REGISTRY } = await import("../src/services/notifications.js");
    for (const t of TEMPLATE_REGISTRY) {
      const p = buildPushPayload({ eventType: t.key, documentId: 1, context: { document_number: "X-1" } });
      // mfa_otp is deliberately absent from the copy tables — a one-time code
      // must never be pushed to a lock screen — so it takes the generic
      // fallback rather than a bespoke line. Everything else is spelled out.
      assert.ok(p.title.length > 0, `${t.key} has a title`);
      assert.ok(p.body.length > 0, `${t.key} has a body`);
      assert.equal(p.body.includes("undefined"), false, `${t.key} body is well-formed`);
      if (t.key === "mfa_otp") continue;
      assert.notEqual(p.title, "Sciagen CMS", `${t.key} should have a specific title`);
    }
  });
});

// ---------------------------------------------------------------------------
// The PWA shell itself. These are file-level assertions rather than browser
// ones: what makes an app installable is the CONTENT of the manifest and the
// presence of a service worker at the right scope, and both are static files
// in the repository. Whether Chrome then offers the install prompt is a
// browser judgement that needs manual verification (see the commit message).
// ---------------------------------------------------------------------------
describe("PWA — manifest and service worker", () => {
  const PUBLIC_DIR = path.resolve(__dirname, "../../frontend/public");

  it("ships a manifest with everything installability requires", () => {
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, "manifest.json"), "utf8");
    const m = JSON.parse(raw) as {
      name: string; short_name: string; start_url: string; scope: string;
      display: string; theme_color: string; background_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };

    assert.ok(m.name && m.short_name, "name + short_name");
    assert.equal(m.display, "standalone", "installed app must not render as a browser tab");
    assert.match(m.theme_color, /^#[0-9a-fA-F]{6}$/);
    assert.match(m.background_color, /^#[0-9a-fA-F]{6}$/);

    // Relative, so the app installs correctly under any BASE_PATH (see
    // frontend/vite.config.ts — the base is configurable per deployment).
    for (const v of [m.start_url, m.scope]) {
      assert.equal(v.startsWith("/"), false, `"${v}" must be relative, not root-absolute`);
    }

    // Chrome requires a 192px icon and wants a 512px one; Android wants a
    // maskable variant or it puts the icon in a white circle.
    const sizes = new Set(m.icons.map((i) => i.sizes));
    assert.ok(sizes.has("192x192"), "192x192 icon");
    assert.ok(sizes.has("512x512"), "512x512 icon");
    assert.ok(m.icons.some((i) => i.purpose === "maskable"), "at least one maskable icon");

    // Every icon the manifest promises must actually be on disk and non-empty.
    for (const icon of m.icons) {
      const p = path.join(PUBLIC_DIR, icon.src);
      assert.ok(fs.existsSync(p), `icon ${icon.src} exists`);
      assert.ok(fs.statSync(p).size > 0, `icon ${icon.src} is not empty`);
      assert.equal(icon.src.startsWith("/"), false, `icon ${icon.src} must be a relative path`);
    }
  });

  it("registers the manifest and a theme colour from index.html", () => {
    const html = fs.readFileSync(path.resolve(__dirname, "../../frontend/index.html"), "utf8");
    assert.match(html, /<link[^>]+rel="manifest"[^>]+href="[^"]*manifest\.json"/);
    assert.match(html, /<meta[^>]+name="theme-color"/);
    assert.match(html, /<meta[^>]+name="apple-mobile-web-app-capable"[^>]+content="yes"/);
    // Roadmap #17 removed this: it blocks pinch-zoom, which is an
    // accessibility failure on a phone. A regression would be silent.
    //
    // Matched against the viewport tag's `content` value specifically, NOT
    // against the whole file — the first version of this assertion scanned the
    // raw HTML and tripped over the source comment that explains the removal.
    const viewport = /<meta[^>]+name="viewport"[^>]+content="([^"]*)"/.exec(html);
    assert.ok(viewport, "a viewport meta tag is present");
    assert.match(viewport[1]!, /width=device-width/);
    assert.equal(
      /maximum-scale\s*=\s*1/.test(viewport[1]!),
      false,
      "the viewport meta must not block pinch-zoom",
    );
    assert.equal(
      /user-scalable\s*=\s*no/.test(viewport[1]!),
      false,
      "the viewport meta must not block pinch-zoom",
    );
  });

  it("ships a service worker that caches the shell and NEVER the API", () => {
    const sw = fs.readFileSync(path.join(PUBLIC_DIR, "sw.js"), "utf8");

    // The three lifecycle handlers a real service worker needs.
    for (const evt of ["install", "activate", "fetch"]) {
      assert.match(sw, new RegExp(`addEventListener\\(\\s*["']${evt}["']`), `${evt} handler`);
    }
    // Web Push handlers.
    assert.match(sw, /addEventListener\(\s*["']push["']/, "push handler");
    assert.match(sw, /addEventListener\(\s*["']notificationclick["']/, "notificationclick handler");
    assert.match(sw, /showNotification\(/, "a push actually shows something");

    // THE rule. This app is an MLR record system: a cached approval state or a
    // cached claim could be wrong in a way that matters, so /api/ is bypassed
    // entirely rather than cached under any strategy.
    assert.match(
      sw,
      /url\.pathname\.includes\(["']\/api\/["']\)\)\s*return;/,
      "the service worker must bypass /api/ outright",
    );

    // An offline fallback the user can understand, and it must exist on disk.
    assert.match(sw, /offline\.html/);
    const offline = fs.readFileSync(path.join(PUBLIC_DIR, "offline.html"), "utf8");
    assert.match(offline, /offline/i);

    // Caches are versioned and the old ones are dropped on activate, or a
    // stale shell could outlive a deploy.
    assert.match(sw, /CACHE_VERSION/);
    assert.match(sw, /caches\.delete\(/);
  });

  it("registers the service worker only in production builds", () => {
    const pwa = fs.readFileSync(
      path.resolve(__dirname, "../../frontend/src/lib/pwa.ts"),
      "utf8",
    );
    // A service worker in front of Vite's dev server causes stale-module bugs
    // and nothing else.
    assert.match(pwa, /import\.meta\.env\.PROD/);
    assert.match(pwa, /navigator\.serviceWorker\.register\(/);

    const main = fs.readFileSync(
      path.resolve(__dirname, "../../frontend/src/main.tsx"),
      "utf8",
    );
    assert.match(main, /registerServiceWorker\(\)/);
  });
});
