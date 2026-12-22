import { createHash } from "node:crypto";
/** Proposed D04 helper only. Does not replace published-spec or persisted-result hashes. */
export const RESULT_CHECKSUM_ALGORITHM = "jcs-rfc8785-sha256-v1";
function unicode(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff))
        throw new TypeError("Unpaired UTF-16 surrogate");
    } else if (c >= 0xdc00 && c <= 0xdfff)
      throw new TypeError("Unpaired UTF-16 surrogate");
  }
  return JSON.stringify(s);
}
export function canonicalResultJson(value: unknown): string {
  const active = new Set<object>();
  function encode(v: unknown): string {
    if (v === null) return "null";
    if (typeof v === "string") return unicode(v);
    if (typeof v === "boolean") return v ? "true" : "false";
    // ECMAScript binary64 serialization is the RFC8785 number representation.
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new TypeError("Non-finite JSON number");
      return JSON.stringify(v);
    }
    if (typeof v !== "object") throw new TypeError("Non-JSON value");
    if (active.has(v)) throw new TypeError("Cyclic JSON value");
    if (Object.getOwnPropertySymbols(v).length)
      throw new TypeError("Symbol property is not JSON");
    active.add(v);
    try {
      if (Array.isArray(v)) {
        if (
          Object.keys(v).length !== v.length ||
          Array.from({ length: v.length }, (_, i) => i).some(
            (i) => !Object.hasOwn(v, i),
          )
        )
          throw new TypeError("Sparse or extended array");
        return (
          "[" +
          Array.from({ length: v.length }, (_, i) => {
            const d = Object.getOwnPropertyDescriptor(v, String(i))!;
            if (!Object.hasOwn(d, "value"))
              throw new TypeError("Accessor array element");
            return encode(d.value);
          }).join(",") +
          "]"
        );
      }
      if (
        Object.getPrototypeOf(v) !== Object.prototype &&
        Object.getPrototypeOf(v) !== null
      )
        throw new TypeError("JSON object required");
      if (Object.getOwnPropertySymbols(v).length)
        throw new TypeError("Symbol property is not JSON");
      // sort() compares UTF-16 code units, including supplementary-name pairs.
      return (
        "{" +
        Object.keys(v)
          .sort()
          .map((k) => {
            const d = Object.getOwnPropertyDescriptor(v, k)!;
            if (!Object.hasOwn(d, "value"))
              throw new TypeError("Accessor property is not JSON data");
            return unicode(k) + ":" + encode(d.value);
          })
          .join(",") +
        "}"
      );
    } finally {
      active.delete(v);
    }
  }
  return encode(value);
}
export function canonicalResultSha256(value: unknown): string {
  return createHash("sha256")
    .update(canonicalResultJson(value), "utf8")
    .digest("hex");
}
export function artifactBytesSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
