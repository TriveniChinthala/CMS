/** A field key for a label: "Doctor name" -> "doctorName" (lowercase start, letters/digits only, max 40). */
export const keyFromLabel = (label: string): string => {
  const words = label.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const k = words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join("");
  return (/^[a-z]/.test(k) ? k : k ? `f${k}` : "field").slice(0, 40);
};

/** Keys a rep field may not use: Salesforce or the CMS fills these. Mirrors the server. */
export const RESERVED_FIELD_KEYS: ReadonlySet<string> = new Set(["attachments", "recipient_name", "hcp", "rep", "territory"]);
