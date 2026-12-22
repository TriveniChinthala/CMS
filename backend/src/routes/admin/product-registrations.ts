/**
 * Admin CRUD for product_registrations — Roadmap #85.
 *
 * "Which of our products are authorised in which markets" is master data an
 * administrator maintains, so this follows the shape of the other reference
 * CRUD surfaces in this directory: list / create / update / delete, tenant
 * scoped through req.tenantDb, behind requireTenantAdmin at the mount.
 *
 * Audited at every mutation point from the start, per Roadmap #84's convention
 * (see admin/users.ts's header). That is not incidental here: these rows decide
 * whether material may enter a distribution-eligible stage, so "who recorded
 * that this product was registered in this market, and when" is itself a
 * compliance record.
 *
 * NOTE ON brands.registered_countries. That older, unenforced JSON annotation
 * still exists on the brand and is still editable in the brand admin screen;
 * migration 081 backfilled from it and explains why the two coexist. This
 * surface is the authoritative one — it is the only one the gate reads.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { fieldChangesFrom, writeAudit } from "../../services/audit.js";
import {
  PRODUCT_REGISTRATION_COLS,
  type ProductRegistrationRow,
} from "../../services/compliance/productRegistration.js";

const router: IRouter = Router();

const SELECT_COLS = `SELECT ${PRODUCT_REGISTRATION_COLS} FROM product_registrations`;

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "admin",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

function snapshot(r: ProductRegistrationRow): Record<string, unknown> {
  return {
    brand_id: r.brand_id,
    country_code: r.country_code,
    is_registered: r.is_registered,
    registration_number: r.registration_number,
    effective_date: r.effective_date,
  };
}

function parseRow(r: ProductRegistrationRow) {
  return { ...r, is_registered: !!r.is_registered };
}

/**
 * Country codes are stored UPPERCASE and trimmed, but NOT converted between
 * alpha-2 and alpha-3 here. The gate normalizes on both sides when it compares
 * (services/compliance/productRegistration.ts), so the tenant's own convention
 * is preserved in the record — which matters when a registration_number has to
 * be reconciled against a filing that uses one of them.
 */
function normalizeStoredCode(raw: string): string {
  return raw.trim().toUpperCase();
}

router.get("/", async (req: Request, res: Response) => {
  const where: string[] = [];
  const params: unknown[] = [];
  if (req.query.brand_id !== undefined) {
    const brandId = Number(req.query.brand_id);
    if (!Number.isFinite(brandId)) { res.status(400).json({ error: "invalid_brand_id" }); return; }
    where.push("brand_id = ?"); params.push(brandId);
  }
  if (typeof req.query.country_code === "string" && req.query.country_code.trim()) {
    where.push("country_code = ?"); params.push(normalizeStoredCode(req.query.country_code));
  }
  const rows = await req.tenantDb!.all<ProductRegistrationRow>(
    `${SELECT_COLS}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY brand_id, country_code`,
    params,
  );
  res.json(rows.map(parseRow));
});

router.post("/", async (req: Request, res: Response) => {
  const {
    brand_id, country_code, is_registered = true, registration_number = null, effective_date = null,
  } = req.body ?? {};

  if (typeof brand_id !== "number" || !Number.isFinite(brand_id)) {
    res.status(400).json({ error: "brand_id is required" }); return;
  }
  if (typeof country_code !== "string" || !country_code.trim()) {
    res.status(400).json({ error: "country_code is required" }); return;
  }
  const code = normalizeStoredCode(country_code);

  const brand = await req.tenantDb!.get<{ id: number; name: string }>(
    "SELECT id, name FROM brands WHERE id = ?", [brand_id],
  );
  if (!brand) { res.status(400).json({ error: "brand not found in tenant" }); return; }

  // UNIQUE (tenant_id, brand_id, country_code) — a brand cannot be both
  // registered and not registered in one market, so a second row for the same
  // pair is a 409 pointing at the existing one rather than a silent upsert.
  // An admin correcting a registration means to edit it, and an upsert would
  // hide the fact that they had overwritten someone else's entry.
  const conflict = await req.tenantDb!.get<ProductRegistrationRow>(
    `${SELECT_COLS} WHERE brand_id = ? AND country_code = ?`, [brand_id, code],
  );
  if (conflict) {
    res.status(409).json({
      error: "A registration already exists for this product and market.",
      existing_id: conflict.id,
    });
    return;
  }

  const r = await req.tenantDb!.run(
    `INSERT INTO product_registrations (brand_id, country_code, is_registered, registration_number, effective_date)
     VALUES (?, ?, ?, ?, ?)`,
    [brand_id, code, is_registered ? 1 : 0, registration_number || null, effective_date || null],
  );
  const row = (await req.tenantDb!.get<ProductRegistrationRow>(
    `${SELECT_COLS} WHERE id = ?`, [r.lastInsertRowid],
  ))!;

  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "product_registration.create",
    entityType: "product_registration",
    entityId: String(row.id),
    entityLabel: `${brand.name} — ${code}`,
    targetType: "product_registrations",
    targetId: row.id,
    after: { ...snapshot(row), brand_name: brand.name },
  });

  res.status(201).json(parseRow(row));
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ProductRegistrationRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { is_registered, registration_number, effective_date } = req.body ?? {};

  // brand_id and country_code are NOT editable. Changing either turns this row
  // into a record about a different product or a different market while keeping
  // its id and its audit history, which would make the trail say something
  // untrue. Correcting one means deleting it and entering the right one.
  await req.tenantDb!.run(
    `UPDATE product_registrations
        SET is_registered = COALESCE(?, is_registered),
            registration_number = ?,
            effective_date = ?
      WHERE id = ?`,
    [
      is_registered === undefined ? null : (is_registered ? 1 : 0),
      registration_number === undefined ? existing.registration_number : (registration_number || null),
      effective_date === undefined ? existing.effective_date : (effective_date || null),
      id,
    ],
  );
  const row = (await req.tenantDb!.get<ProductRegistrationRow>(`${SELECT_COLS} WHERE id = ?`, [id]))!;
  const brand = await req.tenantDb!.get<{ name: string }>(
    "SELECT name FROM brands WHERE id = ?", [row.brand_id],
  );

  // No row when nothing changed — see admin/users.ts's header on no-op updates.
  const { changedFields, fieldChanges } = fieldChangesFrom(snapshot(existing), snapshot(row));
  if (fieldChanges.length > 0) {
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "product_registration.update",
      entityType: "product_registration",
      entityId: String(id),
      entityLabel: `${brand?.name ?? row.brand_id} — ${row.country_code}`,
      targetType: "product_registrations",
      targetId: id,
      before: snapshot(existing),
      after: snapshot(row),
      changedFields,
      fieldChanges,
    });
  }

  res.json(parseRow(row));
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ProductRegistrationRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const brand = await req.tenantDb!.get<{ name: string }>(
    "SELECT name FROM brands WHERE id = ?", [existing.brand_id],
  );

  await req.tenantDb!.run("DELETE FROM product_registrations WHERE id = ?", [id]);

  // Deleting a registration REMOVES an authorisation from the record and can
  // start blocking material that was moving freely an hour ago. The before
  // snapshot is the only remaining evidence of what was withdrawn.
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "product_registration.delete",
    entityType: "product_registration",
    entityId: String(id),
    entityLabel: `${brand?.name ?? existing.brand_id} — ${existing.country_code}`,
    targetType: "product_registrations",
    targetId: id,
    before: { ...snapshot(existing), brand_name: brand?.name ?? null },
  });

  res.json({ ok: true });
});

export default router;
