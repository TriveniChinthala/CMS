import type { Db } from "../../db/pg/index.js";

/** Which pipeline a profile belongs to: Sharp (image) or ffmpeg (video). */
export type ProfileMediaType = "image" | "video";

export interface RenditionProfileRow {
  id: number;
  tenant_id: number;
  name: string;
  code: string;
  description: string | null;
  media_type: ProfileMediaType;
  max_width: number | null;
  max_height: number | null;
  target_dpi: number | null;
  target_format: string | null;
  quality: number | null;
  color_space: string | null;
  fit_mode: string | null;
  watermark: boolean;
  /** Video-only encoding parameters (NULL on image profiles, and on the
   *  poster/thumbnail video profiles, which are frame grabs rather than
   *  transcodes). See pg-migrations/046. */
  video_codec: string | null;
  video_crf: number | null;
  audio_codec: string | null;
  audio_bitrate: string | null;
  video_preset: string | null;
  is_active: boolean;
  is_default: boolean;
  sort_order: number;
}

/**
 * Idempotent boot-time backfill: migration 044 seeds the standard profiles for
 * the tenants that existed when it ran, so a tenant created afterwards (seed,
 * platform admin, tests) would otherwise have none.
 */
export async function ensureRenditionProfiles(db: Db): Promise<void> {
  await db.run(`
    INSERT INTO rendition_profiles
      (tenant_id, name, code, max_width, max_height, target_dpi, target_format, quality, watermark, is_default, sort_order)
    SELECT t.id, p.name, p.code, p.max_width, p.max_height, p.target_dpi, p.target_format, p.quality, p.watermark, p.is_default, p.sort_order
    FROM tenants t
    CROSS JOIN (VALUES
      ('Thumbnail',        'thumbnail',        150,  150,  72,  'jpeg', 80,   false, true,  1),
      ('Web Optimized',    'web',              1200, NULL, 72,  'jpeg', 85,   false, true,  2),
      ('Email Safe',       'email',            600,  NULL, 72,  'jpeg', 80,   false, true,  3),
      ('Social Square',    'social_square',    1080, 1080, 72,  'jpeg', 90,   false, true,  4),
      ('Social Landscape', 'social_landscape', 1200, 630,  72,  'jpeg', 90,   false, true,  5),
      ('Social Story',     'social_story',     1080, 1920, 72,  'jpeg', 90,   false, true,  6),
      ('Presentation',     'presentation',     1920, 1080, 150, 'png',  NULL, false, true,  7),
      ('CLM Tablet',       'clm_tablet',       2048, NULL, 72,  'png',  NULL, false, true,  8),
      ('Print Ready',      'print',            NULL, NULL, 300, 'tiff', NULL, false, false, 9),
      ('Draft Watermark',  'draft_watermark',  1200, NULL, 72,  'jpeg', 85,   true,  false, 10)
    ) AS p(name, code, max_width, max_height, target_dpi, target_format, quality, watermark, is_default, sort_order)
    ON CONFLICT (tenant_id, code) DO NOTHING
  `);
  // Video ladder + frame grabs. Mirrors the seed in pg-migrations/046 for the
  // same reason as above; keep the two in sync.
  await db.run(`
    INSERT INTO rendition_profiles
      (tenant_id, name, code, description, media_type, max_width, max_height,
       target_format, video_codec, video_crf, audio_codec, audio_bitrate,
       video_preset, is_default, sort_order)
    SELECT t.id, p.name, p.code, p.description, 'video', p.max_width, p.max_height,
           p.target_format, p.video_codec, p.video_crf, p.audio_codec, p.audio_bitrate,
           p.video_preset, true, p.sort_order
    FROM tenants t
    CROSS JOIN (VALUES
      ('Video 1080p',        'video_1080p', 'Full HD 1920x1080 H.264 MP4',
       1920, 1080, 'mp4',  'libx264', 23,   'aac', '128k', 'medium', 20),
      ('Video 720p',         'video_720p',  'HD 1280x720 H.264 MP4',
       1280, 720,  'mp4',  'libx264', 23,   'aac', '128k', 'medium', 21),
      ('Video 480p',         'video_480p',  'SD 854x480 H.264 MP4 (mobile / low bandwidth)',
       854,  480,  'mp4',  'libx264', 23,   'aac', '128k', 'medium', 22),
      ('Video Poster Frame', 'video_poster','Poster frame thumbnail at 1 second',
       1280, 720,  'jpeg', NULL,      NULL, NULL,  NULL,   NULL,     23),
      ('Video Thumbnail',    'video_thumb', 'Small thumbnail for lists and grids',
       320,  180,  'jpeg', NULL,      NULL, NULL,  NULL,   NULL,     24)
    ) AS p(name, code, description, max_width, max_height, target_format,
           video_codec, video_crf, audio_codec, audio_bitrate, video_preset, sort_order)
    ON CONFLICT (tenant_id, code) DO NOTHING
  `);
}

/**
 * Active profiles for a tenant, ordered for display. `defaultOnly` limits to
 * the set generated automatically on upload; `mediaType` picks the pipeline
 * (image = Sharp, video = ffmpeg). Omitting `mediaType` returns both, which is
 * what the admin/display callers want — the generation paths must always pass
 * one, or an image upload would try to run the H.264 ladder over it.
 */
export async function listRenditionProfiles(
  db: Db,
  tenantId: number,
  defaultOnly = false,
  mediaType?: ProfileMediaType,
): Promise<RenditionProfileRow[]> {
  const params: unknown[] = [tenantId];
  let sql = `SELECT * FROM rendition_profiles
      WHERE tenant_id = ? AND is_active = true`;
  if (defaultOnly) sql += " AND is_default = true";
  if (mediaType) {
    sql += " AND media_type = ?";
    params.push(mediaType);
  }
  sql += " ORDER BY sort_order, id";
  return db.all<RenditionProfileRow>(sql, params);
}

export async function getRenditionProfileByCode(
  db: Db,
  tenantId: number,
  code: string,
): Promise<RenditionProfileRow | undefined> {
  return db.get<RenditionProfileRow>(
    "SELECT * FROM rendition_profiles WHERE tenant_id = ? AND code = ?",
    [tenantId, code],
  );
}
