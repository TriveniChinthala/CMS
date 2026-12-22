import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";
import pg from "pg";
import {
  TEST_URL,
  ensurePgMigrations,
  makeDb,
  truncateAllTenants,
} from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import agentStudioRouter from "../src/routes/agentStudio.js";
import { ensureAgentToolRegistry } from "../src/services/agentStudio/toolSeed.js";
import { validateWorkflowYaml } from "../src/services/agentStudio/agents.js";

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});
const REF_FIXTURES_DIR =
  process.env.AGENT_STUDIO_REFERENCE_FIXTURES ??
  "C:\\Users\\Chinthala Triveni\\CMS_Agent_Reusable_Tools\\CMS_Agent_Integration_Local\\foundation\\fixtures";
const REF_WORKFLOWS_DIR =
  process.env.AGENT_STUDIO_REFERENCE_WORKFLOWS ??
  "C:\\Users\\Chinthala Triveni\\CMS_Agent_Reusable_Tools\\CMS_Agent_Integration_Local\\fixtures";

const SINGLE_TOOL_YAML = `agent: pdf-only-agent
schema_version: 1
version: 1
description: Single-tool PDF extraction workflow
trigger:
  type: manual
  feature: standalone_pdf
inputs:
  file: DocumentRef
steps:
  - id: extract
    type: pdf_extract
    tool_version: "2.0.0"
    config:
      ocr: auto
      max_pages: 50
    input:
      document: \${inputs.file}
outputs:
  document: \${extract.output.document}
`;

const MULTI_TOOL_YAML = `agent: pi-extractor
schema_version: 1
version: 1
description: Multi-tool PDF to PI sections workflow
trigger:
  type: upload
  feature: pi_extraction
inputs:
  file: DocumentRef
steps:
  - id: extract
    type: pdf_extract
    tool_version: "2.0.0"
    config:
      ocr: auto
      max_pages: 120
    input:
      document: \${inputs.file}
  - id: sections
    type: pi_section_extract
    tool_version: "2.0.0"
    config:
      granularity: sub
    input:
      document: \${extract.output.document}
      layout: \${extract.output.layout}
outputs:
  sections: \${sections.output.sections}
`;

let t1 = 0;
let t2 = 0;
let u1Admin = 0;
let u1Author = 0;
let u1Viewer = 0;
let u2Admin = 0;

let actor = { userId: 0, tenantId: 0 };
let server: http.Server;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const r = req as unknown as Record<string, unknown>;
    r.session = {
      userType: "user",
      userId: actor.userId,
      tenantId: actor.tenantId,
      passwordChangedAt: null,
      id: `s-${Math.random()}`,
      destroy: (cb: () => void) => cb(),
    };
    r.log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/agent-studio", agentStudioRouter);
  return app;
}

