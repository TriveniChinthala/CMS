/**
 * The content type of a document (promotional or non-promotional) is the one of the material type the author picked
 * when starting it ("Promotional Material", "Non-Promotional Material"). A document type is only a label inside that
 * material type: choosing one never changes the content type, and it is never filtered out or corrected because of a
 * flag it carries.
 *
 * Before this, the server took the content type from the document type's flag, so a promotional document paired with a
 * document type flagged non-promotional silently became non-promotional. Which document types a material type offers is
 * decided only by the admin's links (object_type_document_types).
 */
export type DocumentContentType = "promotional" | "non_promotional";

/**
 * A material type with no flag (unclassified, custom) is promotional, the lifecycle default, unless the author's role
 * only has non-promotional access: then it is non-promotional, so the author can read what they create. Only the
 * material type and the author's own role decide, never the document type.
 */
export function contentTypeOfMaterial(objectTypeFlag: string | null | undefined, authorScope: string[] | null = null): DocumentContentType {
  if (objectTypeFlag === "non_promotional") return "non_promotional";
  if (objectTypeFlag === "promotional") return "promotional";
  return authorScope !== null && !authorScope.includes("promotional") && authorScope.includes("non_promotional") ? "non_promotional" : "promotional";
}
