import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import {
  listCollections,
  getCollection,
  createCollection,
  updateCollection,
  deleteCollection,
  addAssetsToCollection,
  removeAssetFromCollection,
  getCollectionAssets,
  createShareLink,
  listShareLinks,
  revokeShareLink,
  collectionsForAsset,
} from "../../services/dam/collections.js";

const router: IRouter = Router();

function idOf(req: Request, key = "id"): number | null {
  const id = Number(req.params[key]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get("/collections", async (req: Request, res: Response) => {
  res.json({ collections: await listCollections(rawDb, req.tenantId!, req.session.userId!) });
});

router.post("/collections", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) { res.status(400).json({ error: "name is required" }); return; }
  const id = await createCollection(rawDb, req.tenantId!, {
    name,
    description: typeof body.description === "string" ? body.description : null,
    collectionType: typeof body.collection_type === "string" ? body.collection_type : "manual",
    smartRules: body.smart_rules,
    isPublic: body.is_public !== false,
    createdBy: req.session.userId!,
  });
  res.status(201).json({ collection: await getCollection(rawDb, req.tenantId!, id) });
});

router.get("/collections/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const collection = await getCollection(rawDb, req.tenantId!, id);
  if (!collection) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ collection });
});

router.patch("/collections/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const changes = await updateCollection(rawDb, req.tenantId!, id, (req.body ?? {}) as Record<string, unknown>);
  if (changes === 0) { res.status(404).json({ error: "not_found_or_no_changes" }); return; }
  res.json({ collection: await getCollection(rawDb, req.tenantId!, id) });
});

// Deletes the collection only — never the assets inside it.
router.delete("/collections/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const changes = await deleteCollection(rawDb, req.tenantId!, id);
  if (changes === 0) { res.status(404).json({ error: "not_found" }); return; }
  res.status(204).end();
});

router.get("/collections/:id/assets", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const collection = await getCollection(rawDb, req.tenantId!, id);
  if (!collection) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ collection, assets: await getCollectionAssets(rawDb, req.tenantId!, id) });
});

router.post("/collections/:id/assets", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { asset_ids?: unknown; asset_id?: unknown };
  const raw = Array.isArray(body.asset_ids) ? body.asset_ids : [body.asset_id];
  const assetIds = raw.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (assetIds.length === 0) { res.status(400).json({ error: "asset_ids is required" }); return; }
  const added = await addAssetsToCollection(rawDb, req.tenantId!, id, assetIds, req.session.userId!);
  res.status(201).json({ added });
});

router.delete("/collections/:id/assets/:assetId", async (req: Request, res: Response) => {
  const id = idOf(req);
  const assetId = idOf(req, "assetId");
  if (!id || !assetId) { res.status(400).json({ error: "invalid_id" }); return; }
  const collection = await getCollection(rawDb, req.tenantId!, id);
  if (!collection) { res.status(404).json({ error: "not_found" }); return; }
  const changes = await removeAssetFromCollection(rawDb, id, assetId);
  if (changes === 0) { res.status(404).json({ error: "not_in_collection" }); return; }
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Share links
// ---------------------------------------------------------------------------
router.post("/assets/:id/share", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const asset = await req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [id]);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const share = await createShareLink(rawDb, req.tenantId!, {
    assetId: id,
    expiresInDays: Number(body.expires_in_days) || 7,
    password: typeof body.password === "string" && body.password ? body.password : null,
    maxDownloads: Number(body.max_downloads) > 0 ? Number(body.max_downloads) : null,
    sharedWithEmail: typeof body.shared_with_email === "string" ? body.shared_with_email : null,
    sharedBy: req.session.userId!,
  });
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.share",
    module: "dam",
    targetType: "asset",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: {
      expires_in_days: Number(body.expires_in_days) || 7,
      password_protected: Boolean(body.password),
      max_downloads: body.max_downloads ?? null,
    },
    source: "api",
  });
  res.status(201).json(share);
});

router.post("/collections/:id/share", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const collection = await getCollection(rawDb, req.tenantId!, id);
  if (!collection) { res.status(404).json({ error: "not_found" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  res.status(201).json(
    await createShareLink(rawDb, req.tenantId!, {
      collectionId: id,
      expiresInDays: Number(body.expires_in_days) || 7,
      password: typeof body.password === "string" && body.password ? body.password : null,
      maxDownloads: Number(body.max_downloads) > 0 ? Number(body.max_downloads) : null,
      sharedWithEmail: typeof body.shared_with_email === "string" ? body.shared_with_email : null,
      sharedBy: req.session.userId!,
    }),
  );
});

router.get("/assets/:id/shares", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ shares: await listShareLinks(rawDb, req.tenantId!, id) });
});

router.get("/assets/:id/collections", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ collections: await collectionsForAsset(rawDb, req.tenantId!, id) });
});

router.delete("/shares/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const changes = await revokeShareLink(rawDb, req.tenantId!, id);
  if (changes === 0) { res.status(404).json({ error: "not_found" }); return; }
  res.status(204).end();
});

export default router;
