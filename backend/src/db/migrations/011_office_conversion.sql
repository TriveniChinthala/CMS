-- 011_office_conversion.sql — Step 12B: Office conversion + extended file types
--
-- Adds three nullable columns to the assets table so we can track the async
-- LibreOffice headless conversion of Office files (PPTX/PPT/DOCX/DOC/XLSX/XLS)
-- to PDF — which is what the preview modal renders and what the watermarker
-- stamps. Originals are preserved unwatermarked (Designers may need them for
-- re-edits); the converted PDF is the distribution copy.
--
-- conversion_status values:
--   'not_applicable' — non-Office file types (pdf/png/jpg/.../mp4/.../indd/…)
--   'pending'        — upload accepted, conversion job queued/in-flight
--   'completed'      — converted PDF on disk + converted_pdf_path populated
--   'failed'         — soffice returned non-zero or timed out; see conversion_error
--   'unavailable'    — soffice not present in this environment

ALTER TABLE assets ADD COLUMN converted_pdf_path TEXT;
ALTER TABLE assets ADD COLUMN conversion_status  TEXT DEFAULT 'not_applicable';
ALTER TABLE assets ADD COLUMN conversion_error   TEXT;
