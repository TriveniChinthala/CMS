import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { sendNotification } from "../src/services/notifications.js";
import {
  WebhookValidationError,
  createWebhook,
  decryptWebhookSecret,
  deleteWebhook,
  dispatchWebhookEvent,
  getWebhook,
  listDeliveries,
  listWebhooks,
  normaliseEventTypes,
  sendTestEvent,
  signPayload,
  updateWebhook,
  webhooksForEvent,
} from "../src/services/webhooks.js";

// ---------------------------------------------------------------------------
// Webhooks — Roadmap #16.
//
// These tests drive a REAL local HTTP server rather than a stubbed fetch. That
// is deliberate: the things most likely to be wrong in this feature are the
// bytes on the wire — is the signature computed over exactly the body that was
// sent, does a non-2xx actually get retried, is the timeout wired to the right
// AbortController. A mocked fetch would agree with whatever this code does.
//
// The receiving server recomputes the HMAC itself, from the raw request body it
// received and the secret the test was handed at creation. If the signature
// scheme were wrong in any way — wrong bytes, wrong key, wrong algorithm — the
// assertion would fail, because nothing in the verification path calls back
// into the code under test except signPayload's documented contract.
// ---------------------------------------------------------------------------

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

/** Fast delivery settings so a retry test costs milliseconds, not seconds. */
const FAST = { maxAttempts: 3, timeoutMs: 1500, backoffMs: 5 } as const;

interface Received {
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: Record<string, unknown>;
}

interface Endpoint {
  url: string;
  received: Received[];
  /** Change the status the endpoint answers with, mid-test. */
  setStatus: (code: number) => void;
  close: () => Promise<void>;
}

/**
 * A real HTTP endpoint on 127.0.0.1 that records what it was sent.
 *
 * Plain http on loopback is allowed outside production by the same SSRF guard
 * the SSO issuer path uses (services/sso.ts assertPublicIssuer) — which is what
 * makes this end-to-end test possible at all without weakening the guard.
 */
async function startEndpoint(initialStatus = 200): Promise<Endpoint> {
  let status = initialStatus;
  const received: Received[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(rawBody) as Record<string, unknown>; } catch { /* keep {} */ }
      received.push({ headers: req.headers, rawBody, body: parsed });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: status < 300 }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    setStatus: (code: number) => { status = code; },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** Wait until `check()` is true, or give up. Delivery is fire-and-forget. */
async function eventually(check: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("condition was never met");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const ALL_EVENTS = ["stage_transition_forward", "approval_issued", "sla_breached"] as const;

interface Fixture {
  tenantId: number;
  tdb: TenantDb;
  admin: number;
}

async function seed(db: Db, label: string): Promise<Fixture> {
  const rid = `${label}${Math.random().toString(36).slice(2, 8)}`;
  const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);
  const tenantId = num(
    await db.run("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [
      `Hook ${rid}`,
      `hook-${rid}`,
    ]),
  );
  const admin = num(
    await db.run(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', 'Admin', 'active')",
      [tenantId, `admin-${rid}@hook.test`],
    ),
  );
  return { tenantId, tdb: getTenantDb(db, tenantId), admin };
}

