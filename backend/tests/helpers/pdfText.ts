import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractPdfText } from "../../src/services/claimScan.js";

let seq = 0;

/** All text in a generated PDF, pages joined — for asserting what a report actually prints. */
export async function pdfText(bytes: Uint8Array): Promise<string> {
  const file = path.join(os.tmpdir(), `report-test-${process.pid}-${seq++}.pdf`);
  fs.writeFileSync(file, bytes);
  try {
    return (await extractPdfText(file)).map((p) => p.text).join("\n");
  } finally {
    fs.rmSync(file, { force: true });
  }
}
