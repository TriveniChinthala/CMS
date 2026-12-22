/**
 * DEFAULT DENY for external agency users across the entire internal API.
 *
 * Innovation Feature 7's most important single line of defence.
 *
 * -------------------------------------------------------------------------
 * WHY A GLOBAL GATE RATHER THAN PER-ROUTE CHECKS
 * -------------------------------------------------------------------------
 * The alternative — adding "and not an agency user" to each of the ~40 internal
 * routers — fails the moment anyone adds route number 41 without remembering.
 * A forgotten check on one route out of dozens is exactly how an external
 * contractor ends up inside internal MLR data.
 *
 * So this is inverted: an agency user is refused EVERYTHING except a short,
 * explicit allowlist of paths they genuinely need. A new internal route is
 * closed to agencies the instant it is written, with no action required from
 * its author. Opening something to agencies is a deliberate edit to this file,
 * which is the change a reviewer should have to see.
 *
 * -------------------------------------------------------------------------
 * ALLOWLIST
 * -------------------------------------------------------------------------
 *  /portal/agency/**  the dedicated agency surface (routes/portal/agency.ts)
 *  /auth/**           login, logout, session — they must be able to sign in
 *  /me                their own profile
 *  /notifications/**  their own notifications
 *  /health, /version  unauthenticated infrastructure endpoints
 *
 * Note what is NOT on the list: /portal (the DAM Brand Portal) is an INTERNAL
 * brand surface and is deliberately excluded — only the /portal/agency subtree
 * is allowed, and the matcher below requires the `/agency` segment explicitly
 * rather than prefix-matching `/portal`.
 *
 * -------------------------------------------------------------------------
 * FAIL CLOSED
 * -------------------------------------------------------------------------
 * If the agency-user lookup fails for any reason, isAgencyUser() returns true
 * and the request is refused. A database hiccup must degrade to "the external
 * user sees nothing", never to "the external user sees everything".
 */

import type { Request, Response, NextFunction } from "express";
import { db } from "../db/pg/index.js";
import { isAgencyUser } from "../services/agency/agency-service.js";

/**
 * Paths an agency user MAY reach, matched against the API-prefix-stripped path
 * (so `/api/portal/agency/x` and `/api/v1/portal/agency/x` both arrive here as
 * `/portal/agency/x`).
 */
const ALLOWED = [
  /^\/portal\/agency(\/|$)/,
  /^\/auth(\/|$)/,
  /^\/me(\/|$)/,
  /^\/notifications(\/|$)/,
  /^\/health(\/|$)/,
  /^\/version(\/|$)/,
  /^\/app-version(\/|$)/,
];

function isAllowed(path: string): boolean {
  return ALLOWED.some((re) => re.test(path));
}

export async function blockAgencyUsers(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  // Not a signed-in tenant user — nothing to restrict here. Unauthenticated
  // requests are handled by each route's own requireUser.
  const userId = req.session?.userId;
  const tenantId = req.session?.tenantId;
  if (req.session?.userType !== "user" || !userId || !tenantId) {
    next();
    return;
  }

  // `req.path` inside a router mounted at /api is already prefix-stripped.
  if (isAllowed(req.path)) {
    next();
    return;
  }

  if (await isAgencyUser(db, tenantId, userId)) {
    // 403, not 404: the caller is authenticated and the path exists — this is
    // a refusal of authority, which is what a 403 means. (Within the portal,
    // an unassigned DOCUMENT is a 404 instead — see assertDocumentAssigned's
    // note on why confirming a document's existence to an outside agency is
    // itself a small leak.)
    res.status(403).json({
      error: "agency_user_forbidden",
      message: "Agency accounts can only use the agency portal.",
    });
    return;
  }

  next();
}
