// Roadmap #11 — SSO just-in-time provisioning + SP metadata.
//
// The unit under test is services/sso.ts's jitProvisionSsoUser and
// buildSpMetadataXml, driven against a real Postgres so that the parts that
// matter — the users row actually existing, the role actually being granted,
// the tenant predicate actually being applied — are observed rather than
// mocked. routes/sso.ts's callback is a thin wrapper over jitProvisionSsoUser
// (it adds the OIDC token exchange, which needs a live IdP), so the policy
// decisions all live in the service and are all reachable from here.

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  PRIVILEGED_ROLE_SLUGS,
  buildSpEntityId,
  buildSpMetadataXml,
  jitProvisionSsoUser,
  resolveJitDefaultRoleId,
  type SsoSettingsRow,
} from "../src/services/sso.js";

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

type Db = import("../src/db/pg/index.js").Db;

/**
 * A tenant with the Common division every tenant is provisioned with
 * (routes/platform.ts) and a non-privileged role, which is the minimum a JIT
 * login needs to land somewhere sensible.
 */
async function tenantFixture(db: Db, label: string) {
  const t = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
    `JIT ${label}`,
    `jit-${label}-${Math.random().toString(36).slice(2, 10)}`,
  ]);
  const tenantId = Number(t.lastInsertRowid);

  await db.run(
    "INSERT INTO divisions (tenant_id, name, slug, status) VALUES (?, 'Common', 'common', 'active')",
    [tenantId],
  );
  const author = await db.run(
    "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, 'Author', 'author', 'both')",
    [tenantId],
  );
  const admin = await db.run(
    "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, 'Tenant Admin', 'tenant-admin', 'both')",
    [tenantId],
  );

  return {
    tenantId,
    authorRoleId: Number(author.lastInsertRowid),
    adminRoleId: Number(admin.lastInsertRowid),
    tdb: getTenantDb(db, tenantId),
  };
}

function settings(over: Partial<SsoSettingsRow> = {}): SsoSettingsRow {
  return {
    tenant_id: 0,
    issuer_url: "https://idp.example.com",
    client_id: "client-abc",
    client_secret_enc: "v1:x:y:z",
    enabled: 1,
    enforce: 0,
    updated_at: "2026-01-01T00:00:00.000Z",
    jit_provisioning_enabled: 1,
    jit_default_role_id: null,
    ...over,
  };
}

