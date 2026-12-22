/**
 * Distribution lists — a named, reusable, CHANNEL-AGNOSTIC audience.
 *
 * NOT A REPLACEMENT FOR email_distribution_lists (migration 090)
 * -------------------------------------------------------------
 * That table is email-only: a row IS an address, and its
 * UNIQUE (list_id, email) is what stops a campaign mailing the same prescriber
 * twice. This one addresses members that frequently have no email at all — a
 * ROLE ("every Medical Reviewer"), a COUNTRY SPOC, a field rep identified by
 * user id, a CRM account key. Collapsing the two would have meant either
 * inventing addresses for members that do not have them or dropping 090's
 * constraint. Both tables stay; the publish engine reads this one.
 *
 * MEMBER TYPES ARE A CLOSED SET, because publish-engine.ts has to RESOLVE each
 * one into concrete recipients, and a member type it cannot resolve is a
 * silently-empty audience — the worst possible failure for a distribution
 * feature, since it looks exactly like success.
 *
 *   user     — member_id -> users.id. Name/email resolved at publish time.
 *   role     — member_id -> roles.id. Expands to every holder AT PUBLISH TIME,
 *              not at add time: that is the entire point of naming a role
 *              rather than pasting its current membership.
 *   country  — country_code only. Resolves to the MARKET, not to people: this
 *              schema has no per-user country (see resolveListMembers).
 *   external — free-text name/email for a contact with no account here.
 *
 * DYNAMIC LISTS ARE STORED BUT NOT YET EVALUATED. `list_type='dynamic'` with
 * `dynamic_rules` is accepted and round-trips, and resolveListMembers treats a
 * dynamic list as its static members plus nothing else. Saying so here rather
 * than implementing a half-working rule engine: the spec asks for the column,
 * and a rule language that silently matched the wrong people would be worse
 * than one that is honestly inert. The API reports `dynamic_unevaluated: true`
 * so the UI can say so too.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";

export const MAX_LIST_NAME = 200;
export const MAX_MEMBERS_PER_LIST = 50_000;

export const MEMBER_TYPES = ["user", "role", "country", "external"] as const;
export type MemberType = (typeof MEMBER_TYPES)[number];

export interface DistributionListRow {
  id: number;
  tenant_id: number;
  name: string;
  description: string | null;
  list_type: string;
  dynamic_rules: unknown;
  is_active: boolean;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export interface DistributionListMemberRow {
  id: number;
  list_id: number;
  member_type: string;
  member_id: number | null;
  member_name: string | null;
  member_email: string | null;
  country_code: string | null;
  added_at: string;
}

const LIST_COLS = `
  id, tenant_id, name, description, list_type, dynamic_rules,
  is_active, created_by, created_at, updated_at`;

const MEMBER_COLS = `
  id, list_id, member_type, member_id, member_name, member_email,
  country_code, added_at`;

export type DistributionListErrorCode =
  | "name_required"
  | "name_too_long"
  | "duplicate_name"
  | "list_not_found"
  | "member_not_found"
  | "invalid_member_type"
  | "member_identity_required"
  | "invalid_email"
  | "list_full";

export class DistributionListError extends Error {
  constructor(
    public readonly code: DistributionListErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "DistributionListError";
  }
}

/**
 * Deliberately permissive, matching services/emailDistribution.ts's own check:
 * one @, no whitespace, a dot in the domain. Stricter regexes reject valid
 * addresses (plus-addressing, new TLDs, internationalised domains) far more
 * often than they catch real typos, and the transport reports a genuinely bad
 * address per-recipient anyway.
 */
export function isPlausibleEmail(raw: string): boolean {
  const s = raw.trim();
  if (s.length === 0 || s.length > 320) return false;
  if (/\s/.test(s)) return false;
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@")) return false;
  const domain = s.slice(at + 1);
  return domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".");
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export async function listDistributionLists(
  tdb: TenantDb,
  opts: { activeOnly?: boolean } = {},
): Promise<Array<DistributionListRow & { member_count: number }>> {
  // The member count comes from a correlated subquery rather than a LEFT JOIN
  // + GROUP BY: distribution_list_members carries no tenant_id (it is scoped
  // through its parent list), so joining it would put an un-scopable table into
  // a query the tenantDb rewriter otherwise handles cleanly.
  return tdb.all<DistributionListRow & { member_count: number }>(
    `SELECT ${LIST_COLS},
            (SELECT COUNT(*)::int FROM distribution_list_members m
              WHERE m.list_id = distribution_lists.id) AS member_count
       FROM distribution_lists
      ${opts.activeOnly ? "WHERE is_active = true" : ""}
      ORDER BY name`,
  );
}

