import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, getToolByName, describeToolParams } from "../src/mcp/toolRegistry.js";

// ---------------------------------------------------------------------------
// Phase 5 — AI ecosystem playground. toolRegistry.ts is the single source of
// truth shared with the real MCP server (mcp/server.ts) — these tests cover
// the introspection helpers the playground route/UI depend on.
// ---------------------------------------------------------------------------

describe("mcp/toolRegistry", () => {
  it("exposes exactly the 9 documented tools", () => {
    assert.equal(TOOLS.length, 9);
    assert.ok(TOOLS.every((t) => t.name && t.description && typeof t.run === "function"));
  });

  it("getToolByName finds a real tool and returns undefined for a bogus name", () => {
    assert.equal(getToolByName("list_brands")?.name, "list_brands");
    assert.equal(getToolByName("does_not_exist"), undefined);
  });

  it("describeToolParams marks required vs optional params with the right types", () => {
    const tool = getToolByName("search_approved_content")!;
    const params = describeToolParams(tool);
    assert.deepEqual(params.find((p) => p.name === "query"), { name: "query", type: "string", required: true });
    assert.deepEqual(params.find((p) => p.name === "brandId"), { name: "brandId", type: "number", required: false });
    assert.deepEqual(params.find((p) => p.name === "limit"), { name: "limit", type: "number", required: false });
  });

  it("every tool's params round-trip through describeToolParams without throwing", () => {
    for (const tool of TOOLS) {
      const params = describeToolParams(tool);
      assert.equal(params.length, Object.keys(tool.inputSchema).length);
    }
  });
});