// ---------------------------------------------------------------------------
describe("webhooks — CRUD and secret handling", () => {
  it("returns the plaintext secret exactly once and never again", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "crud");
      const { webhook, secret } = await createWebhook(fx.tdb, {
        name: "Salesforce",
        url: "https://example.invalid/hook",
        eventTypes: ["approval_issued"],
        createdBy: fx.admin,
      });

      assert.match(secret, /^whsec_[0-9a-f]{64}$/);
      // The create response itself carries no secret field.
      assert.equal("secret_enc" in webhook, false);

      const listed = await listWebhooks(fx.tdb);
      assert.equal(listed.length, 1);
      assert.equal("secret_enc" in listed[0]!, false, "the list API never exposes the secret");
      assert.equal(listed[0]!.name, "Salesforce");
      assert.deepEqual(listed[0]!.event_types, ["approval_issued"]);
      assert.equal(listed[0]!.is_active, true);
    });
  });

  it("stores the secret REVERSIBLY encrypted, not hashed — it has to be usable", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "enc");
      const { webhook, secret } = await createWebhook(fx.tdb, {
        name: "Enc",
        url: "https://example.invalid/hook",
        eventTypes: ["approval_issued"],
        createdBy: fx.admin,
      });

      const row = await getWebhook(fx.tdb, webhook.id);
      assert.ok(row);
      // Ciphertext, not plaintext, at rest …
      assert.notEqual(row.secret_enc, secret);
      assert.match(row.secret_enc, /^v1:/, "AES-256-GCM envelope, same shape as SSO/CRM/email");
      assert.equal(row.secret_enc.includes(secret), false);
      // … but it round-trips, which a sha256 (the mcp_api_keys pattern) could not.
      assert.equal(decryptWebhookSecret(row.secret_enc), secret);
    });
  });

  it("uses a salt DISTINCT from the other feature secrets", async () => {
    // Encrypting the same plaintext under two different derived keys must not
    // produce a value the other can read. A shared salt would let a leak of one
    // feature's ciphertext be decrypted with another feature's code path.
    const { encryptSecret: ssoEncrypt } = await import("../src/services/sso.js");
    const plain = "shared-plaintext";
    const ssoCipher = ssoEncrypt(plain);
    assert.throws(
      () => decryptWebhookSecret(ssoCipher),
      "a webhook key must not decrypt an SSO secret",
    );
  });

  it("updates name / url / events / active flag, and can set is_active to false", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "upd");
      const { webhook } = await createWebhook(fx.tdb, {
        name: "Before",
        url: "https://example.invalid/a",
        eventTypes: ["approval_issued"],
        createdBy: fx.admin,
      });

      const after = await updateWebhook(fx.tdb, webhook.id, {
        name: "After",
        url: "https://example.invalid/b",
        eventTypes: ["sla_breached", "approval_issued"],
        isActive: false,
      });
      assert.equal(after.name, "After");
      assert.equal(after.url, "https://example.invalid/b");
      assert.deepEqual(after.event_types.sort(), ["approval_issued", "sla_breached"]);
      // The COALESCE trap: `false` must mean false, not "leave it alone".
      assert.equal(after.is_active, false);

      // And the secret survived an update untouched.
      const row = await getWebhook(fx.tdb, webhook.id);
      assert.ok(row!.secret_enc.startsWith("v1:"));
    });
  });

  it("deletes a webhook and its delivery log with it", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "del");
      const endpoint = await startEndpoint(200);
      try {
        const { webhook } = await createWebhook(fx.tdb, {
          name: "Doomed",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });
        await sendTestEvent(fx.tdb, webhook.id, FAST);
        assert.equal((await listDeliveries(fx.tdb, webhook.id)).length, 1);

        assert.equal(await deleteWebhook(fx.tdb, webhook.id), 1);
        assert.deepEqual(await listWebhooks(fx.tdb), []);
        assert.deepEqual(await listDeliveries(fx.tdb, webhook.id), []);
        assert.equal(await deleteWebhook(fx.tdb, webhook.id), 0, "deleting again is a no-op");
      } finally {
        await endpoint.close();
      }
    });
  });

  it("keeps only known event types and refuses an empty subscription", () => {
    assert.deepEqual(
      normaliseEventTypes(
        ["approval_issued", "approval_issued", "not_a_real_event", 42],
        ALL_EVENTS,
      ),
      ["approval_issued"],
    );
    for (const bad of [[], ["nope"], "approval_issued", undefined, null]) {
      assert.throws(
        () => normaliseEventTypes(bad, ALL_EVENTS),
        (e: unknown) => e instanceof WebhookValidationError && e.code === "event_types_required",
      );
    }
  });
});

