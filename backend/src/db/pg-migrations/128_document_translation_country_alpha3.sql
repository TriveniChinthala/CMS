-- Store translation target markets in the same canonical ISO alpha-3 format
-- used by the Countries administration screen and regulatory rules.
-- Migration 124 supplies cms_country_alpha3 and safely leaves unknown values
-- unchanged, so existing non-standard data is not silently lost.
UPDATE document_translations
   SET target_country_code = cms_country_alpha3(target_country_code)
 WHERE target_country_code IS DISTINCT FROM cms_country_alpha3(target_country_code);
