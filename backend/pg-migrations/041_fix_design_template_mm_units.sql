-- migration 038 seeded 5 of the 13 standard design templates (Brochure,
-- Visual Aid, Journal Ad, Direct Mail, Press Release) with real-world A4
-- millimeters (210 x 297) for page_width_mm/page_height_mm and their zone
-- x/y/width/height, while the other 8 (Electronic Detail Aid, Email,
-- Presentation, Social Media, Video, Text Message, Website) were seeded with
-- plain pixel-scale numbers despite the same column names. Both the Design
-- Editor and the Template Zone Editor use these values directly as the
-- Fabric.js canvas's pixel width/height with no unit conversion, so any
-- template using true millimeters renders as a ~210x297px canvas — far too
-- small for its zones' text, which overlaps because font sizes are set in
-- normal (much larger relative to that canvas) pixel/point sizes.
--
-- Rescale the 5 true-millimeter templates (still at their as-seeded values)
-- to the same convention as the other 8, using the standard 96dpi mm->px
-- factor (210mm -> 794px, 297mm -> 1123px, the common "A4 at 96dpi" size).
-- Also rescale any already-saved (non-empty) design_instances.canvas_data
-- for those templates so existing drafts don't end up mismatched against
-- their now-larger template.
DO $$
DECLARE
  factor CONSTANT double precision := 96.0 / 25.4;
  affected_subtypes CONSTANT text[] := ARRAY['brochure', 'promotional_aid', 'print_advertising', 'mailing_letter', 'press_release'];
  tmpl RECORD;
  inst RECORD;
  obj jsonb;
  new_obj jsonb;
  new_canvas jsonb;
BEGIN
  FOR tmpl IN
    SELECT id FROM design_templates
    WHERE subtype_code = ANY(affected_subtypes) AND page_width_mm = 210 AND page_height_mm = 297
  LOOP
    UPDATE design_template_zones
    SET x = x * factor, y = y * factor, width = width * factor, height = height * factor
    WHERE template_id = tmpl.id;

    FOR inst IN
      SELECT id, canvas_data FROM design_instances
      WHERE template_id = tmpl.id AND jsonb_array_length(canvas_data) > 0
    LOOP
      new_canvas := '[]'::jsonb;
      FOR obj IN SELECT * FROM jsonb_array_elements(inst.canvas_data)
      LOOP
        new_obj := obj;
        IF new_obj ? 'left' THEN new_obj := jsonb_set(new_obj, '{left}', to_jsonb((new_obj->>'left')::numeric * factor)); END IF;
        IF new_obj ? 'top' THEN new_obj := jsonb_set(new_obj, '{top}', to_jsonb((new_obj->>'top')::numeric * factor)); END IF;
        IF new_obj ? 'width' THEN new_obj := jsonb_set(new_obj, '{width}', to_jsonb((new_obj->>'width')::numeric * factor)); END IF;
        IF new_obj ? 'height' THEN new_obj := jsonb_set(new_obj, '{height}', to_jsonb((new_obj->>'height')::numeric * factor)); END IF;
        IF new_obj ? 'radius' THEN new_obj := jsonb_set(new_obj, '{radius}', to_jsonb((new_obj->>'radius')::numeric * factor)); END IF;
        IF new_obj ? 'x1' THEN new_obj := jsonb_set(new_obj, '{x1}', to_jsonb((new_obj->>'x1')::numeric * factor)); END IF;
        IF new_obj ? 'y1' THEN new_obj := jsonb_set(new_obj, '{y1}', to_jsonb((new_obj->>'y1')::numeric * factor)); END IF;
        IF new_obj ? 'x2' THEN new_obj := jsonb_set(new_obj, '{x2}', to_jsonb((new_obj->>'x2')::numeric * factor)); END IF;
        IF new_obj ? 'y2' THEN new_obj := jsonb_set(new_obj, '{y2}', to_jsonb((new_obj->>'y2')::numeric * factor)); END IF;
        new_canvas := new_canvas || jsonb_build_array(new_obj);
      END LOOP;
      UPDATE design_instances SET canvas_data = new_canvas WHERE id = inst.id;
    END LOOP;

    UPDATE design_templates
    SET page_width_mm = page_width_mm * factor, page_height_mm = page_height_mm * factor
    WHERE id = tmpl.id;
  END LOOP;
END $$;
