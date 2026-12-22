import "./helpers/loadTestEnv.js";
import assert from "node:assert/strict";
import { it } from "node:test";
import { redactAgentResultPayload } from "../src/services/agentStudio/jobs.js";
import { redactValue } from "../src/services/audit.js";

it("preserves finite PDF line coordinates without changing result or audit credential masking", () => {
  const masked = "***REDACTED***";
  const result = {
    document: { y: 12, access_token: "synthetic-token" },
    layout: {
      lines_by_block: {
        p1_b1: [
          { y: 12.25, text: "Synthetic line", secret: "synthetic-secret" },
          { y: "untrusted string" },
          { y: Infinity },
        ],
        p1_b2: { y: 3 },
      },
    },
  };
  assert.deepEqual(redactAgentResultPayload(result), {
    document: { y: masked, access_token: masked },
    layout: {
      lines_by_block: {
        p1_b1: [
          { y: 12.25, text: "Synthetic line", secret: masked },
          { y: masked },
          { y: masked },
        ],
        p1_b2: { y: masked },
      },
    },
  });
  assert.deepEqual(redactValue({ y: 12.25, access_token: "synthetic-token" }), {
    y: masked,
    access_token: masked,
  });
  assert.equal(result.layout.lines_by_block.p1_b1[0]!.y, 12.25);
});
