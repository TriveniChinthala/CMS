import bcrypt from "bcryptjs";
import { db, withTransaction } from "./pg/index";
import { logger } from "../lib/logger";
import { seedWockhardt } from "../seed/wockhardt";
import { config } from "../config/env";

export async function runSeed(): Promise<void> {
  // Fix 5: the demo seed tears down and re-creates demo documents on every
  // boot, which cascades into the append-only tables (esignatures,
  // document_transitions, approval_codes). Disable the audit-guard triggers
  // for the duration of the seed only; always restore in finally.
  await db.run("UPDATE audit_guard SET enabled = 0 WHERE id = 1");
  try {
    await runSeedInner();
  } finally {
    await db.run("UPDATE audit_guard SET enabled = 1 WHERE id = 1");
  }
}

async function runSeedInner(): Promise<void> {
  const { count } = (await db.get(
    "SELECT COUNT(*) AS count FROM super_admins",
  )) as { count: number };

  if (count > 0) {
    logger.info("Seed already applied, skipping primary seed");
    // Rebrand: rename the legacy superadmin email in place (idempotent,
    // collision-safe — skip if the new address already exists).
    const newExists = await db.get(
      "SELECT 1 FROM super_admins WHERE LOWER(email) = LOWER(?)",
      ["superadmin@sciagen.ai"],
    );
    if (!newExists) {
      const renamed = await db.run(
        "UPDATE super_admins SET email = ? WHERE LOWER(email) = LOWER(?)",
        ["superadmin@sciagen.ai", "superadmin@promovault.io"],
      );
      if (renamed.changes > 0) {
        logger.info({ email: "superadmin@sciagen.ai" }, "Renamed SuperAdmin email");
      }
    }
    await seedApprovalCodeTemplate();
    await seedWockhardt(db);
    return;
  }

  logger.info("Running first-boot seed...");

  const superAdminHash = await bcrypt.hash(config.superAdminPassword, 10);
  const userHash = await bcrypt.hash("demo123", 10);

  await withTransaction(async (tx) => {
    await tx.run(
      "INSERT INTO super_admins (email, password_hash, name) VALUES (?, ?, ?)",
      ["superadmin@sciagen.ai", superAdminHash, "Super Admin"],
    );

    const tenantResult = await tx.run(
      "INSERT INTO tenants (name, slug, status, company_type) VALUES (?, ?, ?, ?)",
      ["Hetero Pharma", "hetero", "active", "pharmaceutical"],
    );
    const tenantId = tenantResult.lastInsertRowid as number;

    const userResult = await tx.run(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, ?, ?, ?)",
      [tenantId, "admin@hetero.com", userHash, "Hetero Admin", "active"],
    );
    const userId = userResult.lastInsertRowid as number;

    const roleResult = await tx.run(
      "INSERT INTO roles (tenant_id, name, slug, description, is_system) VALUES (?, ?, ?, ?, ?)",
      [tenantId, "Tenant Admin", "tenant-admin", "Full access to tenant resources", 1],
    );
    const roleId = roleResult.lastInsertRowid as number;

    await tx.run(
      "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES (?, ?, ?)",
      [tenantId, userId, roleId],
    );

    await tx.run(
      "INSERT INTO permissions (tenant_id, role_id, action) VALUES (?, ?, ?)",
      [tenantId, roleId, "*"],
    );
  });

  logger.info("Seed complete");
  logger.info({ email: "superadmin@sciagen.ai" }, "Created SuperAdmin");
  logger.info({ slug: "hetero", name: "Hetero Pharma" }, "Created tenant");
  logger.info({ email: "admin@hetero.com", role: "Tenant Admin" }, "Created tenant user");

  await seedApprovalCodeTemplate();
}

/**
 * Idempotent: insert the default Hetero approval-code template if no
 * templates exist for the tenant yet. Safe to call on every boot.
 */
async function seedApprovalCodeTemplate(): Promise<void> {
  const tenant = (await db.get("SELECT id FROM tenants WHERE slug = ?", ["hetero"])) as
    | { id: number } | undefined;
  if (!tenant) return;

  const ot = (await db.get(
    "SELECT id FROM object_types WHERE tenant_id = ? AND slug = ?",
    [tenant.id, "promotional-material"],
  )) as { id: number } | undefined;
  if (!ot) return;

  const existing = (await db.get(
    "SELECT id FROM approval_code_templates WHERE tenant_id = ?",
    [tenant.id],
  )) as { id: number } | undefined;
  if (existing) return;

  await db.run(
    "INSERT INTO approval_code_templates (tenant_id, object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, ?, ?, ?, 1, 0)",
    [
      tenant.id,
      ot.id,
      "Hetero Promotional Code",
      "MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}",
    ],
  );
  logger.info("Seeded Hetero Promotional Code template");
}
