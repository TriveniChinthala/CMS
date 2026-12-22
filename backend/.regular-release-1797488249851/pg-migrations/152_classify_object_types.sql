-- Migration 152: classify the material types that were never classified.
--
-- A material type (object_types) carries the content type of the documents created under it: "promotional" or
-- "non_promotional". Until now no screen could set it, so a type an admin created or copied (for example
-- "Non promotional material") stayed unclassified and its documents came out promotional. The admin screen can
-- now set it. This fills the types that are still unclassified and are plainly named, from their name or slug:
--   "...non promotional...", "non-promotional", "non_promotional", "nonpromo..."  -> non_promotional
--   any other name or slug containing "promo"                                      -> promotional
-- A type that already has a classification is never changed, and a type whose name says neither stays unclassified
-- (treated as promotional) until an admin classifies it. Documents already created keep their stored content type.
UPDATE object_types
   SET content_type_flag = 'non_promotional'
 WHERE content_type_flag IS NULL
   AND (name ~* 'non[ _-]*promo' OR slug ~* 'non[ _-]*promo');

UPDATE object_types
   SET content_type_flag = 'promotional'
 WHERE content_type_flag IS NULL
   AND (name ~* 'promo' OR slug ~* 'promo');
