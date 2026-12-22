// Step 22 (profile page): public per-user avatar serving.
// Mounted at GET /api/users/:userId/avatar (no auth — avatars are
// inherently public). Returns 404 if the user has no avatar so the
// frontend can fall back to its initials-on-color SVG fallback.
//
// MUST be mounted at /users BEFORE the auth-mounted usersRouter so
// the requireUser middleware on that router doesn't swallow this
// public read.

import { Router, type IRouter, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { db } from "../db/pg/index";
import { USER_AVATAR_DIR } from "../services/userProfile";

const router: IRouter = Router();

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

router.get("/:userId/avatar", async (req: Request, res: Response) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    res.status(404).end();
    return;
  }
  const row = await db.get<{ avatar_path: string | null }>(
    "SELECT avatar_path FROM users WHERE id = ?",
    [userId],
  );
  if (!row?.avatar_path) {
    res.status(404).end();
    return;
  }
  const leaf = path.basename(row.avatar_path);
  const abs = path.join(USER_AVATAR_DIR, leaf);
  if (!fs.existsSync(abs)) {
    res.status(404).end();
    return;
  }
  const ext = path.extname(leaf).slice(1).toLowerCase();
  res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
  // URL is versioned by the timestamped filename in avatar_path, so
  // an upload changes the URL — practical cache lifetime is "until
  // next upload". Same pattern as tenant-logo (Step 16).
  res.setHeader("Cache-Control", "public, max-age=3600, must-revalidate");
  fs.createReadStream(abs).pipe(res);
});

export default router;
