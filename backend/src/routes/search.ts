import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { searchClaims } from "../services/documentSearch.js";
import {
  SavedSearchValidationError,
  createDocumentSavedSearch,
  deleteDocumentSavedSearch,
  listDocumentSavedSearches,
  normaliseFilters,
  normaliseName,
} from "../services/documentSavedSearch.js";
import { writeAudit } from "../services/audit.js";
import {
  canRead,
  getBrandScopeForUser,
  type DocumentRow,
} from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { getDesignerContext, externalDesignerCanAccess } from "../services/designer.js";
import { resolveVisibility } from "../services/documentVisibility.js";
import { listVisibleBinders, resolveBinderAccess, searchBinders } from "../services/documentBinder.js";
import {
  getContentGapQueries,
  getSearchSummary,
  getTopQueries,
  normaliseWindowDays,
} from "../services/searchAnalytics.js";

const router: IRouter = Router();
router.use(requireUser);

const MAX_RESULTS = 8;
/** Binders are a secondary result type in the palette: a short list. */
const MAX_BINDER_RESULTS = 5;

interface DocSearchRow extends DocumentRow {
  current_stage_name: string | null;
}

interface ClaimSearchRow {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  brand_id: number | null;
  brand_name: string | null;
}

// ---------------------------------------------------------------------------
// GET /api/search?q=… — unified global search across documents, claims and
// binders.
// Tenant-scoped (tenantDb wrapper) and permission-aware: documents pass the
// same canRead / brand-DAC / external-designer rules as the documents list;
// claims are tenant master data gated by the same brand-DAC scope, and hidden
// from external designers entirely (they have no claims surface in the UI).
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2) {
    res.json({ documents: [], claims: [], binders: [] });
    return;
  }
  const like = `%${q}%`;

  const userId = req.session.userId!;
  const userRoleIds = (await resolveEffectiveRoles(req.tenantDb!, userId)).effectiveRoleIds;
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);

  // Documents — match number/title, then apply the exact read rules the
  // documents list uses (canRead already folds in brand DAC + designer gate;
  // the extra externalDesignerCanAccess filter mirrors GET /api/documents).
  // canRead runs extra per-row lookups, so the scan is bounded: fetch in
  // batches and stop as soon as MAX_RESULTS visible docs are found or the
  // scan cap is hit. LIMIT/OFFSET are inlined numeric constants because the
  // tenantDb parser rejects parameterized LIMIT.
  const BATCH = 50;
  const MAX_SCANNED = 400;
  const visibleDocs: DocSearchRow[] = [];
  for (let offset = 0; offset < MAX_SCANNED; offset += BATCH) {
    const batch = await req.tenantDb!.all<DocSearchRow>(
      `SELECT d.*,
              (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name
         FROM documents d
        WHERE (d.document_number ILIKE ? OR d.title ILIKE ?)
        ORDER BY d.created_at DESC
        LIMIT ${BATCH} OFFSET ${offset}`,
      [like, like],
    );
    for (const d of batch) {
      if (!(await canRead(req.tenantDb!, userRoleIds, d, userId))) continue;
      if (designerCtx.isExternalDesigner &&
          !(await externalDesignerCanAccess(req.tenantDb!, userRoleIds, d, userId))) continue;
      visibleDocs.push(d);
      if (visibleDocs.length >= MAX_RESULTS) break;
    }
    if (visibleDocs.length >= MAX_RESULTS || batch.length < BATCH) break;
  }
  const documents = visibleDocs.map((d) => ({
    id: d.id,
    document_number: d.document_number,
    title: d.title,
    current_stage_name: d.current_stage_name,
  }));

  // Claims — same claim_text LIKE match as the admin claims list, exposed to
  // any authenticated (non-external-designer) user, brand-DAC filtered.
  let claims: ClaimSearchRow[] = [];
  if (!designerCtx.isExternalDesigner) {
    const where: string[] = ["c.claim_text ILIKE ?"];
    const params: unknown[] = [like];
    const brandScope = await getBrandScopeForUser(req.tenantDb!, userId);
    if (brandScope !== null) {
      if (brandScope.length === 0) {
        where.push("1 = 0");
      } else {
        where.push(`c.brand_id IN (${brandScope.map(() => "?").join(",")})`);
        params.push(...brandScope);
      }
    }
    claims = await req.tenantDb!.all<ClaimSearchRow>(
      `SELECT c.id, c.claim_text, c.claim_type, c.approval_status, c.brand_id,
              (SELECT name FROM brands b WHERE b.id = c.brand_id) AS brand_name
         FROM claims c
        WHERE ${where.join(" AND ")}
        ORDER BY c.created_at DESC
        LIMIT ${MAX_RESULTS}`,
      params,
    );
  }

  // Binders — name match, up to 5, each with its caller-visible recursive
  // document count. Only binders the caller may see (division / private
  // visibility, migration 112) are candidates. External designers have no
  // binder surface (their visibility rule has no predicate form, so counts
  // cannot be computed).
  let binders: Awaited<ReturnType<typeof searchBinders>> = [];
  if (!designerCtx.isExternalDesigner) {
    const visibility = await resolveVisibility(req.tenantDb!, userId, userRoleIds);
    const access = await resolveBinderAccess(req.tenantDb!, userId);
    const rows = await listVisibleBinders(req.tenantDb!, access);
    binders = await searchBinders(req.tenantDb!, visibility, rows, q, MAX_BINDER_RESULTS, access);
  }

  res.json({ documents, claims, binders });
});

