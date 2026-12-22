// Shared user-provisioning helpers — single source of truth for temp-password
// generation and email validation, used by routes/admin/users.ts and the
// master-data bulk user uploader.
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Db } from "../db/pg/index";
import type { TenantDb } from "../db/pg/tenantDb";

export const BCRYPT_COST = 10;

const TEMP_PW_LEN = 12;
const TEMP_PW_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZ" + "abcdefghijkmnpqrstuvwxyz" + "23456789" + "!@#$%^&*";

export function genTempPassword(): string {
  const buf = randomBytes(TEMP_PW_LEN);
  let out = "";
  for (let i = 0; i < TEMP_PW_LEN; i++) {
    out += TEMP_PW_ALPHABET[buf[i] % TEMP_PW_ALPHABET.length];
  }
  return out;
}

export function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
}

// ---------------------------------------------------------------------------
// createUser — the single account-creation path
// ---------------------------------------------------------------------------
//
// Extracted from routes/admin/users.ts's POST handler so that SSO just-in-time
// provisioning (services/sso.ts, Roadmap #11) creates accounts through exactly
// the same sequence an admin does, rather than through a second raw INSERT.
//
// That matters for more than tidiness. The admin POST handler accumulated four
// rules that a naive `INSERT INTO users` would silently skip, and every one of
// them is load-bearing:
//
//   * the per-tenant user cap (tenants.max_users, CMS-101) — a JIT path that
//     ignored it would let an IdP mint unlimited accounts past a contractual
//     seat limit, which is precisely the scenario the cap exists for;
//   * email normalisation to lower case, which is what migration 012's
//     UNIQUE (tenant_id, LOWER(email)) index is built on;
//   * the 23505 race fallback behind the SELECT-then-INSERT check;
//   * the CMS-132 rule that a user whose only role is view-only lands on
//     Analytics rather than an empty Tasks queue.
//
// Division membership is mandatory at creation. The admin route validates an
// explicitly supplied list (each id must be an ACTIVE division) and passes it
// in; callers with no opinion pass none and get the tenant's shared "Common"
// division, which getDivisionScopeForUser already treats as visible to
// everyone and which routes/platform.ts provisions for every tenant.
//
// Returns a discriminated result rather than throwing for the expected
// rejections, so the HTTP layer keeps deciding status codes and the SSO layer
// — which has no response body, only a redirect — can map the same outcomes to
// its own ?sso_error= codes without catching typed exceptions.

const VIEW_ONLY_ROLE_SLUG = "stakeholder";

export interface CreateUserInput {
  email: string;
  name: string;
  /** Plaintext; hashed here with BCRYPT_COST. Never stored as given. */
  password: string;
  /** Pre-validated active division ids. Empty/omitted => the Common division. */
  divisionIds?: number[];
  /** Role ids to grant. Ids that do not resolve are skipped, as in the admin route. */
  roleIds?: number[];
  designerType?: string | null;
}

export type CreateUserResult =
  | { ok: true; userId: number }
  | { ok: false; error: "invalid_email" | "name_required" }
  | { ok: false; error: "email_already_exists" }
  | { ok: false; error: "tenant_user_limit_reached"; maxUsers: number }
  | { ok: false; error: "no_division_available" };

export async function createUser(
  tdb: TenantDb,
  rawDb: Db,
  tenantId: number,
  input: CreateUserInput,
): Promise<CreateUserResult> {
  if (!isEmail(input.email)) return { ok: false, error: "invalid_email" };
  if (typeof input.name !== "string" || !input.name.trim()) {
    return { ok: false, error: "name_required" };
  }

  // CMS-101 seat cap. `tenants` is platform-level, not tenant-scoped data, so
  // it is read through the raw handle filtered explicitly by this tenant id —
  // the same reasoning (and the same query) as the admin route.
  const tenantRow = await rawDb.get<{ max_users: number | null }>(
    "SELECT max_users FROM tenants WHERE id = ?",
    [tenantId],
  );
  if (tenantRow?.max_users != null) {
    // Seats are held by enabled users only: users can't be deleted, so
    // disabling one is how a seat is freed.
    const countRow = await tdb.get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE status = 'active'");
    if ((countRow?.c ?? 0) >= tenantRow.max_users) {
      return { ok: false, error: "tenant_user_limit_reached", maxUsers: tenantRow.max_users };
    }
  }

  const normEmail = input.email.trim().toLowerCase();
  const conflict = await tdb.get<{ id: number }>(
    "SELECT id FROM users WHERE LOWER(email) = ?",
    [normEmail],
  );
  if (conflict) return { ok: false, error: "email_already_exists" };

  // Divisions are resolved BEFORE the user row is inserted. A tenant with no
  // active division at all would otherwise leave a freshly created user with
  // no division membership — a state the admin route refuses outright, and one
  // that is harder to notice when it happens on a login redirect.
  let divisionIds = (input.divisionIds ?? []).filter((d) => Number.isFinite(d));
  if (divisionIds.length === 0) {
    const common = await tdb.get<{ id: number }>(
      "SELECT id FROM divisions WHERE slug = 'common' AND status = 'active'",
    );
    if (!common) return { ok: false, error: "no_division_available" };
    divisionIds = [common.id];
  }

  const hash = await bcrypt.hash(input.password, BCRYPT_COST);

  let newId: number;
  try {
    const result = await tdb.run(
      "INSERT INTO users (email, name, password_hash, status, designer_type) VALUES (?, ?, ?, 'active', ?)",
      [normEmail, input.name.trim(), hash, input.designerType ?? null],
    );
    newId = Number(result.lastInsertRowid);
  } catch (err) {
    // Belt-and-suspenders: migration 012 adds UNIQUE (tenant_id, LOWER(email)).
    // If a concurrent insert wins the race after the SELECT check above, the
    // unique index catches it. Two browser tabs starting SSO at once is a
    // realistic way to hit this, so it is not a theoretical branch.
    const e = err as { code?: string };
    if (e.code === "23505") return { ok: false, error: "email_already_exists" };
    throw err;
  }

  for (const divId of divisionIds) {
    await tdb.run(
      "INSERT INTO user_divisions (user_id, division_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
      [newId, divId],
    );
  }

  let hasViewOnlyRole = false;
  let grantedAnyRole = false;
  for (const rid of input.roleIds ?? []) {
    const role = await tdb.get<{ id: number; slug: string }>(
      "SELECT id, slug FROM roles WHERE id = ?",
      [Number(rid)],
    );
    if (!role) continue;
    if (role.slug === VIEW_ONLY_ROLE_SLUG) hasViewOnlyRole = true;
    grantedAnyRole = true;
    await tdb.run(
      "INSERT INTO user_roles (user_id, role_id, scope_json) VALUES (?, ?, ?)",
      [newId, Number(rid), "{}"],
    );
  }

  // CMS-132: the view-only role has nothing actionable on Tasks — start such
  // users on Analytics instead. Guarded by grantedAnyRole so that a caller
  // passing only unresolvable ids cannot trip it.
  if (hasViewOnlyRole && grantedAnyRole) {
    await tdb.run("UPDATE users SET default_landing = 'insights' WHERE id = ?", [newId]);
  }

  return { ok: true, userId: newId };
}