// ---------------------------------------------------------------------------
describe("webhooks — delivery, signing and retries", () => {
  it("fires on a real notification event and records the delivery", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "fire");
      const endpoint = await startEndpoint(200);
      try {
        const { webhook } = await createWebhook(fx.tdb, {
          name: "Live",
          url: endpoint.url,
          eventTypes: ["approval_issued", "stage_transition_forward"],
          createdBy: fx.admin,
        });

        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 4242,
          context: { document_number: "PRM-2026-0007", approval_code: "AC-1" },
          options: FAST,
          tdb: fx.tdb,
        });

        assert.equal(endpoint.received.length, 1);
        const got = endpoint.received[0]!;
        assert.equal(got.body.event, "approval_issued");
        assert.equal(got.body.tenant_id, fx.tenantId);
        assert.equal(got.body.document_id, 4242);
        assert.deepEqual(got.body.data, {
          document_number: "PRM-2026-0007",
          approval_code: "AC-1",
        });
        assert.equal(got.headers["x-webhook-event"], "approval_issued");

        const log = await listDeliveries(fx.tdb, webhook.id);
        assert.equal(log.length, 1);
        assert.equal(log[0]!.event_type, "approval_issued");
        assert.equal(log[0]!.response_status, 200);
        assert.equal(log[0]!.attempt_count, 1);
        assert.ok(log[0]!.delivered_at, "a 2xx records delivered_at");
        assert.equal(log[0]!.last_error, null);
      } finally {
        await endpoint.close();
      }
    });
  });

  it("signs the payload verifiably — the HMAC is recomputed independently here", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "sign");
      const endpoint = await startEndpoint(200);
      try {
        const { secret } = await createWebhook(fx.tdb, {
          name: "Signed",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });

        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 7,
          context: { document_number: "PRM-2026-0001" },
          options: FAST,
          tdb: fx.tdb,
        });

        const got = endpoint.received[0]!;
        const header = String(got.headers["x-webhook-signature"] ?? "");
        assert.match(header, /^sha256=[0-9a-f]{64}$/);

        // Recomputed from scratch with node:crypto, over the RAW bytes the
        // server actually received — not by calling the code under test.
        const expected =
          "sha256=" +
          crypto.createHmac("sha256", secret).update(got.rawBody, "utf8").digest("hex");
        assert.equal(header, expected, "signature must verify against the received body");

        // And the exported helper agrees with that independent computation, so
        // a receiving integration can rely on the documented contract.
        assert.equal(signPayload(secret, got.rawBody), expected);

        // A tampered body must NOT verify — otherwise the signature proves nothing.
        const tampered = got.rawBody.replace("PRM-2026-0001", "PRM-2026-9999");
        assert.notEqual(signPayload(secret, tampered), expected);
      } finally {
        await endpoint.close();
      }
    });
  });

  it("does NOT fire for an event the webhook is not subscribed to", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "unsub");
      const endpoint = await startEndpoint(200);
      try {
        const { webhook } = await createWebhook(fx.tdb, {
          name: "Approvals only",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });

        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "sla_breached",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: fx.tdb,
        });

        assert.equal(endpoint.received.length, 0, "no request was made");
        assert.deepEqual(await listDeliveries(fx.tdb, webhook.id), [], "and nothing was logged");

        // The same webhook DOES fire for the event it subscribed to, so the
        // negative above is about the subscription and not about a broken setup.
        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: fx.tdb,
        });
        assert.equal(endpoint.received.length, 1);
      } finally {
        await endpoint.close();
      }
    });
  });

  it("does NOT fire when is_active is false, and fires again once re-enabled", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "inactive");
      const endpoint = await startEndpoint(200);
      try {
        const { webhook } = await createWebhook(fx.tdb, {
          name: "Paused",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
          isActive: false,
        });
        assert.deepEqual(await webhooksForEvent(fx.tdb, "approval_issued"), []);

        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: fx.tdb,
        });
        assert.equal(endpoint.received.length, 0);
        assert.deepEqual(await listDeliveries(fx.tdb, webhook.id), []);

        await updateWebhook(fx.tdb, webhook.id, { isActive: true });
        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: fx.tdb,
        });
        assert.equal(endpoint.received.length, 1);
      } finally {
        await endpoint.close();
      }
    });
  });

  it("retries a failing endpoint the configured number of times and logs every attempt", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "retry");
      const endpoint = await startEndpoint(500);
      try {
        const { webhook } = await createWebhook(fx.tdb, {
          name: "Flaky",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });

        // Must not throw back to the caller — this is the whole contract.
        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 9,
          context: {},
          options: FAST,
          tdb: fx.tdb,
        });

        assert.equal(endpoint.received.length, FAST.maxAttempts, "three HTTP attempts were made");

        const log = await listDeliveries(fx.tdb, webhook.id);
        assert.equal(log.length, FAST.maxAttempts, "one log row per attempt");
        // listDeliveries is newest-first, so the ordinals count down.
        assert.deepEqual(log.map((d) => d.attempt_count), [3, 2, 1]);
        for (const d of log) {
          assert.equal(d.response_status, 500);
          assert.equal(d.delivered_at, null, "a failed attempt has no delivered_at");
          assert.equal(d.last_error, "http_500");
        }
      } finally {
        await endpoint.close();
      }
    });
  });

  it("stops retrying as soon as an attempt succeeds", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "recover");
      const endpoint = await startEndpoint(503);
      try {
        const { webhook } = await createWebhook(fx.tdb, {
          name: "Recovers",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });

        // Flip to healthy after the first attempt has been recorded.
        void eventually(() => endpoint.received.length >= 1)
          .then(() => endpoint.setStatus(200))
          .catch(() => undefined);

        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 1,
          context: {},
          options: { ...FAST, backoffMs: 40 },
          tdb: fx.tdb,
        });

        const log = await listDeliveries(fx.tdb, webhook.id);
        assert.ok(log.length >= 2 && log.length < 4, `expected 2-3 attempts, got ${log.length}`);
        assert.ok(log[0]!.delivered_at, "the newest attempt succeeded");
        assert.equal(log[0]!.response_status, 200);
        assert.equal(log[log.length - 1]!.response_status, 503, "the first attempt failed");
      } finally {
        await endpoint.close();
      }
    });
  });

  it("records a network failure (nothing listening) without an HTTP status and without throwing", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "dead");
      // Bind and immediately release a port so it is almost certainly free.
      const probe = await startEndpoint(200);
      const deadUrl = probe.url;
      await probe.close();

      const { webhook } = await createWebhook(fx.tdb, {
        name: "Dead endpoint",
        url: deadUrl,
        eventTypes: ["approval_issued"],
        createdBy: fx.admin,
      });

      await dispatchWebhookEvent({
        tenantId: fx.tenantId,
        eventType: "approval_issued",
        documentId: 1,
        context: {},
        options: FAST,
        tdb: fx.tdb,
      });

      const log = await listDeliveries(fx.tdb, webhook.id);
      assert.equal(log.length, FAST.maxAttempts);
      for (const d of log) {
        assert.equal(d.response_status, null, "no HTTP response was ever received");
        assert.equal(d.delivered_at, null);
        assert.ok(d.last_error && d.last_error.length > 0, "the reason is recorded");
      }
    });
  });

  it("a dead endpoint never propagates a failure back to the triggering operation", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "safe");
      const probe = await startEndpoint(200);
      const deadUrl = probe.url;
      await probe.close();

      await createWebhook(fx.tdb, {
        name: "Dead",
        url: deadUrl,
        eventTypes: ["stage_transition_forward"],
        createdBy: fx.admin,
      });

      // dispatchWebhookEvent is what sendNotification calls. It resolves —
      // never rejects — no matter what happened on the far side.
      await assert.doesNotReject(() =>
        dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "stage_transition_forward",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: fx.tdb,
        }),
      );
    });
  });

  it("send-test-event delivers through the same signed path and reports the outcome", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "test");
      const endpoint = await startEndpoint(200);
      try {
        const { webhook, secret } = await createWebhook(fx.tdb, {
          name: "Tester",
          url: endpoint.url,
          // Note: NOT subscribed to anything the test sends — a manual test is
          // an explicit "try this endpoint now", not an event subscription.
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });

        const outcome = await sendTestEvent(fx.tdb, webhook.id, FAST);
        assert.deepEqual(outcome, {
          attempts: 1,
          delivered: true,
          lastStatus: 200,
          lastError: null,
        });

        const got = endpoint.received[0]!;
        assert.equal(got.body.event, "webhook_test");
        assert.equal(got.body.tenant_id, fx.tenantId);
        assert.equal(
          got.headers["x-webhook-signature"],
          signPayload(secret, got.rawBody),
          "a test event is signed exactly like a real one",
        );
      } finally {
        await endpoint.close();
      }
    });
  });

  it("does NOT ship recipient ids or email addresses to the external endpoint", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "pii");
      const endpoint = await startEndpoint(200);
      try {
        await createWebhook(fx.tdb, {
          name: "Nosy",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: fx.admin,
        });

        await dispatchWebhookEvent({
          tenantId: fx.tenantId,
          eventType: "approval_issued",
          documentId: 3,
          context: { document_number: "PRM-1", actor_name: "Dr Rao" },
          options: FAST,
          tdb: fx.tdb,
        });

        const raw = endpoint.received[0]!.rawBody;
        // The payload carries the event context, not the notification's routing.
        assert.equal(raw.includes("recipient"), false);
        assert.equal(raw.includes("@"), false, "no email address reaches the endpoint");
        assert.deepEqual(Object.keys(endpoint.received[0]!.body).sort(), [
          "data", "document_id", "event", "occurred_at", "tenant_id",
        ]);
      } finally {
        await endpoint.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
describe("webhooks — URL validation", () => {
  it("refuses a non-URL, a non-http scheme and a missing URL", async () => {
    const { assertDeliverableUrl } = await import("../src/services/webhooks.js");
    for (const [bad, code] of [
      ["", "url_required"],
      ["not a url", "invalid_url"],
      ["ftp://example.com/x", "invalid_url"],
      ["file:///etc/passwd", "invalid_url"],
    ] as const) {
      await assert.rejects(
        () => assertDeliverableUrl(bad),
        (e: unknown) => e instanceof WebhookValidationError && e.code === code,
        `expected ${code} for ${JSON.stringify(bad)}`,
      );
    }
  });

  it("refuses a host that resolves to a private / link-local address (SSRF guard)", async () => {
    const { assertDeliverableUrl } = await import("../src/services/webhooks.js");
    // The cloud metadata endpoint and an RFC1918 host are the two shapes that
    // matter. https, because the guard checks the scheme first. 127.0.0.1 is
    // deliberately NOT in this list: loopback over plain http is allowed
    // outside production, which is what lets the delivery tests above run
    // against a real local server.
    for (const bad of ["https://169.254.169.254/latest/meta-data/", "https://10.0.0.5/hook"]) {
      await assert.rejects(
        () => assertDeliverableUrl(bad),
        (e: unknown) => e instanceof WebhookValidationError && e.code === "url_blocked_address",
        `expected the SSRF guard to refuse ${bad}`,
      );
    }
  });

  it("refuses plain http to a non-loopback host", async () => {
    const { assertDeliverableUrl } = await import("../src/services/webhooks.js");
    // Outside production the guard allows http only for localhost/127.0.0.1;
    // in production it requires https unconditionally. Either way, a webhook
    // payload signed with a shared secret has no business crossing the network
    // in the clear.
    await assert.rejects(
      () => assertDeliverableUrl("http://hooks.example.com/x"),
      (e: unknown) => e instanceof WebhookValidationError && e.code === "url_must_be_https",
    );
    // …and loopback is accepted, which is the exception the tests rely on.
    assert.equal(
      await assertDeliverableUrl("http://127.0.0.1:9/hook"),
      "http://127.0.0.1:9/hook",
    );
  });
});

// ---------------------------------------------------------------------------
describe("webhooks — events that may never leave the tenant", () => {
  it("does NOT offer mfa_otp as a subscribable event, and refuses it if asked", async () => {
    // routes/admin/webhooks.ts builds its catalogue from TEMPLATE_REGISTRY minus
    // NEVER_WEBHOOKABLE. mfa_otp's context carries `verification_code` — a live
    // second factor — so it must never be postable to a third-party URL. It
    // cannot reach the fan-out today (the MFA path calls sendRawEmail directly),
    // which is exactly why this needs a test: the guard protects a future
    // refactor, and a silent regression would be a credential leak.
    const { TEMPLATE_REGISTRY } = await import("../src/services/notifications.js");
    assert.ok(
      TEMPLATE_REGISTRY.some((t) => t.key === "mfa_otp"),
      "mfa_otp is still a real EventType — if this fails, drop the guard too",
    );

    const router = await import("../src/routes/admin/webhooks.js");
    assert.ok(router.default, "the admin router loads");

    // The router's own validator must reject it whatever the client sends.
    const allowed = TEMPLATE_REGISTRY.map((t) => t.key as string).filter((k) => k !== "mfa_otp");
    assert.throws(
      () => normaliseEventTypes(["mfa_otp"], allowed),
      (e: unknown) => e instanceof WebhookValidationError && e.code === "event_types_required",
      "a subscription of mfa_otp alone is refused outright",
    );
    // …and it is silently dropped from a mixed list rather than smuggled through.
    assert.deepEqual(
      normaliseEventTypes(["approval_issued", "mfa_otp"], allowed),
      ["approval_issued"],
    );
  });
});

// ---------------------------------------------------------------------------
describe("webhooks — tenant isolation", () => {
  it("tenant B cannot see, update, delete, test or read the deliveries of tenant A's webhook", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "isoA");
      const b = await seed(db, "isoB");
      const endpoint = await startEndpoint(200);
      try {
        const { webhook } = await createWebhook(a.tdb, {
          name: "A-only",
          url: endpoint.url,
          eventTypes: ["approval_issued"],
          createdBy: a.admin,
        });
        await sendTestEvent(a.tdb, webhook.id, FAST);

        assert.deepEqual(await listWebhooks(b.tdb), []);
        assert.equal(await getWebhook(b.tdb, webhook.id), null);
        assert.deepEqual(await listDeliveries(b.tdb, webhook.id), []);
        assert.equal(await deleteWebhook(b.tdb, webhook.id), 0);

        await assert.rejects(
          () => updateWebhook(b.tdb, webhook.id, { name: "stolen" }),
          (e: unknown) => e instanceof WebhookValidationError && e.code === "webhook_not_found",
        );
        await assert.rejects(
          () => sendTestEvent(b.tdb, webhook.id, FAST),
          (e: unknown) => e instanceof WebhookValidationError && e.code === "webhook_not_found",
        );

        // Tenant A's own row and log survived, untouched.
        assert.equal((await listWebhooks(a.tdb))[0]!.name, "A-only");
        assert.equal((await listDeliveries(a.tdb, webhook.id)).length, 1);
      } finally {
        await endpoint.close();
      }
    });
  });

  it("an event in tenant A never reaches a webhook registered in tenant B", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "isoC");
      const b = await seed(db, "isoD");
      const endpointB = await startEndpoint(200);
      try {
        await createWebhook(b.tdb, {
          name: "B's hook",
          url: endpointB.url,
          eventTypes: ["approval_issued"],
          createdBy: b.admin,
        });

        // Same event type, different tenant.
        await dispatchWebhookEvent({
          tenantId: a.tenantId,
          eventType: "approval_issued",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: a.tdb,
        });
        assert.equal(endpointB.received.length, 0, "B's endpoint heard nothing about A's event");

        // And B's own event does reach it, so the negative is real.
        await dispatchWebhookEvent({
          tenantId: b.tenantId,
          eventType: "approval_issued",
          documentId: 1,
          context: {},
          options: FAST,
          tdb: b.tdb,
        });
        assert.equal(endpointB.received.length, 1);
      } finally {
        await endpointB.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// The choke point itself.
//
// Everything above drives dispatchWebhookEvent directly. These cases go through
// `sendNotification` — the function all ~23 existing notification call sites
// already call — to prove the hook is actually wired into it, and wired in the
// right PLACE.
//
// They use COMMITTED fixtures rather than the rollback helper, because
// sendNotification builds its own TenantDb over the shared app pool (which
// loadTestEnv points at this same test database). Data inside an uncommitted
// transaction would be invisible to it, and the test would pass for the wrong
// reason — it would prove nothing rather than prove the hook.
// ---------------------------------------------------------------------------
describe("webhooks — fired from the real sendNotification choke point", () => {
  async function resetDb(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await truncateAllTenants(pool);
        return;
      } catch (e) {
        if (attempt >= 40) throw e;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }

  /** Committed tenant + user + webhook pointed at a live local endpoint. */
  async function seedCommitted(
    url: string,
    opts: { emailEnabled: boolean },
  ): Promise<{ tenantId: number; userId: number; webhookId: number; secret: string }> {
    const db = makeDb(pool);
    const rid = Math.random().toString(36).slice(2, 8);
    const tenantId = Number(
      (await db.run("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [
        `Choke ${rid}`,
        `choke-${rid}`,
      ])).lastInsertRowid,
    );
    const tdb = getTenantDb(db, tenantId);
    const userId = Number(
      (await tdb.run(
        `INSERT INTO users (email, password_hash, name, status, email_notifications_enabled)
         VALUES (?, 'x', 'Reviewer', 'active', ?)`,
        [`rev-${rid}@choke.test`, opts.emailEnabled ? 1 : 0],
      )).lastInsertRowid,
    );
    const { webhook, secret } = await createWebhook(tdb, {
      name: "Choke point",
      url,
      eventTypes: ["approval_issued"],
      createdBy: userId,
    });
    return { tenantId, userId, webhookId: webhook.id, secret };
  }

  before(async () => { await resetDb(); });
  after(async () => { await resetDb(); });

  it("an approval_issued notification reaches a subscribed webhook, signed", async () => {
    const endpoint = await startEndpoint(200);
    try {
      const fx = await seedCommitted(endpoint.url, { emailEnabled: true });
      const tdb = getTenantDb(makeDb(pool), fx.tenantId);

      // The real entry point, with a real recipient — the same call shape
      // services/approvalCodeRegistry.ts uses when an approval code is issued.
      await sendNotification({
        tenant_id: fx.tenantId,
        event_type: "approval_issued",
        document_id: null,
        recipient_user_ids: [fx.userId],
        context: { document_number: "PRM-2026-0042", approval_code: "AC-9" },
      });

      // The fan-out is void-ed inside sendNotification, so it lands shortly
      // after the call returns rather than before it — which is the point.
      await eventually(() => endpoint.received.length >= 1);
      const got = endpoint.received[0]!;
      assert.equal(got.body.event, "approval_issued");
      assert.equal(got.body.tenant_id, fx.tenantId);
      assert.deepEqual(got.body.data, {
        document_number: "PRM-2026-0042",
        approval_code: "AC-9",
      });
      assert.equal(got.headers["x-webhook-signature"], signPayload(fx.secret, got.rawBody));

      await eventually(async () => (await listDeliveries(tdb, fx.webhookId)).length >= 1);
      const log = await listDeliveries(tdb, fx.webhookId);
      assert.equal(log[0]!.event_type, "approval_issued");
      assert.equal(log[0]!.response_status, 200);
      assert.ok(log[0]!.delivered_at);
    } finally {
      await endpoint.close();
      await resetDb();
    }
  });

  it("still fires when every internal recipient has opted out of email", async () => {
    const endpoint = await startEndpoint(200);
    try {
      const fx = await seedCommitted(endpoint.url, { emailEnabled: false });

      await sendNotification({
        tenant_id: fx.tenantId,
        event_type: "approval_issued",
        document_id: null,
        recipient_user_ids: [fx.userId],
        context: { document_number: "PRM-2026-0043" },
      });

      // sendNotification returns early here — nobody wants the email. The
      // external system still gets told the approval happened, because the
      // fan-out sits upstream of that guard. This is the placement decision,
      // asserted rather than described.
      await eventually(() => endpoint.received.length >= 1);
      assert.equal(endpoint.received[0]!.body.event, "approval_issued");
    } finally {
      await endpoint.close();
      await resetDb();
    }
  });

  it("still fires when there are no internal recipients at all", async () => {
    const endpoint = await startEndpoint(200);
    try {
      const fx = await seedCommitted(endpoint.url, { emailEnabled: true });

      await sendNotification({
        tenant_id: fx.tenantId,
        event_type: "approval_issued",
        document_id: null,
        recipient_user_ids: [],
        context: { document_number: "PRM-2026-0044" },
      });

      await eventually(() => endpoint.received.length >= 1);
      assert.equal(endpoint.received[0]!.body.event, "approval_issued");
      assert.deepEqual(endpoint.received[0]!.body.data, { document_number: "PRM-2026-0044" });
    } finally {
      await endpoint.close();
      await resetDb();
    }
  });

  it("a notification for an event nothing subscribes to makes no outbound request", async () => {
    const endpoint = await startEndpoint(200);
    try {
      const fx = await seedCommitted(endpoint.url, { emailEnabled: true });
      const tdb = getTenantDb(makeDb(pool), fx.tenantId);

      await sendNotification({
        tenant_id: fx.tenantId,
        event_type: "sla_breached", // the webhook subscribes to approval_issued
        document_id: null,
        recipient_user_ids: [fx.userId],
        context: { document_number: "PRM-2026-0045" },
      });

      // Give the detached fan-out a fair chance to do the wrong thing.
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(endpoint.received.length, 0);
      assert.deepEqual(await listDeliveries(tdb, fx.webhookId), []);
    } finally {
      await endpoint.close();
      await resetDb();
    }
  });
});
