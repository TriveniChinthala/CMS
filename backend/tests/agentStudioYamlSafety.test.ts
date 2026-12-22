import { it } from "node:test";
import assert from "node:assert/strict";
import {
  parseSafeYaml,
  YamlSpecParseError,
} from "../src/services/agentStudio/specValidator.js";
it("rejects cyclic YAML without a stack overflow", () => {
  assert.throws(
    () => parseSafeYaml("root: &cycle\n  again: *cycle\n"),
    YamlSpecParseError,
  );
});
it("rejects oversized YAML before parsing", () => {
  assert.throws(() => parseSafeYaml("a: " + "x".repeat(100001)), /exceeds/);
});
it("accepts ordinary acyclic aliases", () => {
  assert.deepEqual(parseSafeYaml("a: &x {value: 1}\nb: *x"), {
    a: { value: 1 },
    b: { value: 1 },
  });
});