// ---------------------------------------------------------------------------
// GET /api/search/claims?q=… — ranked full-text claim search.
//
// Additive: the unified endpoint above keeps its substring (ILIKE) match, which
// is the more forgiving behaviour for the type-ahead it powers. This one uses
// the `claims.search_vector` tsvector from pg-migrations/047 and returns
// relevance-ordered results with a highlighted snippet. Same brand-DAC gate.
// ---------------------------------------------------------------------------
router.get("/claims", async (req: Request, res: Response) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2) { res.json({ claims: [] }); return; }

  const userId = req.session.userId!;
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) { res.json({ claims: [] }); return; }

  const brandScope = await getBrandScopeForUser(req.tenantDb!, userId);
  const limit = Number(req.query.limit);
  const claims = await searchClaims(
    rawDb,
    req.tenantId!,
    q,
    brandScope,
    Number.isInteger(limit) && limit > 0 ? limit : 20,
  );
  res.json({ claims });
});

// ---------------------------------------------------------------------------
// Saved searches for the document full-text / faceted search.
//
// They live in THIS router, not in routes/documents-bulk.ts (which serves the
// search itself at GET /api/documents?q=…), because that router's job is to sit
// in front of routes/documents.ts and claim /documents/bulk/* — bolting a
// saved-search CRUD onto it would widen a router that exists for a routing
// trick. /api/search is already this codebase's home for search-adjacent
// endpoints, it is small and cohesive, and it puts the routes at exactly the
// paths the feature calls for.
//
// Applying a saved search is purely a client concern: the UI re-populates its
// filter controls from the stored `filters` JSON and re-issues the existing
// search request. There is deliberately no "run this saved search" endpoint —
// a second search-execution path is a second place for the visibility rules to
// drift out of step with the first.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Search analytics (Roadmap #124)
//
//   GET /api/search/analytics               — headline numbers + top queries
//   GET /api/search/analytics/content-gaps  — the ranked gap list
//
// Mounted here rather than under /api/analytics because this is search's own
// telemetry: the log is written by the search endpoint, the report is about
// what people typed into it, and /api/search is already this codebase's home
// for search-adjacent endpoints (see the saved-search block below for the same
// reasoning).
//
// Tenant-scoped through req.tenantDb and NOT restricted further, matching
// mission-control and the rest of the analytics surface: it reports SEARCH
// TEXT and counts, never documents, so it cannot disclose content the caller
// could not otherwise read. The one thing it does expose about people is
// `user_count` — how many distinct users ran a query — which is deliberately a
// count and never a list of names: this report exists to find missing content,
// not to audit who was looking for it.
// ---------------------------------------------------------------------------

router.get("/analytics", async (req: Request, res: Response) => {
  const windowDays = normaliseWindowDays(req.query.days);
  const [summary, topQueries] = await Promise.all([
    getSearchSummary(req.tenantDb!, windowDays),
    getTopQueries(req.tenantDb!, { windowDays, limit: Number(req.query.limit) || undefined }),
  ]);
  res.json({ ...summary, top_queries: topQueries });
});

router.get("/analytics/content-gaps", async (req: Request, res: Response) => {
  const windowDays = normaliseWindowDays(req.query.days);
  // `max_results` is a threshold, not a page size — see the service. 0 (the
  // default) is the strict "found nothing at all" reading.
  const maxRaw = Number(req.query.max_results);
  const gaps = await getContentGapQueries(req.tenantDb!, {
    windowDays,
    maxResults: Number.isInteger(maxRaw) && maxRaw >= 0 ? maxRaw : 0,
    limit: Number(req.query.limit) || undefined,
  });
  res.json({
    window_days: windowDays,
    max_results: Number.isInteger(maxRaw) && maxRaw >= 0 ? maxRaw : 0,
    gaps,
    // The denominator the gap list has to be read against: two zero-result
    // searches mean something different in a tenant that ran four searches
    // than in one that ran four thousand.
    summary: await getSearchSummary(req.tenantDb!, windowDays),
  });
});

router.get("/saved", async (req: Request, res: Response) => {
  const savedSearches = await listDocumentSavedSearches(req.tenantDb!, req.session.userId!);
  res.json({ savedSearches });
});

router.post("/saved", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const name = normaliseName(body.name);
    const filters = normaliseFilters(body.filters);
    const saved = await createDocumentSavedSearch(
      req.tenantDb!, req.session.userId!, name, filters,
    );
    res.status(201).json({ savedSearch: saved });
  } catch (e) {
    if (e instanceof SavedSearchValidationError) {
      res.status(400).json({ error: e.code, message: e.message });
      return;
    }
    req.log?.error({ err: (e as Error).message }, "saving a document search failed");
    res.status(500).json({ error: "save_search_failed" });
  }
});

router.delete("/saved/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }

  const removed = await deleteDocumentSavedSearch(req.tenantDb!, req.session.userId!, id);
  if (removed === 0) {
    // Also the answer for an id belonging to another user or another tenant:
    // the delete matches nothing, and saying "not found" leaks nothing about
    // whose row it might have been.
    res.status(404).json({ error: "not_found" });
    return;
  }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "document.saved_search.delete",
    tenantId: req.tenantId ?? null,
    module: "documents",
    targetType: "document_saved_search",
    targetId: id,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api",
  });
  res.status(204).end();
});

export default router;
