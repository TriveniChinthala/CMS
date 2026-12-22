import "./helpers/loadTestEnv.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  installRouteRecorder,
  collectRoutes,
  walkRouterStack,
  matchKey,
  toApiPath,
  loadSpecOperations,
  buildReport,
  formatReport,
  type LiveRoute,
} from "../scripts/check-openapi-coverage.js";
import {
  generateFragment,
  operationKeys,
  alreadyInCanonicalSpec,
} from "../scripts/generate-openapi-fragment.js";

/**
 * The route introspection has to be tested against the REAL app, because the
 * thing it depends on — how Express 5 stores mount paths — is an internal
 * detail that an Express upgrade can change without warning. A test built on a
 * toy router would keep passing while the real report silently emptied out.
 *
 * installRouteRecorder() must run before src/app.ts is imported, so the import
 * is dynamic and happens inside before().
 */

installRouteRecorder();

let app: express.Express;
let prefixes: readonly string[];
let routes: LiveRoute[];

before(async () => {
  const mod = await import("../src/app.js");
  app = mod.default;
  prefixes = mod.API_PREFIXES;
  routes = collectRoutes(app);
});

describe("Express route introspection", () => {
  it("finds a large, plausible route table on the real app", () => {
    // If the Express internals change shape, this collapses to ~0 and fails
    // loudly instead of quietly reporting "everything is documented".
    assert.ok(routes.length > 200, `only found ${routes.length} routes — Express internals changed?`);
    for (const r of routes.slice(0, 50)) {
      assert.match(r.method, /^(GET|PUT|POST|DELETE|PATCH|OPTIONS|HEAD|TRACE)$/);
      assert.ok(r.fullPath.startsWith("/"), `bad path: ${r.fullPath}`);
    }
  });

  it("finds known real routes at their full, mounted paths", () => {
    const keys = new Set(routes.map((r) => matchKey(r.method, r.fullPath)));
    // A top-level route with no sub-mount.
    assert.ok(keys.has("GET /api/healthz"), "GET /api/healthz not found");
    // A route two mounts deep (/api -> /admin -> /teams), which only resolves
    // if the mount-path recorder is working.
    assert.ok(keys.has("GET /api/admin/teams"), "GET /api/admin/teams not found");
    // A parameterised route three mounts deep.
    assert.ok(
      keys.has("GET /api/admin/teams/{}/members"),
      "GET /api/admin/teams/:id/members not found",
    );
    // The DAM public router, mounted outside /api entirely.
    assert.ok(keys.has("GET /dam/shared/{}"), "the public DAM share route not found");
  });

  it("sees every route under BOTH /api and /api/v1 — the alias really is the same router", () => {
    // "/api" is a prefix of "/api/v1", so the plain set must exclude the v1
    // routes explicitly or it double-counts.
    const under = (prefix: string, exclude?: string) =>
      new Set(
        routes
          .filter((r) => r.fullPath === prefix || r.fullPath.startsWith(`${prefix}/`))
          .filter((r) => exclude === undefined || !r.fullPath.startsWith(`${exclude}/`))
          .map((r) => matchKey(r.method, r.fullPath.slice(prefix.length) || "/")),
      );
    const v1 = under("/api/v1");
    const plain = under("/api", "/api/v1");

    assert.ok(v1.size > 200, `only ${v1.size} routes under /api/v1`);
    assert.equal(v1.size, plain.size, "/api and /api/v1 expose different numbers of routes");
    for (const k of plain) {
      assert.ok(v1.has(k), `${k} is reachable under /api but not /api/v1`);
    }
  });

  it("actually serves the same handler at both prefixes", async () => {
    // Not just "the same route table" — the same response. Uses Node's real
    // HTTP stack on an ephemeral port; no route/HTTP test helper exists in
    // this repo, so the server is started and stopped inline.
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const [a, b] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/healthz`),
        fetch(`http://127.0.0.1:${port}/api/v1/healthz`),
      ]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      const [ja, jb] = await Promise.all([a.json(), b.json()]);
      assert.equal((ja as { status: string }).status, "ok");
      assert.equal((jb as { status: string }).status, "ok");

      // An authenticated route: both prefixes must reach the same handler and
      // therefore give the same 401, not a 404 from a missing mount.
      const [pa, pb] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/admin/teams`),
        fetch(`http://127.0.0.1:${port}/api/v1/admin/teams`),
      ]);
      assert.equal(pa.status, pb.status, "/api and /api/v1 disagree on /admin/teams");
      assert.notEqual(pa.status, 404, "/api/admin/teams is not routed at all");

      // The alias did not invent a version namespace: /api/v2/... is treated
      // exactly like any other unrouted /api path. (That is a 401 from the
      // router's auth middleware rather than a 404 — long-standing behaviour
      // for every unmatched /api path, unchanged by adding the alias.)
      const [v2, bogus, outside] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/v2/healthz`),
        fetch(`http://127.0.0.1:${port}/api/definitely-not-a-route`),
        fetch(`http://127.0.0.1:${port}/definitely-not-a-route`),
      ]);
      assert.equal(v2.status, bogus.status, "/api/v2/... is not treated like any other unknown path");
      assert.notEqual(v2.status, 200);
      assert.equal(outside.status, 404, "paths outside every mount still 404");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("walks a hand-built router tree, including array mounts and multiple methods", () => {
    // installRouteRecorder() is global and already installed above.
    const leaf = express.Router();
    leaf.get("/:id", (_req, res) => { res.end(); });
    leaf.delete("/:id", (_req, res) => { res.end(); });

    const mid = express.Router();
    mid.use("/widgets", leaf);
    mid.get("/ping", (_req, res) => { res.end(); });

    const root = express.Router();
    root.use(["/one", "/two"], mid);

    const found = walkRouterStack(
      (root as unknown as { stack: Parameters<typeof walkRouterStack>[0] }).stack,
      "/base",
    ).map((r) => `${r.method} ${r.fullPath}`).sort();

    assert.deepEqual(found, [
      "DELETE /base/one/widgets/:id",
      "DELETE /base/two/widgets/:id",
      "GET /base/one/ping",
      "GET /base/one/widgets/:id",
      "GET /base/two/ping",
      "GET /base/two/widgets/:id",
    ]);
  });
});

