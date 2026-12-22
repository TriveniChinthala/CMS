-- Checklist items 277 and 278 named one brand's typography (Calibri, H1 36pt
-- Navy, H2 26pt, body 22pt), so every brand failed them. Like item 275 (163),
-- the check is against the brand's own guidelines in CMS. Only the original
-- wording is replaced; an edited item is left alone.
UPDATE mlr_checklist_items
   SET checklist_item = 'Are the active CMS brand fonts used (approved font family, no unauthorized substitutes)?'
 WHERE item_number = 277
   AND checklist_item LIKE 'Is font family correct (Calibri primary%';

UPDATE mlr_checklist_items
   SET checklist_item = 'Are the active CMS brand typography sizes followed (heading and body size hierarchy)?'
 WHERE item_number = 278
   AND checklist_item LIKE 'Are typography hierarchy rules followed (H1 36pt Navy%';