async function api(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}/api/agent-studio${urlPath}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe("Agent Studio Phase B — C08 Agent Management APIs & Validation Parity", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const db = makeDb(pool);
    await ensureAgentToolRegistry(db);

    const r1 = await db.get<{ id: number }>(
      "INSERT INTO tenants (name, slug, status) VALUES ('C08 T1', 'c08-t1', 'active') RETURNING id",
    );
    const r2 = await db.get<{ id: number }>(
      "INSERT INTO tenants (name, slug, status) VALUES ('C08 T2', 'c08-t2', 'active') RETURNING id",
    );
    t1 = r1!.id;
    t2 = r2!.id;

    const seedTenant = async (tid: number, tag: string) => {
      const tdb = getTenantDb(db, tid);
      const id = async (sql: string, p: unknown[] = []) =>
        Number((await tdb.run(sql, p)).lastInsertRowid);
      const roleAdmin = await id(
        "INSERT INTO roles (name, slug, is_system) VALUES ('Tenant Admin', 'tenant-admin', 1)",
      );
      const roleAuthor = await id(
        "INSERT INTO roles (name, slug, is_system) VALUES ('Author', 'author', 0)",
      );
      const roleStakeholder = await id(
        "INSERT INTO roles (name, slug, is_system) VALUES ('Stakeholder', 'stakeholder', 0)",
      );
      const admin = await id(
        `INSERT INTO users (email, password_hash, name, status) VALUES ('admin@${tag}.com', 'x', 'Admin', 'active')`,
      );
      const author = await id(
        `INSERT INTO users (email, password_hash, name, status) VALUES ('author@${tag}.com', 'x', 'Author', 'active')`,
      );
      const viewer = await id(
        `INSERT INTO users (email, password_hash, name, status) VALUES ('view@${tag}.com', 'x', 'Viewer', 'active')`,
      );
      await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [
        admin,
        roleAdmin,
      ]);
      await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [
        author,
        roleAuthor,
      ]);
      await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [
        viewer,
        roleStakeholder,
      ]);
      return { admin, author, viewer };
    };

    const s1 = await seedTenant(t1, "t1");
    const s2 = await seedTenant(t2, "t2");
    u1Admin = s1.admin;
    u1Author = s1.author;
    u1Viewer = s1.viewer;
    u2Admin = s2.admin;

    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await truncateAllTenants(pool).catch(() => undefined);
    await pool.end();
    await appPool.end().catch(() => undefined);
  });

  it("matches Python/AJV parity across all canonical YAML reference fixtures", async () => {
    const db = makeDb(pool);
    const positive = [
      path.join(REF_FIXTURES_DIR, "valid_harvest_claims.yaml"),
      path.join(REF_FIXTURES_DIR, "valid_pi_extraction.yaml"),
      path.join(REF_WORKFLOWS_DIR, "workflow_pdf_to_pi_sections.yaml"),
      path.join(REF_WORKFLOWS_DIR, "workflow_first_four_tools.yaml"),
    ];
    for (const file of positive) {
      assert.ok(
        fs.existsSync(file),
        `Required reference fixture missing: ${file}`,
      );
      const yamlText = fs.readFileSync(file, "utf8");
      const res = await validateWorkflowYaml(db, yamlText, {
        requireToolVersion: true,
      });
      assert.equal(
        res.valid,
        true,
        `Expected ${path.basename(file)} to be valid, got ${JSON.stringify(res)}`,
      );
    }

    const negative = [
      "invalid_duplicate_key.yaml",
      "invalid_duplicate_step.yaml",
      "invalid_forward_ref.yaml",
      "invalid_non_json_date.yaml",
      "invalid_structure.yaml",
      "invalid_unsafe_when.yaml",
      "invalid_yaml_tag.yaml",
    ];
    for (const name of negative) {
      const file = path.join(REF_FIXTURES_DIR, name);
      assert.ok(fs.existsSync(file), "Required reference fixture missing: " + file);
      const yamlText = fs.readFileSync(file, "utf8");
      const res = await validateWorkflowYaml(db, yamlText, {
        requireToolVersion: true,
      });
      assert.equal(res.valid, false, `Expected ${name} to fail validation`);
    }
  });

  it("returns active tool catalog and rejects unauthorized users", async () => {
    actor = { userId: u1Author, tenantId: t1 };
    assert.equal((await api("GET", "/tools")).status, 403);

    actor = { userId: u1Viewer, tenantId: t1 };
    assert.equal((await api("GET", "/tools")).status, 403);

    actor = { userId: u1Admin, tenantId: t1 };
    const listRes = await api("GET", "/tools");
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.tools.length, 11);

    const one = await api("GET", "/tools/pdf_extract/2.0.0");
    assert.equal(one.status, 200);
    assert.ok(one.body.tool.input_schema);
    assert.ok(one.body.tool.output_schema);
    assert.ok(one.body.tool.config_schema);

    assert.equal((await api("GET", "/tools/human_approval/1.0.0")).status, 404);
  });

  it("rejects invalid tool versions, invalid config schemas, and unsafe expressions", async () => {
    actor = { userId: u1Admin, tenantId: t1 };
    const badVersion = await api("POST", "/validate", {
      yaml_spec: SINGLE_TOOL_YAML.replace(
        'tool_version: "2.0.0"',
        'tool_version: "9.9.9"',
      ),
    });
    assert.equal(badVersion.status, 200);
    assert.equal(badVersion.body.valid, false);
    assert.match(
      badVersion.body.semantic_errors.join(" "),
      /unregistered tool version/,
    );

    const badConfig = await api("POST", "/validate", {
      yaml_spec: SINGLE_TOOL_YAML.replace("max_pages: 50", "max_pages: 0"),
    });
    assert.equal(badConfig.status, 200);
    assert.equal(badConfig.body.valid, false);
    assert.match(badConfig.body.semantic_errors.join(" "), /config/);

    const badWhen = await api("POST", "/validate", {
      yaml_spec: MULTI_TOOL_YAML.replace(
        "    input:\n      document: ${extract.output.document}",
        '    when: "${extract.output.__class__ == 1}"\n    input:\n      document: ${extract.output.document}',
      ),
    });
    assert.equal(badWhen.status, 200);
    assert.equal(badWhen.body.valid, false);
    assert.match(badWhen.body.semantic_errors.join(" "), /Private\/dunder/);
  });

  it("supports agent CRUD, single/multi-tool drafts, immutable publishing, bindings, models, prompts, and cross-tenant isolation", async () => {
    actor = { userId: u1Admin, tenantId: t1 };

    // 1. Create single-tool agent
    const createdSingle = await api("POST", "/agents", {
      slug: "pdf-only-agent",
      name: "PDF Only",
      description: "Extracts PDF layout",
    });
    assert.equal(createdSingle.status, 201);
    const singleId = createdSingle.body.agent.id as string;

    const draftSingle = await api("POST", `/agents/${singleId}/versions`, {
      yaml_spec: SINGLE_TOOL_YAML,
    });
    assert.equal(draftSingle.status, 201);
    assert.equal(draftSingle.body.version.status, "draft");

    // Edit draft
    const updatedDraft = await api(
      "PUT",
      `/agents/${singleId}/versions/${draftSingle.body.version.id}`,
      {
        yaml_spec: SINGLE_TOOL_YAML.replace("max_pages: 50", "max_pages: 75"),
      },
    );
    assert.equal(updatedDraft.status, 200);

    // Publish
    const pubSingle = await api(
      "POST",
      `/agents/${singleId}/versions/${draftSingle.body.version.id}/publish`,
      {},
    );
    assert.equal(pubSingle.status, 200);
    assert.equal(pubSingle.body.version.status, "published");

    // Cannot edit published version
    const editPub = await api(
      "PUT",
      `/agents/${singleId}/versions/${draftSingle.body.version.id}`,
      {
        yaml_spec: SINGLE_TOOL_YAML,
      },
    );
    assert.equal(editPub.status, 409);
    assert.equal(editPub.body.error, "version_immutable");

    // 2. Create multi-tool agent + v1 published + v2 draft
    const createdMulti = await api("POST", "/agents", {
      slug: "pi-extractor",
      name: "PI Extractor",
    });
    assert.equal(createdMulti.status, 201);
    const multiId = createdMulti.body.agent.id as string;

    const v1 = await api("POST", `/agents/${multiId}/versions`, {
      yaml_spec: MULTI_TOOL_YAML,
    });
    assert.equal(v1.status, 201);
    const v2Draft = await api("POST", `/agents/${multiId}/versions`, {
      yaml_spec: MULTI_TOOL_YAML.replace(
        "granularity: sub",
        "granularity: top",
      ),
    });
    assert.equal(v2Draft.status, 201);
    assert.equal(v2Draft.body.version.version, 2);
    assert.equal(v2Draft.body.version.spec_json.version, 2);
    assert.match(v2Draft.body.version.yaml_spec, /version: 2/);

    // Binding unpublished draft must fail with 409
    // Generic binding semantics use an unsupported feature key: the AI Playground
    // features (pi_extraction, harvest_claims) additionally require a compatible spec.
    const bindDraft = await api("PUT", "/bindings/synthetic_feature", {
      agent_id: multiId,
      agent_version_id: v1.body.version.id,
    });
    assert.equal(bindDraft.status, 409);
    assert.equal(bindDraft.body.error, "version_not_published");

    // Publish v1 and bind, then replace binding with published v2
    await api(
      "POST",
      `/agents/${multiId}/versions/${v1.body.version.id}/publish`,
      {},
    );
    const bind1 = await api("PUT", "/bindings/synthetic_feature", {
      agent_id: multiId,
      agent_version_id: v1.body.version.id,
    });
    assert.equal(bind1.status, 200);

    await api(
      "POST",
      `/agents/${multiId}/versions/${v2Draft.body.version.id}/publish`,
      {},
    );
    const bind2 = await api("PUT", "/bindings/synthetic_feature", {
      agent_id: multiId,
      agent_version_id: v2Draft.body.version.id,
    });
    assert.equal(bind2.status, 200);
    assert.equal(bind2.body.replaced_binding_id, bind1.body.binding.id);

    const activeBindings = await api("GET", "/bindings?active_only=true");
    assert.equal(activeBindings.status, 200);
    assert.equal(activeBindings.body.bindings.length, 1);
    assert.equal(
      activeBindings.body.bindings[0].agent_version_id,
      v2Draft.body.version.id,
    );

    // Model aliases & prompts
    const m1 = await api("POST", "/models", {
      alias: "default-large",
      model_id: "claude-sonnet-5-5",
      max_tokens_limit: 4096,
    });
    assert.equal(m1.status, 201);
    assert.equal(m1.body.model.version, 1);

    const p1 = await api("POST", "/prompts", {
      prompt_key: "claim_extraction_sys",
      system_prompt: "Extract verifiable pharmaceutical claims.",
    });
    assert.equal(p1.status, 201);
    assert.equal(p1.body.prompt.version, 1);

    // Cross-tenant isolation: T2 admin cannot read or mutate T1 agent
    actor = { userId: u2Admin, tenantId: t2 };
    assert.equal((await api("GET", `/agents/${multiId}`)).status, 404);
    assert.equal(
      (await api("PATCH", `/agents/${multiId}`, { name: "Hijack" })).status,
      404,
    );
    assert.equal(
      (
        await api("PUT", "/bindings/synthetic_feature", {
          agent_id: multiId,
          agent_version_id: v2Draft.body.version.id,
        })
      ).status,
      404,
    );
    assert.equal((await api("GET", "/agents")).body.agents.length, 0);

    // Verify audit entries were recorded
    const auditCount = await pool.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM public.system_audit_log WHERE action LIKE 'agent%'",
    );
    assert.ok(Number(auditCount.rows[0]!.n) >= 6);
  });
});