export async function getDistributionList(
  tdb: TenantDb,
  id: number,
): Promise<DistributionListRow | null> {
  const row = await tdb.get<DistributionListRow>(
    `SELECT ${LIST_COLS} FROM distribution_lists WHERE id = ?`, [id],
  );
  return row ?? null;
}

export async function createDistributionList(
  tdb: TenantDb,
  input: {
    name: unknown;
    description?: unknown;
    list_type?: unknown;
    dynamic_rules?: unknown;
    createdBy: number;
  },
): Promise<DistributionListRow> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new DistributionListError("name_required", "A list name is required.");
  if (name.length > MAX_LIST_NAME) {
    throw new DistributionListError("name_too_long", `Name must be ${MAX_LIST_NAME} characters or fewer.`);
  }

  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM distribution_lists WHERE lower(name) = lower(?)", [name],
  );
  if (existing) {
    throw new DistributionListError("duplicate_name", `A list named '${name}' already exists.`);
  }

  const listType = input.list_type === "dynamic" ? "dynamic" : "static";
  const row = await tdb.get<DistributionListRow>(
    `INSERT INTO distribution_lists (name, description, list_type, dynamic_rules, created_by)
     VALUES (?, ?, ?, ?, ?)
     RETURNING ${LIST_COLS}`,
    [
      name,
      typeof input.description === "string" ? input.description.trim() || null : null,
      listType,
      input.dynamic_rules == null ? null : JSON.stringify(input.dynamic_rules),
      input.createdBy,
    ],
  );
  return row!;
}

export async function updateDistributionList(
  tdb: TenantDb,
  id: number,
  input: Record<string, unknown>,
): Promise<DistributionListRow> {
  const existing = await getDistributionList(tdb, id);
  if (!existing) throw new DistributionListError("list_not_found");

  const sets: string[] = [];
  const params: unknown[] = [];

  if ("name" in input) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new DistributionListError("name_required", "A list name is required.");
    if (name.length > MAX_LIST_NAME) {
      throw new DistributionListError("name_too_long", `Name must be ${MAX_LIST_NAME} characters or fewer.`);
    }
    const clash = await tdb.get<{ id: number }>(
      "SELECT id FROM distribution_lists WHERE lower(name) = lower(?) AND id != ?", [name, id],
    );
    if (clash) throw new DistributionListError("duplicate_name", `A list named '${name}' already exists.`);
    sets.push("name = ?"); params.push(name);
  }
  if ("description" in input) {
    sets.push("description = ?");
    params.push(typeof input.description === "string" ? input.description.trim() || null : null);
  }
  if ("list_type" in input) {
    sets.push("list_type = ?");
    params.push(input.list_type === "dynamic" ? "dynamic" : "static");
  }
  if ("dynamic_rules" in input) {
    sets.push("dynamic_rules = ?");
    params.push(input.dynamic_rules == null ? null : JSON.stringify(input.dynamic_rules));
  }
  if ("is_active" in input) {
    sets.push("is_active = ?");
    params.push(input.is_active === true || input.is_active === "true");
  }

  if (sets.length === 0) return existing;
  sets.push("updated_at = NOW()");
  params.push(id);

  const row = await tdb.get<DistributionListRow>(
    `UPDATE distribution_lists SET ${sets.join(", ")} WHERE id = ? RETURNING ${LIST_COLS}`,
    params,
  );
  return row!;
}

/**
 * A real DELETE, unlike a channel's.
 *
 * The difference is what holds a reference. A channel id is stamped on every
 * historical publication_records row, so deleting one would damage the market
 * record. A list id is NOT: publish-engine.ts resolves a list into
 * publication_recipients rows and denormalises the name and address onto each
 * one at publish time, precisely so the history survives the list being
 * retired. Nothing points back here, so nothing breaks — the same arrangement
 * migration 090 documents for email_sends.list_id.
 */
