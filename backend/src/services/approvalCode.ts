import { type Db, withTransaction } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";

export interface CodeGenerationContext {
  tenant: { id_prefix: string };
  document?: { data: Record<string, unknown> };
  molecule?: { inn_name: string };
  brand?: { name: string };
  country?: string;
  audience?: string;
  channel?: string;
  asset_type?: string;
  sequence: number;
  now: Date;
}

export interface CodeGenerationResult {
  code: string;
  usedPlaceholders: string[];
}

const PLACEHOLDER_RE = /\{([A-Z_]+)(?::(\d+))?\}/gi;

// Advisory-lock namespace for per-template code issuance (see
// generateAndPersistCode). A fixed key1 + templateId as key2 keeps this in
// its own lock space, independent of audit.ts's single-bigint-key chain
// locks (837451001-3) — the two overloads of pg_advisory_xact_lock don't
// share a keyspace, so there's no collision risk either way.
const APPROVAL_CODE_LOCK_NAMESPACE = 837452000;

function padFirstN(source: string | undefined, n: number): string {
  const s = (source ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length >= n) return s.slice(0, n);
  return s + "X".repeat(n - s.length);
}

function missingPad(n: number): string {
  return "X".repeat(n);
}

function audienceToken(audience: string | undefined): string {
  if (!audience) return "U";
  const a = audience.toUpperCase();
  if (a.startsWith("HCP")) return "H";
  if (a.startsWith("PATIENT")) return "P";
  return "U";
}

function channelToken(channel: string | undefined): string {
  if (!channel) return "U";
  const c = channel.toUpperCase();
  if (c.startsWith("FIELD")) return "F";
  if (c === "DIGITAL" || c === "EMAIL" || c === "WEB") return "D";
  if (c === "PRINT") return "P";
  return "U";
}

function quarterToken(d: Date): string {
  const m = d.getMonth(); // 0-11
  if (m <= 2) return "Q1";
  if (m <= 5) return "Q2";
  if (m <= 8) return "Q3";
  return "Q4";
}

const KNOWN_PLACEHOLDERS = new Set([
  "TENANT_PREFIX", "MOLECULE", "BRAND", "COUNTRY", "ASSET_TYPE",
  "QTR", "YY", "YYYY", "MM", "AUDIENCE", "CHANNEL", "SEQ",
]);

/**
 * Render a single non-SEQ placeholder. SEQ is handled separately by callers so
 * the same token logic can be reused both for final rendering (interpretTemplate)
 * and for computing the per-scope sequence prefix/suffix (buildSeqScope).
 */
/** Country / tenant identity tokens in approval codes are always exactly 3 chars. */
const FIXED_3 = 3;

function renderNonSeqPlaceholder(
  name: string,
  n: number | undefined,
  context: Omit<CodeGenerationContext, "sequence">,
): string {
  switch (name) {
    case "TENANT_PREFIX": {
      // Always 3 chars (matches deriveTenantPrefix); ignore any :N width.
      return padFirstN(context.tenant?.id_prefix, FIXED_3);
    }
    case "MOLECULE": {
      const width = n ?? 3;
      if (!context.molecule?.inn_name) return missingPad(width);
      return padFirstN(context.molecule.inn_name, width);
    }
    case "BRAND": {
      const width = n ?? 3;
      if (!context.brand?.name) return missingPad(width);
      return padFirstN(context.brand.name, width);
    }
    case "COUNTRY": {
      // Always exactly 3 chars (ISO alpha-3 style); ignore any :N width.
      if (!context.country) return missingPad(FIXED_3);
      return padFirstN(context.country, FIXED_3);
    }
    case "ASSET_TYPE": {
      const width = n ?? 2;
      if (!context.asset_type) return missingPad(width);
      return padFirstN(context.asset_type, width);
    }
    case "QTR":
      return quarterToken(context.now);
    case "YY":
      return String(context.now.getFullYear() % 100).padStart(2, "0");
    case "YYYY":
      return String(context.now.getFullYear());
    case "MM":
      return String(context.now.getMonth() + 1).padStart(2, "0");
    case "AUDIENCE":
      return audienceToken(context.audience);
    case "CHANNEL":
      return channelToken(context.channel);
    default:
      throw new Error(`Unrecognized placeholder: {${name}}`);
  }
}

/** A sequence number, zero-padded to `width` digits (a longer number is kept whole, so uniqueness wins over a fixed width). */
export function renderSeq(sequence: number, width: number): string {
  const seq = String(sequence);
  // Pad if shorter; allow overflow (preserves uniqueness over truncation).
  return seq.length >= width ? seq : seq.padStart(width, "0");
}

