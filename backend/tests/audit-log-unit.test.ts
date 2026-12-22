import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactValue, fieldChangesFrom, enrichAuditFields, trustedTenantId } from "../src/services/audit.ts";
import { projectRow, projectTenantAuditRow, projectTenantErrorRow, NEVER_TENANT_AUDIT_FIELDS, NEVER_TENANT_ERROR_FIELDS, flagOn, tenantScopedWhere, TENANT_HIDE_SUPERADMIN_AUDIT, TENANT_HIDE_SUPERADMIN_ERROR, tenantHideSuperadminAuditSql } from "../src/services/logAccess.ts";
import { deriveAuditMeta } from "../src/middleware/auditCapture.ts";

describe("audit redact", () => {
  it("strips passwords, tokens, and secrets from nested objects", () => {
    const out = redactValue({
      email: "a@b.com",
      password: "secret123",
      nested: { token: "abc", title: "ok" },
    }) as Record<string, unknown>;
    assert.equal(out.email, "a@b.com");
    assert.equal(out.password, "***REDACTED***");
    const nested = out.nested as Record<string, unknown>;
    assert.equal(nested.token, "***REDACTED***");
    assert.equal(nested.title, "ok");
  });
});

describe("fieldChangesFrom", () => {
  it("returns only changed fields and skips secrets", () => {
    const { changedFields, fieldChanges } = fieldChangesFrom(
      { title: "a", sku_id: 1, password: "old" },
      { title: "b", sku_id: 1, password: "new" },
    );
    assert.deepEqual(changedFields, ["title"]);
    assert.equal(fieldChanges[0]?.old, "a");
    assert.equal(fieldChanges[0]?.new, "b");
  });

  it("captures workflow stage and assignee old → new", () => {
    const { fieldChanges } = fieldChangesFrom(
      { stage: "Draft", stage_id: 1, assignee: "Alice" },
      { stage: "In Review", stage_id: 2, assignee: "Bob" },
    );
    const byField = Object.fromEntries(fieldChanges.map((c) => [c.field, c]));
    assert.equal(byField.stage?.old, "Draft");
    assert.equal(byField.stage?.new, "In Review");
    assert.equal(byField.assignee?.old, "Alice");
    assert.equal(byField.assignee?.new, "Bob");
  });
});

describe("projectRow", () => {
  it("keeps only allow-listed keys plus id", () => {
    const row = { id: 9, action: "x", stack: "nope", ip_address: "1.1.1.1" };
    const out = projectRow(row, ["action"]);
    assert.equal(out.id, 9);
    assert.equal(out.action, "x");
    assert.equal(out.stack, undefined);
    assert.equal(out.ip_address, undefined);
  });

  it("never-tenant field sets include hashes and stacks", () => {
    assert.ok(NEVER_TENANT_AUDIT_FIELDS.has("row_hash"));
    assert.ok(NEVER_TENANT_ERROR_FIELDS.has("stack"));
  });

  it("always includes field_changes on tenant audit rows", () => {
    const row = { id: 1, action: "document.workflow.forward", field_changes: [{ field: "stage", old: "Draft", new: "Review" }], stack: "nope" };
    const out = projectTenantAuditRow(row, ["action"]);
    assert.equal(out.action, "document.workflow.forward");
    assert.ok(Array.isArray(out.field_changes));
    assert.equal(out.stack, undefined);
  });

  it("always includes message and severity on tenant error rows", () => {
    const row = { id: 2, message: "auth.login_failure — a@b.com", severity: "warn", stack: "secret", error_code: "auth.login_failure" };
    const out = projectTenantErrorRow(row, ["id"]);
    assert.equal(out.message, "auth.login_failure — a@b.com");
    assert.equal(out.severity, "warn");
    assert.equal(out.error_code, "auth.login_failure");
    assert.equal(out.stack, undefined);
  });
});

describe("flagOn", () => {
  it("treats 1, true, and string 1 as enabled", () => {
    assert.equal(flagOn(1), true);
    assert.equal(flagOn(true), true);
    assert.equal(flagOn("1"), true);
    assert.equal(flagOn(0), false);
    assert.equal(flagOn(false), false);
    assert.equal(flagOn(null), false);
  });
});

describe("enrichAuditFields", () => {
  it("fills module, entity label, and actor from action and after payload", () => {
    const out = enrichAuditFields({
      actorType: "admin",
      action: "auth.login_success",
      actorId: 1,
      after: { email: "superadmin@sciagen.ai", name: "Super Admin" },
    });
    assert.equal(out.module, "auth");
    assert.equal(out.actorUsername, "superadmin@sciagen.ai");
    assert.equal(out.actorDisplayName, "Super Admin");
    assert.equal(out.actorRole, "super-admin");
    assert.equal(out.entityLabel, "Super Admin");
  });

  it("labels audit.view as Audit Log", () => {
    const out = enrichAuditFields({
      actorType: "admin",
      action: "audit.view",
      module: "platform",
    });
    assert.equal(out.entityLabel, "Audit Log");
    assert.equal(out.module, "platform");
  });

  it("uses document_number as entity label", () => {
    const out = enrichAuditFields({
      actorType: "user",
      action: "document.workflow.forward",
      module: "workflow",
      after: { document_number: "MKT-0001", title: "Leaflet", stage: "In Review" },
    });
    assert.equal(out.entityLabel, "MKT-0001");
    assert.equal(out.module, "workflow");
  });
});

describe("tenant isolation", () => {
  it("trustedTenantId ignores after.tenant_id from a request body", () => {
    const id = trustedTenantId({
      tenantId: undefined,
      after: { tenant_id: 99 },
    } as { tenantId?: number });
    assert.equal(id, null);
    assert.equal(trustedTenantId({ tenantId: 7 }), 7);
    assert.equal(trustedTenantId({ tenantId: 0 }), null);
  });

  it("tenantScopedWhere always pins tenant_id and rejects invalid ids", () => {
    const w = tenantScopedWhere(10, ["action = ?"], ["x"]);
    assert.match(w.sql, /tenant_id = \? AND tenant_id IS NOT NULL/);
    assert.deepEqual(w.params, [10, "x"]);
    assert.doesNotMatch(w.sql, /OR tenant_id IS NULL/);
    assert.throws(() => tenantScopedWhere(0));
    assert.throws(() => tenantScopedWhere("12;drop"));
  });

  it("tenant log hide clauses drop super-admin actors", () => {
    assert.match(TENANT_HIDE_SUPERADMIN_AUDIT, /actor_type/);
    assert.match(TENANT_HIDE_SUPERADMIN_AUDIT, /super-admin/);
    assert.match(TENANT_HIDE_SUPERADMIN_AUDIT, /platform/);
    assert.match(TENANT_HIDE_SUPERADMIN_ERROR, /actor_type/);
    assert.doesNotMatch(TENANT_HIDE_SUPERADMIN_ERROR, /module/);
    assert.match(tenantHideSuperadminAuditSql("sal"), /sal\.actor_type/);
    assert.match(tenantHideSuperadminAuditSql("sal"), /sal\.module/);
  });
});

describe("deriveAuditMeta", () => {
  it("maps document PATCH to an update action", () => {
    const m = deriveAuditMeta("PATCH", "/api/documents/12");
    assert.equal(m.module, "documents");
    assert.match(m.action, /update|documents/);
  });
});
