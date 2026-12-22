/**
 * Publishing channel administration — /api/admin/publishing-channels.
 *
 * Tenant-admin for the same reason /admin/webhooks and /admin/canva are:
 * `config` is where a channel's endpoint and credentials live, and enabling a
 * channel decides where this tenant's approved material is allowed to go. Both
 * are tenant-wide configuration, not a working object.
 *
 * READS are NOT behind this gate everywhere, which is why the publish dialog
 * does not call this router at all — it calls
 * GET /api/documents/:id/publish/available-channels, which is open to any user
 * who can read the document and returns only what they need. Putting the
 * authoring read here and relaxing the gate would have exposed `config`
 * (credentials) to every author.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import {
  ChannelError,
  createChannel,
  deactivateChannel,
  getChannel,
  listVisibleChannels,
  updateChannel,
} from "../../services/publishing/channels.js";

const router: IRouter = Router();

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "publishing",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof ChannelError) {
      const status = e.code === "channel_not_found"
        ? 404
        : e.code === "duplicate_code" ? 409 : 400;
      res.status(status).json({ error: e.code, message: e.message, details: e.details });
      return;
    }
    throw e;
  }
}

router.get("/", async (req: Request, res: Response) => {
  res.json({ channels: await listVisibleChannels(req.tenantDb!) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const channel = await getChannel(req.tenantDb!, id);
  if (!channel) { res.status(404).json({ error: "channel_not_found" }); return; }
  res.json(channel);
});

router.post("/", async (req: Request, res: Response) => {
  await handle(res, async () => {
    const channel = await createChannel(req.tenantDb!, (req.body ?? {}) as Record<string, unknown>);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "publishing_channel_created",
      entityType: "publishing_channel",
      entityId: channel.id,
      entityLabel: channel.channel_name,
      after: channel,
      result: "success",
    });
    res.status(201).json(channel);
  });
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const before = await getChannel(req.tenantDb!, id);
    const channel = await updateChannel(req.tenantDb!, id, (req.body ?? {}) as Record<string, unknown>);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "publishing_channel_updated",
      entityType: "publishing_channel",
      entityId: channel.id,
      entityLabel: channel.channel_name,
      before,
      after: channel,
      result: "success",
    });
    res.json(channel);
  });
});

/**
 * Soft delete. See services/publishing/channels.ts — a channel id is stamped on
 * every historical publication, so a hard delete would either orphan the market
 * record or cascade it away.
 */
router.delete("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const before = await getChannel(req.tenantDb!, id);
    const channel = await deactivateChannel(req.tenantDb!, id);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "publishing_channel_deactivated",
      entityType: "publishing_channel",
      entityId: id,
      entityLabel: channel.channel_name,
      before,
      after: channel,
      result: "success",
    });
    res.json(channel);
  });
});

export default router;
