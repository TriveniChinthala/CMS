// Step 22 (profile page): shared constants + helpers for the per-user
// profile fields added in migration 025. Centralised here so the route,
// the public avatar serve route, and any future surface (eg. seed) all
// agree on filesystem layout and validation.

import path from "node:path";
import { UPLOADS_ROOT } from "../lib/appPaths";

export const USER_AVATAR_DIR = path.join(UPLOADS_ROOT, "user-avatars");

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

// Magic-byte sniff allowlist. SVG is intentionally excluded for the
// same XSS-via-inline-svg reason Step 12A removed it from asset
// uploads (sharp would rasterise but we don't need an SVG path here).
export const AVATAR_ALLOWED_EXTS = new Set(["png", "jpg", "jpeg", "webp"]);
export const AVATAR_EXT_TO_SNIFF: Record<string, Set<string>> = {
  png: new Set(["png"]),
  jpg: new Set(["jpg"]),
  jpeg: new Set(["jpg"]),
  webp: new Set(["webp"]),
};

export const ALLOWED_LANDING = new Set(["tasks", "documents", "insights"] as const);
export type DefaultLanding = "tasks" | "documents" | "insights";

// 8 muted but distinct hues — same set the frontend uses, kept here
// only so log lines / debug responses can reference the colour name.
// The actual rendering happens client-side in <UserAvatar/>.
export const AVATAR_PALETTE = [
  "slate", "rose", "amber", "emerald", "sky", "indigo", "violet", "fuchsia",
] as const;