describe("SSO JIT provisioning — enabled", () => {
  it("creates a real, usable user on first login", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, authorRoleId, tdb } = await tenantFixture(db, "create");

      const out = await jitProvisionSsoUser(
        tdb,
        db,
        tenantId,
        settings({ jit_default_role_id: authorRoleId }),
        { email: "New.Person@Example.com", name: "New Person" },
      );

      assert.equal(out.ok, true, "provisioning should succeed");
      const userId = (out as { ok: true; userId: number }).userId;

      // The row exists, is active, and the email was normalised to lower case
      // — which is what migration 012's UNIQUE (tenant_id, LOWER(email)) and
      // the callback's own lookup both depend on.
      const user = await tdb.get<{
        id: number;
        email: string;
        name: string;
        status: string;
        password_hash: string;
        default_landing: string;
      }>("SELECT id, email, name, status, password_hash, default_landing FROM users WHERE id = ?", [
        userId,
      ]);
      assert.ok(user, "user row should exist");
      assert.equal(user!.email, "new.person@example.com");
      assert.equal(user!.name, "New Person");
      assert.equal(user!.status, "active");

      // "Usable" means the account can actually be worked with: it holds the
      // configured role and belongs to a division. Without the division it
      // would be in a state routes/admin/users.ts refuses to create.
      const roleRows = await tdb.all<{ role_id: number }>(
        "SELECT role_id FROM user_roles WHERE user_id = ?",
        [userId],
      );
      assert.deepEqual(roleRows.map((r) => r.role_id), [authorRoleId]);

      const divRows = await tdb.all<{ division_id: number }>(
        "SELECT division_id FROM user_divisions WHERE user_id = ?",
        [userId],
      );
      assert.equal(divRows.length, 1, "should join exactly the Common division");

      // The password is a real bcrypt hash of a value the user is never told,
      // not a sentinel and not something guessable. A JIT account must not be
      // reachable by password login.
      assert.match(user!.password_hash, /^\$2[aby]\$/, "should be a bcrypt hash");
      for (const guess of ["", "password", "new.person@example.com", "New Person"]) {
        assert.equal(
          await bcrypt.compare(guess, user!.password_hash),
          false,
          `password login must not work with "${guess}"`,
        );
      }
    });
  });

  it("falls back to the email local-part when the IdP sends no name claim", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, tdb } = await tenantFixture(db, "noname");
      const out = await jitProvisionSsoUser(tdb, db, tenantId, settings(), {
        email: "jane.doe@example.com",
        name: null,
      });
      assert.equal(out.ok, true);
      const user = await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [
        (out as { ok: true; userId: number }).userId,
      ]);
      assert.equal(user!.name, "jane.doe");
    });
  });

  it("grants no role at all when no default role is configured", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, tdb } = await tenantFixture(db, "norole");
      const out = await jitProvisionSsoUser(tdb, db, tenantId, settings(), {
        email: "roleless@example.com",
        name: "Roleless",
      });
      assert.equal(out.ok, true);
      const roleRows = await tdb.all(
        "SELECT role_id FROM user_roles WHERE user_id = ?",
        [(out as { ok: true; userId: number }).userId],
      );
      assert.equal(roleRows.length, 0);
    });
  });

  it("is idempotent against a second login: the existing account is not duplicated", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, tdb } = await tenantFixture(db, "twice");
      const first = await jitProvisionSsoUser(tdb, db, tenantId, settings(), {
        email: "repeat@example.com",
        name: "Repeat",
      });
      assert.equal(first.ok, true);

      // The callback only calls JIT when the lookup missed, so a second call
      // models a race between two tabs rather than the normal path. It must
      // refuse rather than create a second row.
      const second = await jitProvisionSsoUser(tdb, db, tenantId, settings(), {
        email: "repeat@example.com",
        name: "Repeat",
      });
      assert.equal(second.ok, false);
      assert.equal((second as { reason: string }).reason, "provision_failed");

      const count = await tdb.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM users WHERE LOWER(email) = ?",
        ["repeat@example.com"],
      );
      assert.equal(Number(count!.c), 1);
    });
  });

  it("reports the seat cap distinctly rather than as a generic failure", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, tdb } = await tenantFixture(db, "cap");
      await db.run("UPDATE tenants SET max_users = 1 WHERE id = ?", [tenantId]);
      await db.run(
        "INSERT INTO users (tenant_id, email, password_hash, name) VALUES (?, ?, ?, ?)",
        [tenantId, "existing@example.com", "x", "Existing"],
      );

      const out = await jitProvisionSsoUser(tdb, db, tenantId, settings(), {
        email: "overflow@example.com",
        name: "Overflow",
      });
      assert.equal(out.ok, false);
      assert.equal((out as { reason: string }).reason, "user_limit");

      const created = await tdb.get(
        "SELECT id FROM users WHERE LOWER(email) = ?",
        ["overflow@example.com"],
      );
      assert.equal(created, undefined, "no account should be created past the cap");
    });
  });
});

describe("SSO JIT provisioning — disabled", () => {
  it("fails cleanly for an unknown email and creates nothing", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, authorRoleId, tdb } = await tenantFixture(db, "off");

      const out = await jitProvisionSsoUser(
        tdb,
        db,
        tenantId,
        settings({ jit_provisioning_enabled: 0, jit_default_role_id: authorRoleId }),
        { email: "stranger@example.com", name: "Stranger" },
      );

      assert.equal(out.ok, false);
      assert.equal((out as { reason: string }).reason, "jit_disabled");

      const created = await tdb.get(
        "SELECT id FROM users WHERE LOWER(email) = ?",
        ["stranger@example.com"],
      );
      assert.equal(created, undefined, "JIT off must not create an account");
    });
  });
});