export interface TemplateToken {
  /** The token as written, e.g. "{SEQ:4}". */
  full: string;
  /** Upper-cased name, e.g. "SEQ". */
  name: string;
  /** The :N part, if any. */
  width: number | undefined;
  /** Where the token sits in the template (end is exclusive). */
  start: number;
  end: number;
}

/** The {NAME} / {NAME:N} tokens of a template, in order. Whether a name is known is for the caller to judge. */
export function scanTemplate(template: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  const re = new RegExp(PLACEHOLDER_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    tokens.push({
      full: m[0],
      name: m[1]!.toUpperCase(),
      width: m[2] != null ? parseInt(m[2], 10) : undefined,
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tokens;
}

/**
 * Replace every {NAME} / {NAME:N} token of a template with the text `render` gives for it. A name outside `known` throws
 * "Unrecognized placeholder". This is the engine of every code template: the approval code templates (interpretTemplate
 * below) and the SKU code templates (services/skuCodeTemplates.ts) use the same scanner and differ only in which
 * tokens exist and what they mean.
 */
export function renderTemplateTokens(
  template: string,
  known: ReadonlySet<string>,
  render: (name: string, width: number | undefined, full: string) => string,
): { text: string; used: string[] } {
  const used: string[] = [];
  const text = template.replace(PLACEHOLDER_RE, (full, rawName: string, rawN?: string) => {
    const name = rawName.toUpperCase();
    const width = rawN != null ? parseInt(rawN, 10) : undefined;
    if (!known.has(name)) {
      throw new Error(`Unrecognized placeholder: ${full}`);
    }
    used.push(full);
    return render(name, width, full);
  });
  return { text, used };
}

export function interpretTemplate(
  template: string,
  context: CodeGenerationContext,
): CodeGenerationResult {
  const { text, used } = renderTemplateTokens(template, KNOWN_PLACEHOLDERS, (name, n) =>
    name === "SEQ" ? renderSeq(context.sequence, n ?? 4) : renderNonSeqPlaceholder(name, n, context),
  );
  return { code: text, usedPlaceholders: used };
}

const SEQ_SENTINEL = "\u0000SEQ\u0000";

interface SeqScope {
  hasSeq: boolean;
  width: number;
  /**
   * Template rendered with every non-SEQ token resolved and each SEQ token
   * replaced by SEQ_SENTINEL. Codes sharing this shape form one sequence
   * namespace (e.g. MED-EMP-MMR-Q2-26-#### restarts independently of
   * MED-EMP-VNM-Q4-25-####). Tolerates more than one SEQ token.
   */
  rendered: string;
}

/**
 * Resolve every token EXCEPT SEQ, replacing each SEQ with a sentinel, so we can
 * derive the literal text that scopes the per-combination sequence.
 */
function buildSeqScope(
  template: string,
  context: Omit<CodeGenerationContext, "sequence">,
): SeqScope {
  let hasSeq = false;
  let width = 4;

  const rendered = template.replace(PLACEHOLDER_RE, (full, rawName: string, rawN?: string) => {
    const name = rawName.toUpperCase();
    const n = rawN != null ? parseInt(rawN, 10) : undefined;
    if (!KNOWN_PLACEHOLDERS.has(name)) {
      throw new Error(`Unrecognized placeholder: ${full}`);
    }
    if (name === "SEQ") {
      hasSeq = true;
      width = n ?? 4;
      return SEQ_SENTINEL;
    }
    return renderNonSeqPlaceholder(name, n, context);
  });

  return { hasSeq, width, rendered };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scan existing codes for the highest sequence number already issued within a
 * given scope. Returns 0 when none exist (so next = 1). Builds the match
 * pattern by splitting the rendered scope on the SEQ sentinel and joining the
 * escaped literal parts with a digit-capture group, so templates with one OR
 * several SEQ tokens are handled correctly (all SEQ tokens share one value, so
 * the first capture group is the sequence).
 */
async function maxSeqInScope(
  tdb: ReturnType<typeof getTenantDb>,
  templateId: number,
  scope: SeqScope,
): Promise<number> {
  const literals = scope.rendered.split(SEQ_SENTINEL).map(escapeRegExp);
  const re = new RegExp(`^${literals.join("(\\d+)")}$`);
  const rows = await tdb.all<{ code: string }>(
    "SELECT code FROM approval_codes WHERE template_id = ?",
    [templateId],
  );
  let max = 0;
  for (const r of rows) {
    const m = re.exec(r.code);
    if (m) {
      const v = parseInt(m[1], 10);
      if (Number.isFinite(v) && v > max) max = v;
    }
  }
  return max;
}

// ---------------------------------------------------------------------------
// generateAndPersistCode — atomic sequence increment + insert in one tx.
// ---------------------------------------------------------------------------

export interface GenerateOptions {
  documentId?: number | null;
  documentVersionId?: number | null;
  issuedByUserId?: number | null;
  expiryDate?: string | null;
}

export interface GenerateResult {
  approvalCodeId: number;
  code: string;
  sequence: number;
}

interface TemplateRow {
  id: number;
  tenant_id: number;
  template_string: string;
  sequence_counter: number;
}

/**
 * Derive the canonical tenant prefix from the tenant slug.
 * This is the SERVER-OF-RECORD source for {TENANT_PREFIX}. Callers that pass
 * tenant.id_prefix in the generation context will have it overridden by this
 * value — the approval code is a legal-evidentiary artifact and its embedded
 * data must reflect the server's view, never anything supplied by the caller.
 */
export function deriveTenantPrefix(tenantSlug: string): string {
  const cleaned = (tenantSlug ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length >= 3) return cleaned.slice(0, 3);
  return cleaned + "X".repeat(3 - cleaned.length);
}

/**
 * Atomically increments the per-template sequence counter and inserts a new
 * approval_codes row. A `pg_advisory_xact_lock` keyed on `templateId` (see
 * APPROVAL_CODE_LOCK_NAMESPACE) is taken before reading the sequence, so
 * concurrent callers for the same template serialize on that lock: the
 * second caller blocks until the first commits (or rolls back), then reads
 * the sequence with that caller's INSERT already visible — closing the
 * read-max-then-insert race that a plain SELECT would otherwise leave open
 * under PostgreSQL's MVCC concurrency. An advisory lock is used instead of a
 * `FOR UPDATE` row lock on `approval_code_templates` because a row lock here
 * can deadlock against whatever `performTransition` already locks elsewhere
 * in the same transaction when two transitions race — the advisory lock has
 * its own independent lock space and isn't tied to any table's row/lock
 * ordering, so it can't participate in that kind of cycle.
 *
 * IMPORTANT: any `context.tenant.id_prefix` supplied by the caller is
 * IGNORED. The server loads the tenant row by `tenantId` (already established
 * from the authenticated session) and derives the prefix from
 * `tenants.slug` via deriveTenantPrefix(). Audit/compliance requirement:
 * embedded tenant identity in a persisted approval code must come from the
 * server-of-record, not from caller-supplied context.
 */
export async function generateAndPersistCode(
  dbh: Db,
  tenantId: number,
  templateId: number,
  context: Omit<CodeGenerationContext, "sequence">,
  options: GenerateOptions = {},
): Promise<GenerateResult> {
  // Runs on the caller-supplied `dbh` handle — the CALLER owns the transaction
  // so the supersede + counter increment + insert + audit all commit (or roll
  // back) atomically with whatever the caller is doing (e.g. performTransition
  // passes its `tx`). Standalone callers must wrap this in `withTransaction`.
  const tdb = getTenantDb(dbh, tenantId);

  // Serializes concurrent code issuance for the same template so two callers
  // can never compute the same next sequence number. Released automatically
  // when the caller's transaction commits or rolls back.
  await dbh.get("SELECT pg_advisory_xact_lock(?, ?)", [APPROVAL_CODE_LOCK_NAMESPACE, templateId]);

  const tpl = await tdb.get<TemplateRow>(
    "SELECT id, tenant_id, template_string, sequence_counter FROM approval_code_templates WHERE id = ?",
    [templateId],
  );
  if (!tpl) throw new Error(`approval_code_template ${templateId} not found for tenant ${tenantId}`);

  // Server-of-record tenant prefix.
  const tenantRow = await tdb.get<{ slug: string }>(
    "SELECT slug FROM tenants WHERE id = ?",
    [tenantId],
  );
  if (!tenantRow) throw new Error(`tenant ${tenantId} not found`);
  const serverTenantPrefix = deriveTenantPrefix(tenantRow.slug);

  // Overwrite any caller-supplied tenant identity with the server's view.
  const baseContext: Omit<CodeGenerationContext, "sequence"> = {
    ...context,
    tenant: { id_prefix: serverTenantPrefix },
  };

  // Per-scope sequencing: the next number is derived from the highest
  // sequence already issued for THIS rendered prefix/suffix (e.g. the same
  // molecule/country/quarter/year), not a single global counter. This keeps
  // each combination's series independent and — critically — never re-walks
  // into a number that already exists (which is what produced the duplicate
  // when a re-seed reset the old global counter). For templates with no SEQ
  // token we fall back to the legacy global counter.
  const scope = buildSeqScope(tpl.template_string, baseContext);
  const startSeq = scope.hasSeq
    ? (await maxSeqInScope(tdb, templateId, scope)) + 1
    : tpl.sequence_counter + 1;

  // Defensive retry loop: the FOR UPDATE lock above prevents concurrent
  // callers from colliding, so this only matters for a rare out-of-band code
  // this scope's regex couldn't parse (leaving a gap maxSeqInScope missed).
  const MAX_ATTEMPTS = 10_000;

  // Fix 5: a new code supersedes any still-active prior codes for the same
  // document (status/superseded_at is the only approval_codes update the
  // append-only triggers permit).
  if (options.documentId != null) {
    await tdb.run(
      "UPDATE approval_codes SET status = 'superseded', superseded_at = ? WHERE document_id = ? AND status = 'active'",
      [new Date().toISOString(), options.documentId],
    );
  }

  let candidateSeq = startSeq;
  for (let attempt = 0; ; attempt++) {
    const { code } = interpretTemplate(tpl.template_string, {
      ...baseContext,
      sequence: candidateSeq,
    });
    try {
      const result = await tdb.run(
        "INSERT INTO approval_codes (template_id, document_id, document_version_id, code, issued_by, expiry_date) VALUES (?, ?, ?, ?, ?, ?)",
        [
          templateId,
          options.documentId ?? null,
          options.documentVersionId ?? null,
          code,
          options.issuedByUserId ?? null,
          options.expiryDate ?? null,
        ],
      );

      // Keep the global counter as a monotonic high-water mark so any legacy
      // readers (and no-SEQ templates) still advance sensibly.
      if (candidateSeq > tpl.sequence_counter) {
        await tdb.run(
          "UPDATE approval_code_templates SET sequence_counter = ? WHERE id = ?",
          [candidateSeq, templateId],
        );
      }

      // Fix 5: audit the grant (same tx — rolls back with the transition).
      await writeAudit(dbh, {
        actorId: options.issuedByUserId ?? null,
        actorType: options.issuedByUserId != null ? "user" : "anonymous",
        action: "approval_code.grant",
        tenantId,
        module: "workflow",
        entityType: "document",
        entityId: options.documentId != null ? String(options.documentId) : undefined,
        targetType: "approval_code",
        targetId: Number(result.lastInsertRowid),
        after: {
          tenant_id: tenantId,
          code,
          document_id: options.documentId ?? null,
          document_version_id: options.documentVersionId ?? null,
        },
      });

      return {
        approvalCodeId: Number(result.lastInsertRowid),
        code,
        sequence: candidateSeq,
      };
    } catch (err: unknown) {
      const code23505 = (err as { code?: string }).code === "23505";
      const msg = err instanceof Error ? err.message : String(err);
      const isUnique = code23505 || /UNIQUE|duplicate key/i.test(msg);
      if (isUnique && scope.hasSeq && attempt < MAX_ATTEMPTS) {
        candidateSeq += 1;
        continue;
      }
      if (isUnique) {
        throw new Error(
          `approval_code unique constraint violation for code "${code}" — ` +
            `template "${tpl.template_string}" produced a duplicate. ` +
            `Add more variability (e.g. {SEQ:N}) to the template.`,
        );
      }
      throw err;
    }
  }
}

/**
 * Atomically set is_default=1 on the given template and 0 on all siblings for
 * the same object_type within the tenant. Single transaction.
 */
export async function setDefaultTemplate(
  rawDb: Db,
  tenantId: number,
  templateId: number,
): Promise<void> {
  const tdb = getTenantDb(rawDb, tenantId);
  const tpl = await tdb.get<{ id: number; object_type_id: number }>(
    "SELECT id, object_type_id FROM approval_code_templates WHERE id = ?",
    [templateId],
  );
  if (!tpl) throw new Error(`approval_code_template ${templateId} not found`);

  await withTransaction(async (tx) => {
    const ttx = getTenantDb(tx, tenantId);
    await ttx.run(
      "UPDATE approval_code_templates SET is_default = 0 WHERE object_type_id = ? AND id != ?",
      [tpl.object_type_id, templateId],
    );
    await ttx.run(
      "UPDATE approval_code_templates SET is_default = 1 WHERE id = ?",
      [templateId],
    );
  });
}