export async function deleteDistributionList(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getDistributionList(tdb, id);
  if (!existing) throw new DistributionListError("list_not_found");
  // Members cascade via the FK's ON DELETE CASCADE.
  await tdb.run("DELETE FROM distribution_lists WHERE id = ?", [id]);
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

/**
 * distribution_list_members has NO tenant_id (see migration 091), so it is not
 * in TENANT_SCOPED_TABLES and the rewriter injects nothing. Every function
 * below therefore establishes tenancy by loading the parent list through the
 * tenant-scoped `tdb` FIRST and refusing when it is not visible. That check is
 * not decoration: without it, a list id from another tenant would read and
 * write that tenant's audience.
 */
async function requireList(tdb: TenantDb, listId: number): Promise<DistributionListRow> {
  const list = await getDistributionList(tdb, listId);
  if (!list) throw new DistributionListError("list_not_found");
  return list;
}

export async function listMembers(
  tdb: TenantDb,
  listId: number,
): Promise<DistributionListMemberRow[]> {
  await requireList(tdb, listId);
  return tdb.all<DistributionListMemberRow>(
    `SELECT ${MEMBER_COLS} FROM distribution_list_members
      WHERE list_id = ? ORDER BY member_type, member_name, id`,
    [listId],
  );
}

export interface MemberInput {
  member_type?: unknown;
  member_id?: unknown;
  member_name?: unknown;
  member_email?: unknown;
  country_code?: unknown;
}

export interface AddMembersResult {
  added: DistributionListMemberRow[];
  duplicates: number;
  invalid: Array<{ index: number; reason: string }>;
}

/**
 * Bulk add, with PER-MEMBER outcomes rather than whole-batch failure.
 *
 * An audience is built by pasting a spreadsheet. A 400 on a 500-row paste with
 * no indication of which row is wrong is unusable, so each entry is reported
 * as added, duplicate or invalid and the rest still land. Same contract
 * services/emailDistribution.ts's addRecipients states.
 */
export async function addMembers(
  tdb: TenantDb,
  listId: number,
  entries: MemberInput[],
): Promise<AddMembersResult> {
  await requireList(tdb, listId);

  const countRow = await tdb.get<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM distribution_list_members WHERE list_id = ?", [listId],
  );
  let current = countRow?.n ?? 0;

  const added: DistributionListMemberRow[] = [];
  const invalid: Array<{ index: number; reason: string }> = [];
  let duplicates = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (current >= MAX_MEMBERS_PER_LIST) {
      invalid.push({ index: i, reason: "list_full" });
      continue;
    }

    const type = typeof e.member_type === "string" ? e.member_type.trim() : "";
    if (!(MEMBER_TYPES as readonly string[]).includes(type)) {
      invalid.push({ index: i, reason: "invalid_member_type" });
      continue;
    }

    const memberId = Number.isInteger(Number(e.member_id)) && Number(e.member_id) > 0
      ? Number(e.member_id) : null;
    const email = typeof e.member_email === "string" ? e.member_email.trim().toLowerCase() : null;
    const name = typeof e.member_name === "string" ? e.member_name.trim() || null : null;
    const country = typeof e.country_code === "string" ? e.country_code.trim().toUpperCase() || null : null;

    // Each member type has a different idea of what identifies a member. A row
    // that identifies nobody is the silently-empty-audience failure this
    // module's header warns about, so it is rejected rather than stored.
    if ((type === "user" || type === "role") && memberId === null) {
      invalid.push({ index: i, reason: "member_identity_required" });
      continue;
    }
    if (type === "country" && country === null) {
      invalid.push({ index: i, reason: "member_identity_required" });
      continue;
    }
    if (type === "external") {
      if (!email) { invalid.push({ index: i, reason: "member_identity_required" }); continue; }
      if (!isPlausibleEmail(email)) { invalid.push({ index: i, reason: "invalid_email" }); continue; }
    }
    if (email && !isPlausibleEmail(email)) {
      invalid.push({ index: i, reason: "invalid_email" });
      continue;
    }

    // The table's UNIQUE (list_id, member_type, member_id) does not bite when
    // member_id IS NULL — Postgres treats NULLs as distinct — so external and
    // country members need their duplicate check here, by their own identity.
    const existing = memberId !== null
      ? await tdb.get<{ id: number }>(
          `SELECT id FROM distribution_list_members
            WHERE list_id = ? AND member_type = ? AND member_id = ?`,
          [listId, type, memberId])
      : type === "external"
        ? await tdb.get<{ id: number }>(
            `SELECT id FROM distribution_list_members
              WHERE list_id = ? AND member_type = 'external' AND lower(member_email) = ?`,
            [listId, email])
        : await tdb.get<{ id: number }>(
            `SELECT id FROM distribution_list_members
              WHERE list_id = ? AND member_type = ? AND country_code = ?`,
            [listId, type, country]);
    if (existing) { duplicates++; continue; }

    const row = await tdb.get<DistributionListMemberRow>(
      `INSERT INTO distribution_list_members
         (list_id, member_type, member_id, member_name, member_email, country_code)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING ${MEMBER_COLS}`,
      [listId, type, memberId, name, email, country],
    );
    added.push(row!);
    current++;
  }

  if (added.length > 0) {
    await tdb.run("UPDATE distribution_lists SET updated_at = NOW() WHERE id = ?", [listId]);
  }
  return { added, duplicates, invalid };
}