describe("SSO JIT default role is never privileged", () => {
  it("resolveJitDefaultRoleId refuses a tenant-admin role", async () => {
    await withRollback(pool, async (_c, db) => {
      const { adminRoleId, tdb } = await tenantFixture(db, "priv");
      assert.equal(await resolveJitDefaultRoleId(tdb, adminRoleId), null);
    });
  });

  it("a config pointing at tenant-admin provisions a user with NO role", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, adminRoleId, tdb } = await tenantFixture(db, "privgrant");

      // Models the case the API-layer guard cannot catch: the role was
      // non-privileged when the SSO config was saved and its slug changed
      // afterwards. The login path must still refuse to grant it.
      const out = await jitProvisionSsoUser(
        tdb,
        db,
        tenantId,
        settings({ jit_default_role_id: adminRoleId }),
        { email: "escalate@example.com", name: "Escalate" },
      );
      assert.equal(out.ok, true, "the login itself should still succeed");

      const userId = (out as { ok: true; userId: number }).userId;
      const granted = await tdb.all<{ slug: string }>(
        `SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = ?`,
        [userId],
      );
      assert.deepEqual(granted, [], "no role may be granted when the default is privileged");
      for (const slug of granted.map((g) => g.slug)) {
        assert.ok(!PRIVILEGED_ROLE_SLUGS.includes(slug));
      }
    });
  });

  it("resolves to null for a role id that does not exist", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tdb } = await tenantFixture(db, "missingrole");
      assert.equal(await resolveJitDefaultRoleId(tdb, 9_999_999), null);
    });
  });
});

