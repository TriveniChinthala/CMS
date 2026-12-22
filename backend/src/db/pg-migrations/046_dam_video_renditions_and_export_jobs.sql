-- DAM — video rendition profiles + job-tracked exports.
--
-- Builds on 044_dam_core.sql, which already created rendition_profiles and
-- asset_renditions. Everything here is additive (ADD COLUMN IF NOT EXISTS /
-- CREATE TABLE IF NOT EXISTS); no existing column, constraint or seeded row is
-- dropped, renamed or rewritten.
--
-- Before this migration, video renditions had no profiles of their own:
-- video-transcoder.ts attributed each ladder rung to the closest *image*
-- profile purely to satisfy asset_renditions.profile_id NOT NULL. The five
-- video profiles seeded below replace that workaround with real rows, so
-- media_type is what separates the Sharp pipeline from the ffmpeg one.

-- ---------------------------------------------------------------------------
-- rendition_profiles — video encoding parameters
-- ---------------------------------------------------------------------------

-- Every pre-existing profile is an image profile, which the DEFAULT gives them.
ALTER TABLE rendition_profiles ADD COLUMN IF NOT EXISTS media_type    text NOT NULL DEFAULT 'image';
ALTER TABLE rendition_profiles ADD COLUMN IF NOT EXISTS video_codec   text;
ALTER TABLE rendition_profiles ADD COLUMN IF NOT EXISTS video_crf     integer;
ALTER TABLE rendition_profiles ADD COLUMN IF NOT EXISTS audio_codec   text;
ALTER TABLE rendition_profiles ADD COLUMN IF NOT EXISTS audio_bitrate text;
ALTER TABLE rendition_profiles ADD COLUMN IF NOT EXISTS video_preset  text;

CREATE INDEX IF NOT EXISTS idx_rendition_profile_media
  ON rendition_profiles(tenant_id, media_type, is_active);

-- ---------------------------------------------------------------------------
-- asset_renditions — video rendition facts
-- ---------------------------------------------------------------------------

ALTER TABLE asset_renditions ADD COLUMN IF NOT EXISTS rendition_type   text NOT NULL DEFAULT 'image';
ALTER TABLE asset_renditions ADD COLUMN IF NOT EXISTS duration_seconds integer;
ALTER TABLE asset_renditions ADD COLUMN IF NOT EXISTS bitrate_kbps     integer;

-- Backfill the rows the pre-existing transcoder wrote. It only ever produced
-- mp4 ladder rungs and one jpg poster, which it named `*_video_poster.jpg`, so
-- those two patterns identify them exactly. Image renditions keep the 'image'
-- default. (LIKE's `_` wildcard is left as-is rather than escaped: it matches
-- the literal underscore we want plus nothing else that could occur here.)
UPDATE asset_renditions SET rendition_type = 'video'
 WHERE rendition_type = 'image' AND format IN ('mp4', 'webm', 'mov');
UPDATE asset_renditions SET rendition_type = 'poster'
 WHERE rendition_type = 'image' AND file_name LIKE '%video_poster.%';

-- ---------------------------------------------------------------------------
-- Seed the video rendition profiles for every existing tenant.
-- Same CROSS JOIN + ON CONFLICT DO NOTHING shape as the image seed in 044, so
-- re-running the migration set is a no-op. The five codes below do not collide
-- with any image profile code, so nothing existing is touched.
-- NOTE: services/dam/renditionProfiles.ts::ensureRenditionProfiles repeats this
-- seed at boot to cover tenants created after this migration ran — keep the two
-- in sync.
-- ---------------------------------------------------------------------------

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
   1920, 1080, 'mp4',  'libx264', 23,   'aac',      '128k',     'medium', 20),
  ('Video 720p',         'video_720p',  'HD 1280x720 H.264 MP4',
   1280, 720,  'mp4',  'libx264', 23,   'aac',      '128k',     'medium', 21),
  ('Video 480p',         'video_480p',  'SD 854x480 H.264 MP4 (mobile / low bandwidth)',
   854,  480,  'mp4',  'libx264', 23,   'aac',      '128k',     'medium', 22),
  ('Video Poster Frame', 'video_poster','Poster frame thumbnail at 1 second',
   1280, 720,  'jpeg', NULL,      NULL, NULL,       NULL,       NULL,     23),
  ('Video Thumbnail',    'video_thumb', 'Small thumbnail for lists and grids',
   320,  180,  'jpeg', NULL,      NULL, NULL,       NULL,       NULL,     24)
) AS p(name, code, description, max_width, max_height, target_format,
       video_codec, video_crf, audio_codec, audio_bitrate, video_preset, sort_order)
ON CONFLICT (tenant_id, code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- export_jobs — async ZIP / print-ready exports
--
-- The prior build's ZIP and print-ready endpoints built their output inline and
-- streamed it back on the same request, which blocks for as long as the export
-- takes and gives the caller no way to poll. These rows make an export a
-- trackable unit of work: created 'pending', flipped to 'processing' by the
-- worker, then 'complete' (with output_file_path / output_file_size) or
-- 'failed' (with error_message). expires_at drives the daily cleanup sweep,
-- which deletes both the row and the generated file.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS export_jobs (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  export_type      text NOT NULL,                -- zip | print_ready
  status           text NOT NULL DEFAULT 'pending', -- pending|processing|complete|failed
  parameters       jsonb NOT NULL DEFAULT '{}',
  total_items      integer DEFAULT 0,
  processed_items  integer DEFAULT 0,
  output_file_path text,
  output_file_name text,
  -- bigint, not integer: the ZIP endpoint allows up to 500 assets per export,
  -- which can comfortably exceed the 2 GB integer ceiling — and it would blow up
  -- only at the very end, after the whole archive had been built.
  output_file_size bigint,
  storage_provider text NOT NULL DEFAULT 'local',
  mime_type        text,
  note             text,                         -- e.g. "PDF unavailable, exported TIFF"
  error_message    text,
  requested_by     integer NOT NULL REFERENCES users(id),
  created_at       timestamptz DEFAULT NOW(),
  completed_at     timestamptz,
  expires_at       timestamptz
);
CREATE INDEX IF NOT EXISTS idx_export_jobs_requester
  ON export_jobs(tenant_id, requested_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_export_jobs_expiry ON export_jobs(expires_at);
