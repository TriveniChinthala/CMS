/**
 * Step 17 — Seed time-coded video annotations onto asset id=15 (test.mp4 on HET-2026-0001).
 *
 * Idempotent: each annotation is dedupe-keyed on (asset_id, author_id, timestamp_seconds).
 * Skipped if the asset is locked (annotations would be read-only and INSERT would still succeed
 * silently but is_locked enforcement is route-level, so we honor it here too).
 *
 * Run: pnpm --filter @workspace/api-server seed:video-annotations
 */
import Database from "better-sqlite3";
import path from "node:path";

const DB_PATH = process.env.DATABASE_PATH
  ?? path.resolve(process.cwd(), "data/promovault.db");

const db = new Database(DB_PATH);
db.pragma("foreign_keys = ON");

interface AssetRow { id: number; tenant_id: number; mime_type: string; is_locked: number }
interface UserRow  { id: number; name: string }

function logRaw(msg: string) { console.log(`[seed-video][RAW] ${msg}`); }

const TARGET_ASSET_FILENAME = "test.mp4";
const asset = db.prepare<[string], AssetRow>(
  "SELECT id, tenant_id, mime_type, is_locked FROM assets WHERE file_name = ? AND mime_type LIKE 'video/%' ORDER BY id ASC LIMIT 1",
).get(TARGET_ASSET_FILENAME);

if (!asset) {
  console.log(`[seed-video] No video asset named "${TARGET_ASSET_FILENAME}" found — skipping.`);
  process.exit(0);
}
console.log(`[seed-video] Target asset id=${asset.id} (${TARGET_ASSET_FILENAME}, tenant ${asset.tenant_id}), locked=${asset.is_locked}`);

if (asset.is_locked === 1) {
  console.log("[seed-video] Asset is locked — annotations route would 409 these. Skipping seed (use an unlocked video).");
  process.exit(0);
}

const allUsers = db.prepare<[number], UserRow>(
  "SELECT id, name FROM users WHERE tenant_id = ? ORDER BY id ASC",
).all(asset.tenant_id);

function userByName(needle: string): UserRow | undefined {
  return allUsers.find((u) => u.name.toLowerCase().includes(needle.toLowerCase()));
}

// 4 annotations spanning the video. Authors picked from Hetero seed users by name fragment so
// re-seeding the tenant doesn't break references on id reshuffle.
const trupti     = userByName("Trupti Patil");
const someshwar  = userByName("Someshwar");
const payal      = userByName("Payal");
const sai        = userByName("Sai Kiran");

// Step 17B: each seed now has explicit spatial pin coords. Sai's 22s timestamp was past the
// 15-second video end — moved to 14s. Positions chosen for realistic reviewer call-outs on a
// pharma promo frame (headline copy, callout box, banner, brand logo corner).
const seeds = [
  { author: trupti,    ts: 2,  x: 0.25, y: 0.15, comment: "Opening logo lockup — confirm brand-team approved this cut." },
  { author: someshwar, ts: 7,  x: 0.55, y: 0.52, comment: "Efficacy claim at 0:07 — needs PI section §5.1 reference on screen." },
  { author: payal,     ts: 13, x: 0.50, y: 0.85, comment: "Voiceover talks about safety; please add IFC fair-balance overlay here." },
  { author: sai,       ts: 14, x: 0.85, y: 0.20, comment: "End-frame ISI is too brief — extend to 4 seconds minimum." },
].filter((s) => s.author);

// Find an existing video annotation for this (asset, author) — any timestamp — so we can
// UPDATE in place instead of re-INSERT after the Step 17B coord+timestamp re-assignment.
const findByAuthor = db.prepare<[number, number], { id: number; timestamp_seconds: number | null; x: number; y: number }>(
  "SELECT id, timestamp_seconds, x, y FROM annotations WHERE asset_id = ? AND author_id = ? AND timestamp_seconds IS NOT NULL ORDER BY id ASC LIMIT 1",
);
const updateInPlace = db.prepare(
  "UPDATE annotations SET timestamp_seconds = ?, x = ?, y = ?, comment = ? WHERE id = ?",
);
const insert = db.prepare(
  `INSERT INTO annotations (tenant_id, asset_id, page, x, y, comment, status, author_id, timestamp_seconds)
   VALUES (?, ?, 1, ?, ?, ?, 'open', ?, ?)`,
);

let created = 0;
let updated = 0;
let skipped = 0;
const tx = db.transaction(() => {
  for (const s of seeds) {
    const prior = findByAuthor.get(asset.id, s.author!.id);
    if (prior) {
      // Skip if already exactly right (idempotency on re-run).
      if (prior.timestamp_seconds === s.ts && prior.x === s.x && prior.y === s.y) {
        skipped++; continue;
      }
      updateInPlace.run(s.ts, s.x, s.y, s.comment, prior.id);
      logRaw(`Updated video annotation id=${prior.id}: t=${s.ts}s x=${s.x} y=${s.y} author=${s.author!.name}`);
      updated++;
    } else {
      insert.run(asset.tenant_id, asset.id, s.x, s.y, s.comment, s.author!.id, s.ts);
      logRaw(`Inserted video annotation: asset=${asset.id} t=${s.ts}s x=${s.x} y=${s.y} author=${s.author!.name}`);
      created++;
    }
  }
});
tx();

console.log(`[seed-video] Done. Created ${created}, updated ${updated}, skipped (already correct) ${skipped}.`);
process.exit(0);