describe("coverage matching", () => {
  it("normalizes Express and OpenAPI parameter syntax to the same key", () => {
    assert.equal(matchKey("get", "/admin/teams/:id/members"), "GET /admin/teams/{}/members");
    assert.equal(matchKey("GET", "/admin/teams/{id}/members"), "GET /admin/teams/{}/members");
    // Parameter NAMES differ between code and spec all over this repo; the
    // shape is what decides whether a route is documented.
    assert.equal(
      matchKey("PUT", "/admin/email-templates/:eventType"),
      matchKey("put", "/admin/email-templates/{event_type}"),
    );
    // A trailing slash is not a different route.
    assert.equal(matchKey("GET", "/admin/teams/"), matchKey("GET", "/admin/teams"));
    assert.equal(matchKey("GET", "/"), "GET /");
  });

  it("strips whichever API prefix applies, longest first", () => {
    assert.equal(toApiPath("/api/v1/admin/teams", prefixes), "/admin/teams");
    assert.equal(toApiPath("/api/admin/teams", prefixes), "/admin/teams");
    assert.equal(toApiPath("/api", prefixes), "/");
    assert.equal(toApiPath("/api/v1", prefixes), "/");
    // Not under either mount — the public DAM router.
    assert.equal(toApiPath("/dam/shared/:token", prefixes), null);
    // A path that merely starts with the same letters is not a match.
    assert.equal(toApiPath("/apiary/x", prefixes), null);
  });

  it("folds the /api and /api/v1 duplicates into one operation", () => {
    const live: LiveRoute[] = [
      { method: "GET", fullPath: "/api/healthz", apiPath: null },
      { method: "GET", fullPath: "/api/v1/healthz", apiPath: null },
      { method: "GET", fullPath: "/dam/shared/:token", apiPath: null },
    ];
    const report = buildReport(live, [{ method: "GET", path: "/healthz" }], prefixes);
    assert.equal(report.liveApiOperations.length, 1, "the alias was counted twice");
    assert.deepEqual(report.liveApiOperations[0], { method: "GET", path: "/healthz" });
    assert.equal(report.liveNonApiOperations.length, 1);
    assert.equal(report.undocumented.length, 0);
    assert.equal(report.stale.length, 0);
    assert.equal(report.documentedCount, 1);
    assert.equal(report.versionedAliasPresent, true);
  });

  it("reports routes missing from the spec and spec paths with no route", () => {
    const live: LiveRoute[] = [
      { method: "GET", fullPath: "/api/healthz", apiPath: null },
      { method: "POST", fullPath: "/api/widgets/:id", apiPath: null },
    ];
    const spec = [
      { method: "GET", path: "/healthz" },
      { method: "GET", path: "/long-gone" },
    ];
    const report = buildReport(live, spec, prefixes);
    assert.deepEqual(report.undocumented, [{ method: "POST", path: "/widgets/:id" }]);
    assert.deepEqual(report.stale, [{ method: "GET", path: "/long-gone" }]);
    // Only /api was seen, so the alias is correctly reported as absent.
    assert.equal(report.versionedAliasPresent, false);
  });

  it("parses the real openapi.yaml and reports against the real route table", () => {
    const spec = loadSpecOperations();
    assert.ok(spec.length > 100, `only ${spec.length} spec operations parsed`);
    assert.ok(
      spec.some((s) => s.method === "GET" && s.path === "/healthz"),
      "GET /healthz missing from the spec",
    );

    const report = buildReport(routes, spec, prefixes);
    assert.equal(report.versionedAliasPresent, true, "both mounts should be visible");
    assert.ok(report.liveApiOperations.length > 200);
    assert.ok(report.documentedCount > 100, "the spec should still cover most of the API");
    // The checker is informational; its value is that it finds real gaps, so
    // assert only that it produces a coherent report, not a particular number.
    assert.equal(
      report.documentedCount + report.undocumented.length,
      report.liveApiOperations.length,
    );
    const text = formatReport(report);
    assert.match(text, /OpenAPI coverage report/);
    assert.match(text, /\/api\/v1 alias\s+: wired up/);
  });
});

