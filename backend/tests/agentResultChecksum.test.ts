import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  canonicalResultJson,
  canonicalResultSha256,
  artifactBytesSha256,
} from "../src/services/agentStudio/canonicalResultHash.js";
const vectors = JSON.parse(
  fs.readFileSync(
    new URL(
      "../integration-fixtures/shared-contracts/result-checksum-v1-vectors.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
for (const v of vectors.vectors)
  it(`canonical JSON golden vector: ${v.name}`, () => {
    const value = JSON.parse(v.input_json);
    assert.equal(canonicalResultJson(value), v.canonical_json);
    assert.equal(
      Buffer.from(canonicalResultJson(value), "utf8").toString("hex"),
      v.utf8_hex,
    );
    assert.equal(canonicalResultSha256(value), v.sha256);
  });
it("binary artifact checksum is exact bytes, independently specified", () =>
  assert.equal(
    artifactBytesSha256(Buffer.from(vectors.binary.bytes_hex, "hex")),
    vectors.binary.sha256,
  ));
it("rejects non-JSON, non-finite, custom and malformed Unicode values", () => {
  for (const v of [
    NaN,
    Infinity,
    -Infinity,
    undefined,
    1n,
    () => {},
    Symbol("x"),
    new Date(),
    "\ud800",
    "\udc00",
    { "\ud800": 1 },
    [undefined],
  ])
    assert.throws(() => canonicalResultJson(v));
  const cycle: any = {};
  cycle.self = cycle;
  assert.throws(() => canonicalResultJson(cycle));
  const a: any[] = [];
  a.length = 1;
  assert.throws(() => canonicalResultJson(a));
  assert.throws(() =>
    canonicalResultJson(
      Object.defineProperty({}, "x", {
        enumerable: true,
        get() {
          throw Error("getter must not run");
        },
      }),
    ),
  );
});
it("preserves input objects and Unicode normalization distinctions", () => {
  const o = { z: 1, a: 2 };
  canonicalResultJson(o);
  assert.deepEqual(Object.keys(o), ["z", "a"]);
  assert.notEqual(
    canonicalResultSha256("\u00e9"),
    canonicalResultSha256("e\u0301"),
  );
});

it("rejects array accessors and symbol properties without invoking them", () => {
  const array = [1];
  Object.defineProperty(array, "0", {
    get() {
      throw Error("accessor must not run");
    },
    enumerable: true,
  });
  assert.throws(() => canonicalResultJson(array), /Accessor/);
  const other = [1];
  Object.defineProperty(other, Symbol("x"), { value: 2 });
  assert.throws(() => canonicalResultJson(other), /Symbol/);
});