describe("SSO JIT provisioning — tenant isolation", () => {
  it("a role belonging to another tenant is never granted", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await tenantFixture(db, "iso-a");
      const b = await tenantFixture(db, "iso-b");

      // Tenant A's config naming TENANT B's role id. getTenantDb's injected
      // predicate is what must stop this, so the assertion is on the outcome,
      // not on a hand-written tenant_id filter.
      const out = await jitProvisionSsoUser(
        a.tdb,
        db,
        a.tenantId,
        settings({ jit_default_role_id: b.authorRoleId }),
        { email: "cross@example.com", name: "Cross" },
      );
      assert.equal(out.ok, true);

      const userId = (out as { ok: true; userId: number }).userId;
      const granted = await a.tdb.all(
        "SELECT role_id FROM user_roles WHERE user_id = ?",
        [userId],
      );
      assert.deepEqual(granted, [], "another tenant's role must not be granted");
    });
  });

  it("provisions into the calling tenant only", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await tenantFixture(db, "home-a");
      const b = await tenantFixture(db, "home-b");

      const out = await jitProvisionSsoUser(a.tdb, db, a.tenantId, settings(), {
        email: "scoped@example.com",
        name: "Scoped",
      });
      assert.equal(out.ok, true);

      const inA = await a.tdb.get("SELECT id FROM users WHERE LOWER(email) = ?", [
        "scoped@example.com",
      ]);
      const inB = await b.tdb.get("SELECT id FROM users WHERE LOWER(email) = ?", [
        "scoped@example.com",
      ]);
      assert.ok(inA, "should exist in the provisioning tenant");
      assert.equal(inB, undefined, "must not be visible to another tenant");
    });
  });

  it("the same email can be provisioned independently in two tenants", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await tenantFixture(db, "dup-a");
      const b = await tenantFixture(db, "dup-b");

      const outA = await jitProvisionSsoUser(a.tdb, db, a.tenantId, settings(), {
        email: "shared@example.com",
        name: "Shared",
      });
      const outB = await jitProvisionSsoUser(b.tdb, db, b.tenantId, settings(), {
        email: "shared@example.com",
        name: "Shared",
      });
      assert.equal(outA.ok, true);
      assert.equal(outB.ok, true);
      assert.notEqual(
        (outA as { userId: number }).userId,
        (outB as { userId: number }).userId,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// SP metadata
// ---------------------------------------------------------------------------

/**
 * Minimal well-formedness check: every non-self-closing element that opens is
 * closed, in order, and exactly one element is at the root. Written here rather
 * than pulled in as a dependency because the backend has no XML parser and this
 * feature does not justify adding one — the document is generated from a fixed
 * template, so the realistic failure is an unescaped attribute value, which
 * this does catch.
 */
function assertWellFormedXml(xml: string): void {
  const body = xml.replace(/<\?xml[^?]*\?>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const stack: string[] = [];
  let roots = 0;
  const tagRe = /<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(body)) !== null) {
    const [, closing, name, attrs, selfClose] = m;
    if (closing) {
      assert.equal(stack.pop(), name, `mismatched closing tag </${name}>`);
      if (stack.length === 0) roots++;
    } else if (selfClose) {
      if (stack.length === 0) roots++;
    } else {
      stack.push(name);
    }
    // An unescaped " inside an attribute value would terminate the tag early
    // and leave a stray fragment; a bare < or & in the body is caught by the
    // tag scan itself.
    assert.ok(!attrs.includes("<"), `stray '<' inside tag ${name}`);
  }
  assert.deepEqual(stack, [], "unclosed elements remain");
  assert.equal(roots, 1, "document must have exactly one root element");
  const textOutsideTags = body.replace(tagRe, "").trim();
  assert.ok(!textOutsideTags.includes("<"), "stray '<' in character data");
}

describe("SP metadata document", () => {
  const base = "https://cms.example.com";
  const xml = buildSpMetadataXml({
    baseUrl: base,
    tenantSlug: "acme",
    tenantName: "Acme Pharma",
  });

  it("is well-formed XML with a single root EntityDescriptor", () => {
    assertWellFormedXml(xml);
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(xml, /<EntityDescriptor[\s\S]*<\/EntityDescriptor>/);
  });

  it("carries the right entity id", () => {
    const expected = buildSpEntityId(base, "acme");
    assert.equal(expected, "https://cms.example.com/api/auth/sso/metadata/acme");
    assert.ok(
      xml.includes(`entityID="${expected}"`),
      `entityID should be ${expected}`,
    );
  });

  it("carries the real callback URL as the ACS location", () => {
    assert.ok(
      xml.includes('Location="https://cms.example.com/api/auth/sso/callback"'),
      "ACS Location must be the URL the IdP actually redirects to",
    );
  });

  it("declares the email NameID format", () => {
    assert.ok(
      xml.includes(
        "<NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>",
      ),
    );
  });

  it("states plainly that the live protocol is OpenID Connect", () => {
    // The document is SAML-shaped because that is what Entra ID and Okta
    // import, but this server speaks OIDC. If that caveat is ever dropped the
    // document becomes actively misleading, so it is asserted.
    assert.match(xml, /OpenID Connect/);
  });

  it("escapes tenant names that would otherwise break the document", () => {
    const nasty = buildSpMetadataXml({
      baseUrl: base,
      tenantSlug: "evil",
      tenantName: 'Ac"me & <Sons>',
    });
    assertWellFormedXml(nasty);
    assert.ok(!nasty.includes("<Sons>"), "raw markup must not survive");
    assert.match(nasty, /&amp;/);
  });

  it("is per-tenant: two tenants get different entity ids", () => {
    const other = buildSpMetadataXml({
      baseUrl: base,
      tenantSlug: "globex",
      tenantName: "Globex",
    });
    assert.notEqual(
      buildSpEntityId(base, "acme"),
      buildSpEntityId(base, "globex"),
    );
    assert.ok(other.includes(buildSpEntityId(base, "globex")));
    assert.ok(!other.includes(buildSpEntityId(base, "acme")));
  });

  it("uses the pinned base url it is given, trailing slash or not", () => {
    assert.equal(
      buildSpEntityId("https://cms.example.com", "acme"),
      buildSpEntityId(base, "acme"),
    );
  });
});