describe("opt-in @openapi fragment generation", () => {
  it("compiles the annotated routes into a fragment", () => {
    const spec = generateFragment();
    const keys = operationKeys(spec);
    assert.ok(keys.length >= 3, `expected the worked examples, got ${keys.join(", ")}`);
    assert.ok(keys.includes("GET /admin/teams"));
    assert.ok(keys.includes("POST /admin/teams"));
    assert.ok(keys.includes("GET /admin/teams/{id}/members"));

    // Shared component schemas declared in an @openapi block are merged in.
    const schemas = (spec.components as { schemas?: Record<string, unknown> } | undefined)?.schemas;
    assert.ok(schemas?.ReviewerTeam, "ReviewerTeam schema was not collected");
    assert.ok(schemas?.ReviewerTeamMember, "ReviewerTeamMember schema was not collected");

    // It must NOT claim to be the Orval-consumed document.
    assert.notEqual(spec.info.title, "Api");
    assert.deepEqual(
      spec.servers.map((s) => s.url),
      ["/api", "/api/v1"],
      "the fragment should document both mounts",
    );
  });

  it("knows which annotated operations the hand-written spec already covers", () => {
    const spec = generateFragment();
    const { alreadyDocumented, newlyDescribed } = alreadyInCanonicalSpec(spec);
    assert.equal(
      alreadyDocumented.length + newlyDescribed.length,
      operationKeys(spec).length,
      "every annotated operation should be classified exactly once",
    );
  });

  it("annotates routes that genuinely exist in the live route table", () => {
    // An annotation for a route nobody serves would be worse than no
    // annotation at all.
    const live = new Set(
      routes.flatMap((r) => {
        const p = toApiPath(r.fullPath, prefixes);
        return p === null ? [] : [matchKey(r.method, p)];
      }),
    );
    assert.ok(live.size > 0);
    for (const key of operationKeys(generateFragment())) {
      const [method, p] = key.split(" ");
      assert.ok(live.has(matchKey(method, p)), `${key} is annotated but not routed`);
    }
  });
});
