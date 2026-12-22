import assert from "node:assert/strict";
import test from "node:test";
import { piSourceTables } from "./piTables";

test("keeps only parseable source tables with unambiguous block identity", () => {
  const table = (id: string, rows: unknown) => ({
    block_id: id,
    kind: "table",
    table_rows: rows,
  });
  const source = {
    document: {
      pages: [
        {
          page_number: 1,
          blocks: [
            table("good", [["dose", "10 mg"]]),
            table("malformed", [["dose", 10]]),
            { block_id: "duplicate", kind: "paragraph" },
          ],
        },
        {
          page_number: 2,
          blocks: [table("duplicate", [["different provenance"]])],
        },
        { page_number: 0, blocks: [table("unverified-page", [["bad"]])] },
      ],
    },
  };
  assert.deepEqual(
    [...piSourceTables(source)],
    [["good", { page: 1, rows: [["dose", "10 mg"]] }]],
  );
  assert.equal(piSourceTables({}).size, 0);
});