export async function removeMember(
  tdb: TenantDb,
  listId: number,
  memberId: number,
): Promise<void> {
  await requireList(tdb, listId);
  const r = await tdb.run(
    "DELETE FROM distribution_list_members WHERE list_id = ? AND id = ?",
    [listId, memberId],
  );
  if ((r.changes ?? 0) === 0) throw new DistributionListError("member_not_found");
}

// ---------------------------------------------------------------------------
// Resolution (used by publish-engine.ts)
// ---------------------------------------------------------------------------

export interface ResolvedRecipient {
  recipient_type: string;
  recipient_id: number | null;
  recipient_name: string | null;
  recipient_email: string | null;
  country_code: string | null;
}

/**
 * Turn a list into the concrete people it names, AT THIS MOMENT.
 *
 * Roles and countries expand here rather than at add time — that is the whole
 * reason for naming a role instead of pasting its current membership. A user
 * who joined Medical Review yesterday is in today's send; one who left is not.
 *
 * Deduped by (type, id) and by lowercased email, because a person can easily be
 * on a list twice — once by name and once through a role — and sending the same
 * prescriber the same material twice is the single most common way a campaign
 * becomes a complaint (migration 090 makes the same argument for its UNIQUE).
 */
export async function resolveListMembers(
  tdb: TenantDb,
  listId: number,
): Promise<ResolvedRecipient[]> {
  const members = await listMembers(tdb, listId);
  const out: ResolvedRecipient[] = [];
  const seenKeys = new Set<string>();
  const seenEmails = new Set<string>();

  const push = (r: ResolvedRecipient): void => {
    const key = `${r.recipient_type}:${r.recipient_id ?? r.recipient_email ?? r.country_code ?? ""}`;
    if (seenKeys.has(key)) return;
    const email = r.recipient_email?.toLowerCase();
    if (email && seenEmails.has(email)) return;
    seenKeys.add(key);
    if (email) seenEmails.add(email);
    out.push(r);
  };

  for (const m of members) {
    if (m.member_type === "external") {
      push({
        recipient_type: "external",
        recipient_id: null,
        recipient_name: m.member_name,
        recipient_email: m.member_email,
        country_code: m.country_code,
      });
      continue;
    }

    if (m.member_type === "user" && m.member_id !== null) {
      const u = await tdb.get<{ id: number; name: string | null; email: string }>(
        "SELECT id, name, email FROM users WHERE id = ?", [m.member_id],
      );
      if (u) {
        push({
          recipient_type: "user", recipient_id: u.id,
          recipient_name: u.name ?? m.member_name, recipient_email: u.email,
          country_code: m.country_code,
        });
      }
      continue;
    }

    if (m.member_type === "role" && m.member_id !== null) {
      const holders = await tdb.all<{ id: number; name: string | null; email: string }>(
        `SELECT u.id, u.name, u.email FROM users u
           JOIN user_roles ur ON ur.user_id = u.id
          WHERE ur.role_id = ?`,
        [m.member_id],
      );
      for (const u of holders) {
        push({
          recipient_type: "user", recipient_id: u.id,
          recipient_name: u.name, recipient_email: u.email,
          country_code: m.country_code,
        });
      }
      continue;
    }

    if (m.member_type === "country" && m.country_code) {
      // A COUNTRY RESOLVES TO A MARKET, NOT TO PEOPLE — and that is a finding
      // about this schema rather than a shortcut. There is no per-user country
      // anywhere in it: `users` (001_baseline) has no country column, and user
      // scoping in this codebase runs through divisions, brands, categories and
      // content types (services/document.ts's four getXScopeForUser helpers) —
      // never geography. countries_in_scope is a TENANT's market list, not a
      // membership table.
      //
      // So expanding a country member into user rows would mean inventing a
      // relationship the data does not hold. Instead it stays one recipient of
      // type 'country': the publication is recorded as having gone to that
      // market, which is exactly what the per-country reporting in features 6
      // and 9 reads, and no email is fabricated for it. A tenant that wants
      // named people in a market adds them as `user` or `external` members.
      const label = await tdb.get<{ country_name: string | null }>(
        "SELECT country_name FROM countries_in_scope WHERE upper(country_code) = ?",
        [m.country_code],
      );
      push({
        recipient_type: "country",
        recipient_id: null,
        recipient_name: m.member_name ?? label?.country_name ?? m.country_code,
        recipient_email: null,
        country_code: m.country_code,
      });
    }
  }

  return out;
}
