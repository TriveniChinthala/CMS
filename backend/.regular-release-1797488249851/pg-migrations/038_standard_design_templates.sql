-- Standard Template system, part 2: the 12 standard design templates (13
-- design_templates rows — Social Media has a square + landscape variant)
-- with their zone layouts, seeded per existing tenant. Zone coordinates are
-- illustrative, not pixel-perfect (per the brief) — real content-subtype
-- codes come from content_taxonomy, seeded in migration 037.
--
-- Each template is its own WITH ... RETURNING id / INSERT ... SELECT pair
-- (rather than one big CROSS JOIN) because every template has a different
-- zone set, and ON CONFLICT DO NOTHING on design_templates' natural key
-- keeps re-running this safe.

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Electronic Detail Aid', 'electronic_detail_aid', 1024, 768, 5, 'landscape', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 1024, 80, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 50, 120, 924, 100, 1::integer, 1::integer, '{"max_chars":80,"min_font_size":36}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278,280,281]'::jsonb, 2),
  ('subheadline', 'subheadline', 1, 50, 230, 924, 60, 1::integer, 0::integer, '{"max_chars":120}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('image_zone', 'image_zone', 1, 50, 310, 500, 350, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Product image or key visual', '[]'::jsonb, 4),
  ('indication_statement', 'indication_statement', 1, 580, 310, 394, 120, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Auto-populated from approved indication', '[]'::jsonb, 5),
  ('brand_footer', 'brand_footer', 1, 0, 688, 1024, 80, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('brand_header', 'brand_header', 2, 0, 0, 1024, 60, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 2, 50, 80, 924, 60, 1::integer, 1::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278,280,281]'::jsonb, 2),
  ('body_text', 'body_text', 2, 50, 150, 500, 380, 1::integer, 1::integer, '{"max_chars":500}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 2, 50, 150, 500, 380, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Drag approved claims here', '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('chart_zone', 'chart_zone', 2, 580, 150, 394, 250, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Clinical data chart', '[]'::jsonb, 5),
  ('image_zone', 'image_zone', 2, 580, 410, 394, 120, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[131,276]'::jsonb, 6),
  ('references', 'references', 2, 50, 540, 924, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Auto-generated from linked claims', '[]'::jsonb, 7),
  ('safety_info', 'safety_info', 2, 50, 630, 924, 50, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 8),
  ('brand_footer', 'brand_footer', 2, 0, 688, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 9),
  ('brand_header', 'brand_header', 3, 0, 0, 1024, 60, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 3, 50, 80, 924, 60, 1::integer, 1::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278,280,281]'::jsonb, 2),
  ('body_text', 'body_text', 3, 50, 150, 500, 380, 1::integer, 1::integer, '{"max_chars":500}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 3, 50, 150, 500, 380, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Drag approved claims here', '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('chart_zone', 'chart_zone', 3, 580, 150, 394, 250, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Clinical data chart', '[]'::jsonb, 5),
  ('image_zone', 'image_zone', 3, 580, 410, 394, 120, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[131,276]'::jsonb, 6),
  ('references', 'references', 3, 50, 540, 924, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Auto-generated from linked claims', '[]'::jsonb, 7),
  ('safety_info', 'safety_info', 3, 50, 630, 924, 50, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 8),
  ('brand_footer', 'brand_footer', 3, 0, 688, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 9),
  ('brand_header', 'brand_header', 4, 0, 0, 1024, 60, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 4, 50, 80, 924, 60, 1::integer, 1::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278,280,281]'::jsonb, 2),
  ('body_text', 'body_text', 4, 50, 150, 500, 380, 1::integer, 1::integer, '{"max_chars":500}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 4, 50, 150, 500, 380, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Drag approved claims here', '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('chart_zone', 'chart_zone', 4, 580, 150, 394, 250, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Clinical data chart', '[]'::jsonb, 5),
  ('image_zone', 'image_zone', 4, 580, 410, 394, 120, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[131,276]'::jsonb, 6),
  ('references', 'references', 4, 50, 540, 924, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Auto-generated from linked claims', '[]'::jsonb, 7),
  ('safety_info', 'safety_info', 4, 50, 630, 924, 50, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 8),
  ('brand_footer', 'brand_footer', 4, 0, 688, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 9),
  ('brand_header', 'brand_header', 5, 0, 0, 1024, 60, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 5, 50, 80, 924, 40, 0::integer, 0::integer, '{}'::jsonb, '{"text":"Important Safety Information"}'::jsonb, NULL, '[]'::jsonb, 2),
  ('isi_section', 'isi_section', 5, 50, 130, 924, 450, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Auto-populated from PI', '[37,38,39,40]'::jsonb, 3),
  ('pi_section', 'pi_section', 5, 50, 590, 924, 90, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('brand_footer', 'brand_footer', 5, 0, 688, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Approved Email', 'email', 600, 900, 1, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('email_preheader', 'email_preheader', 1, 0, 0, 600, 30, 1::integer, 0::integer, '{"max_chars":100}'::jsonb, NULL::jsonb, 'Preview text shown in email client inbox', '[]'::jsonb, 1),
  ('brand_header', 'brand_header', 1, 0, 30, 600, 80, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('headline', 'headline', 1, 20, 120, 560, 50, 1::integer, 1::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 3),
  ('image_zone', 'image_zone', 1, 20, 180, 560, 200, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Hero image. Max 200KB. Format: JPG/PNG.', '[]'::jsonb, 4),
  ('body_text', 'body_text', 1, 20, 390, 560, 200, 1::integer, 1::integer, '{"max_chars":300}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('claims_zone', 'claims_zone', 1, 20, 390, 560, 200, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11]'::jsonb, 6),
  ('cta_zone', 'cta_zone', 1, 170, 600, 260, 50, 1::integer, 1::integer, '{"max_chars":30}'::jsonb, NULL::jsonb, 'Call-to-action button', '[]'::jsonb, 7),
  ('safety_info', 'safety_info', 1, 20, 660, 560, 80, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 8),
  ('disclaimer', 'disclaimer', 1, 20, 750, 560, 40, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 9),
  ('unsubscribe', 'unsubscribe', 1, 20, 800, 560, 30, 0::integer, 1::integer, '{}'::jsonb, '{"text":"To unsubscribe from these communications, click here."}'::jsonb, NULL, '[]'::jsonb, 10),
  ('references', 'references', 1, 20, 840, 560, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 11),
  ('brand_footer', 'brand_footer', 1, 0, 880, 600, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 12)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Brochure (2-page)', 'brochure', 210, 297, 2, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 210, 25, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 15, 35, 180, 30, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('subheadline', 'subheadline', 1, 15, 70, 180, 20, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('image_zone', 'image_zone', 1, 15, 95, 180, 100, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Key visual or product image', '[]'::jsonb, 4),
  ('body_text', 'body_text', 1, 15, 200, 85, 60, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('claims_zone', 'claims_zone', 1, 105, 200, 90, 60, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11]'::jsonb, 6),
  ('safety_info', 'safety_info', 1, 15, 265, 180, 20, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 7),
  ('brand_footer', 'brand_footer', 1, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 8),
  ('brand_header', 'brand_header', 2, 0, 0, 210, 15, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 2, 15, 20, 180, 20, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('body_text', 'body_text', 2, 15, 45, 85, 100, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('chart_zone', 'chart_zone', 2, 105, 45, 90, 80, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('table_zone', 'table_zone', 2, 15, 150, 180, 50, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('references', 'references', 2, 15, 205, 180, 30, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('isi_section', 'isi_section', 2, 15, 240, 180, 40, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[37,38,39,40]'::jsonb, 7),
  ('brand_footer', 'brand_footer', 2, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 8)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Visual Aid', 'promotional_aid', 210, 297, 2, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 210, 25, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 15, 35, 180, 30, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('subheadline', 'subheadline', 1, 15, 70, 180, 20, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('image_zone', 'image_zone', 1, 15, 95, 180, 100, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Key visual or product image', '[]'::jsonb, 4),
  ('body_text', 'body_text', 1, 15, 200, 85, 60, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('claims_zone', 'claims_zone', 1, 105, 200, 90, 60, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11]'::jsonb, 6),
  ('brand_footer', 'brand_footer', 1, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 7),
  ('brand_header', 'brand_header', 2, 0, 0, 210, 15, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 2, 15, 20, 180, 20, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('body_text', 'body_text', 2, 15, 45, 85, 80, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('chart_zone', 'chart_zone', 2, 105, 45, 90, 80, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('references', 'references', 2, 15, 130, 180, 20, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('safety_info', 'safety_info', 2, 15, 212, 180, 75, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Minimum 25% of page height per fair-balance guidance', '[33,34,35,36]'::jsonb, 6),
  ('brand_footer', 'brand_footer', 2, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 7)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Presentation', 'presentation', 1024, 768, 10, 'landscape', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 1024, 80, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 50, 300, 924, 100, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('subheadline', 'subheadline', 1, 50, 410, 924, 60, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('image_zone', 'image_zone', 1, 262, 500, 500, 180, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('brand_footer', 'brand_footer', 1, 0, 688, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('headline', 'headline', 2, 50, 60, 924, 60, 1::integer, 1::integer, '{}'::jsonb, '{"text":"Agenda"}'::jsonb, NULL, '[]'::jsonb, 1),
  ('body_text', 'body_text', 2, 50, 140, 924, 550, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Bulleted agenda list', '[]'::jsonb, 2),
  ('headline', 'headline', 3, 50, 60, 924, 60, 1::integer, 1::integer, '{"max_chars":70}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 1),
  ('body_text', 'body_text', 3, 50, 140, 440, 460, 1::integer, 0::integer, '{"max_chars":600}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('chart_zone', 'chart_zone', 3, 520, 140, 454, 300, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 3, 50, 140, 440, 460, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('image_zone', 'image_zone', 3, 520, 460, 454, 140, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('references', 'references', 3, 50, 610, 924, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('safety_info', 'safety_info', 3, 50, 660, 924, 60, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 7),
  ('headline', 'headline', 4, 50, 60, 924, 60, 1::integer, 1::integer, '{"max_chars":70}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 1),
  ('body_text', 'body_text', 4, 50, 140, 440, 460, 1::integer, 0::integer, '{"max_chars":600}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('chart_zone', 'chart_zone', 4, 520, 140, 454, 300, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 4, 50, 140, 440, 460, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('image_zone', 'image_zone', 4, 520, 460, 454, 140, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('references', 'references', 4, 50, 610, 924, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('safety_info', 'safety_info', 4, 50, 660, 924, 60, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 7),
  ('headline', 'headline', 5, 50, 60, 924, 60, 1::integer, 1::integer, '{"max_chars":70}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 1),
  ('body_text', 'body_text', 5, 50, 140, 440, 460, 1::integer, 0::integer, '{"max_chars":600}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('chart_zone', 'chart_zone', 5, 520, 140, 454, 300, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 5, 50, 140, 440, 460, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('image_zone', 'image_zone', 5, 520, 460, 454, 140, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('references', 'references', 5, 50, 610, 924, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('safety_info', 'safety_info', 5, 50, 660, 924, 60, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 7),
  ('headline', 'headline', 6, 50, 60, 924, 60, 1::integer, 1::integer, '{"max_chars":70}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 1),
  ('body_text', 'body_text', 6, 50, 140, 440, 460, 1::integer, 0::integer, '{"max_chars":600}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('chart_zone', 'chart_zone', 6, 520, 140, 454, 300, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 6, 50, 140, 440, 460, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('image_zone', 'image_zone', 6, 520, 460, 454, 140, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('references', 'references', 6, 50, 610, 924, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('safety_info', 'safety_info', 6, 50, 660, 924, 60, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 7),
  ('headline', 'headline', 7, 50, 60, 924, 60, 1::integer, 1::integer, '{"max_chars":70}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 1),
  ('body_text', 'body_text', 7, 50, 140, 440, 460, 1::integer, 0::integer, '{"max_chars":600}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('chart_zone', 'chart_zone', 7, 520, 140, 454, 300, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 7, 50, 140, 440, 460, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11,136,137]'::jsonb, 4),
  ('image_zone', 'image_zone', 7, 520, 460, 454, 140, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('references', 'references', 7, 50, 610, 924, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 6),
  ('safety_info', 'safety_info', 7, 50, 660, 924, 60, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 7),
  ('headline', 'headline', 8, 50, 60, 924, 60, 1::integer, 1::integer, '{}'::jsonb, '{"text":"Summary"}'::jsonb, NULL, '[]'::jsonb, 1),
  ('body_text', 'body_text', 8, 50, 140, 924, 550, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Key takeaways', '[]'::jsonb, 2),
  ('headline', 'headline', 9, 50, 60, 924, 40, 0::integer, 0::integer, '{}'::jsonb, '{"text":"Important Safety Information"}'::jsonb, NULL, '[]'::jsonb, 1),
  ('isi_section', 'isi_section', 9, 50, 110, 924, 470, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[37,38,39,40]'::jsonb, 2),
  ('pi_section', 'pi_section', 9, 50, 600, 924, 90, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('brand_header', 'brand_header', 10, 0, 0, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 10, 50, 300, 924, 100, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('cta_zone', 'cta_zone', 10, 362, 450, 300, 60, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Call-to-action', '[]'::jsonb, 3),
  ('brand_footer', 'brand_footer', 10, 0, 688, 1024, 80, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Social Media Post (Square)', 'social_media', 1080, 1080, 1, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('image_zone', 'image_zone', 1, 0, 0, 1080, 810, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 40, 830, 1000, 60, 1::integer, 0::integer, '{"max_chars":80}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('body_text', 'body_text', 1, 40, 900, 700, 80, 1::integer, 0::integer, '{"max_chars":150}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('logo_zone', 'logo_zone', 1, 860, 940, 180, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('disclaimer', 'disclaimer', 1, 40, 1010, 700, 40, 0::integer, 0::integer, '{"max_chars":100}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Social Media Post (Landscape)', 'social_media', 1200, 630, 1, 'landscape', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('image_zone', 'image_zone', 1, 0, 0, 1200, 470, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 40, 490, 1120, 50, 1::integer, 0::integer, '{"max_chars":80}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('body_text', 'body_text', 1, 40, 545, 800, 50, 1::integer, 0::integer, '{"max_chars":150}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('logo_zone', 'logo_zone', 1, 960, 545, 160, 60, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('disclaimer', 'disclaimer', 1, 40, 600, 800, 25, 0::integer, 0::integer, '{"max_chars":100}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Journal Ad', 'print_advertising', 210, 297, 1, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('headline', 'headline', 1, 15, 15, 180, 30, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 1),
  ('image_zone', 'image_zone', 1, 15, 50, 180, 100, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('body_text', 'body_text', 1, 15, 155, 85, 50, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 1, 105, 155, 90, 50, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11]'::jsonb, 4),
  ('packshot_zone', 'packshot_zone', 1, 140, 210, 55, 40, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Product pack shot', '[]'::jsonb, 5),
  ('safety_info', 'safety_info', 1, 15, 215, 120, 50, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 6),
  ('references', 'references', 1, 15, 270, 180, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 7),
  ('brand_footer', 'brand_footer', 1, 0, 285, 210, 12, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 8)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Video Storyboard', 'video', 1920, 1080, 6, 'landscape', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 1920, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 80, 130, 1760, 80, 1::integer, 0::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, 'Scene title', '[]'::jsonb, 2),
  ('image_zone', 'image_zone', 1, 80, 230, 1100, 700, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Scene visual / storyboard frame', '[]'::jsonb, 3),
  ('body_text', 'body_text', 1, 1220, 230, 620, 700, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Voiceover / narration script', '[]'::jsonb, 4),
  ('brand_header', 'brand_header', 2, 0, 0, 1920, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 2, 80, 130, 1760, 80, 1::integer, 0::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, 'Scene title', '[]'::jsonb, 2),
  ('image_zone', 'image_zone', 2, 80, 230, 1100, 700, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Scene visual / storyboard frame', '[]'::jsonb, 3),
  ('body_text', 'body_text', 2, 1220, 230, 620, 700, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Voiceover / narration script', '[]'::jsonb, 4),
  ('brand_header', 'brand_header', 3, 0, 0, 1920, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 3, 80, 130, 1760, 80, 1::integer, 0::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, 'Scene title', '[]'::jsonb, 2),
  ('image_zone', 'image_zone', 3, 80, 230, 1100, 700, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Scene visual / storyboard frame', '[]'::jsonb, 3),
  ('body_text', 'body_text', 3, 1220, 230, 620, 700, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Voiceover / narration script', '[]'::jsonb, 4),
  ('brand_header', 'brand_header', 4, 0, 0, 1920, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 4, 80, 130, 1760, 80, 1::integer, 0::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, 'Scene title', '[]'::jsonb, 2),
  ('image_zone', 'image_zone', 4, 80, 230, 1100, 700, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Scene visual / storyboard frame', '[]'::jsonb, 3),
  ('body_text', 'body_text', 4, 1220, 230, 620, 700, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Voiceover / narration script', '[]'::jsonb, 4),
  ('brand_header', 'brand_header', 5, 0, 0, 1920, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 5, 80, 130, 1760, 80, 1::integer, 0::integer, '{"max_chars":60}'::jsonb, NULL::jsonb, 'Scene title', '[]'::jsonb, 2),
  ('image_zone', 'image_zone', 5, 80, 230, 1100, 700, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Scene visual / storyboard frame', '[]'::jsonb, 3),
  ('body_text', 'body_text', 5, 1220, 230, 620, 700, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Voiceover / narration script', '[]'::jsonb, 4),
  ('brand_header', 'brand_header', 6, 0, 0, 1920, 100, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 6, 80, 130, 1760, 60, 0::integer, 0::integer, '{}'::jsonb, '{"text":"Important Safety Information"}'::jsonb, NULL, '[]'::jsonb, 2),
  ('isi_section', 'isi_section', 6, 80, 210, 1760, 700, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[37,38,39,40]'::jsonb, 3),
  ('safety_info', 'safety_info', 6, 80, 930, 1760, 100, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 4)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Direct Mail', 'mailing_letter', 210, 297, 1, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 210, 25, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 15, 35, 180, 25, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('body_text', 'body_text', 1, 15, 65, 180, 140, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('claims_zone', 'claims_zone', 1, 15, 65, 180, 140, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11]'::jsonb, 4),
  ('cta_zone', 'cta_zone', 1, 65, 210, 80, 25, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Call-to-action', '[]'::jsonb, 5),
  ('safety_info', 'safety_info', 1, 15, 240, 180, 30, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 6),
  ('disclaimer', 'disclaimer', 1, 15, 273, 180, 12, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 7),
  ('brand_footer', 'brand_footer', 1, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 8)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Press Release', 'press_release', 210, 297, 2, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('logo_zone', 'logo_zone', 1, 15, 15, 50, 20, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 15, 45, 180, 30, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('subheadline', 'subheadline', 1, 15, 78, 180, 15, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Dateline', '[]'::jsonb, 3),
  ('body_text', 'body_text', 1, 15, 100, 180, 170, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4),
  ('brand_footer', 'brand_footer', 1, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('body_text', 'body_text', 2, 15, 20, 180, 220, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Continued body content', '[]'::jsonb, 1),
  ('references', 'references', 2, 15, 245, 180, 20, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 2),
  ('disclaimer', 'disclaimer', 2, 15, 268, 180, 15, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('brand_footer', 'brand_footer', 2, 0, 287, 210, 10, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 4)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Text Message', 'text_communication', 375, 667, 1, 'portrait', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('body_text', 'body_text', 1, 20, 40, 335, 200, 1::integer, 1::integer, '{"max_chars":160}'::jsonb, NULL::jsonb, 'SMS body — 160 character limit', '[]'::jsonb, 1),
  ('cta_zone', 'cta_zone', 1, 20, 250, 335, 40, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Tracked URL', '[]'::jsonb, 2),
  ('disclaimer', 'disclaimer', 1, 20, 560, 335, 40, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('unsubscribe', 'unsubscribe', 1, 20, 610, 335, 30, 0::integer, 0::integer, '{}'::jsonb, '{"text":"Reply STOP to opt out."}'::jsonb, NULL, '[]'::jsonb, 4)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

WITH inserted AS (
  INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, is_standard)
  SELECT id, 'Standard Website Page', 'website', 1440, 900, 1, 'landscape', 1
  FROM tenants
  ON CONFLICT (tenant_id, subtype_code, name) DO NOTHING
  RETURNING id
)
INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
SELECT inserted.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height, z.is_editable, z.is_required, z.constraints, z.default_content, z.help_text, z.mlr_checks, z.sort_order
FROM inserted
CROSS JOIN (VALUES
  ('brand_header', 'brand_header', 1, 0, 0, 1440, 90, 0::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 1),
  ('headline', 'headline', 1, 100, 130, 1240, 80, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[275,276,277,278]'::jsonb, 2),
  ('subheadline', 'subheadline', 1, 100, 220, 1240, 50, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 3),
  ('image_zone', 'image_zone', 1, 100, 290, 1240, 300, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, 'Hero image', '[]'::jsonb, 4),
  ('body_text', 'body_text', 1, 100, 610, 600, 200, 1::integer, 1::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 5),
  ('claims_zone', 'claims_zone', 1, 740, 610, 600, 200, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[1,2,3,9,10,11]'::jsonb, 6),
  ('chart_zone', 'chart_zone', 1, 100, 820, 600, 0, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 7),
  ('cta_zone', 'cta_zone', 1, 620, 830, 200, 50, 1::integer, 0::integer, '{}'::jsonb, NULL::jsonb, 'Call-to-action', '[]'::jsonb, 8),
  ('safety_info', 'safety_info', 1, 100, 900, 1240, 0, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[33,34,35,36]'::jsonb, 9),
  ('references', 'references', 1, 100, 900, 1240, 0, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 10),
  ('brand_footer', 'brand_footer', 1, 0, 850, 1440, 50, 0::integer, 0::integer, '{}'::jsonb, NULL::jsonb, NULL, '[]'::jsonb, 11)
) AS z(zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order);

