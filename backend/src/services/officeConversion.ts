import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { logger } from "../lib/logger.js";

const CONVERT_TIMEOUT_MS = 60_000;

let cachedBinary: string | null | undefined;

/**
 * Discover the LibreOffice binary once per process. Returns null if neither
 * `soffice` nor `libreoffice` is on PATH. Result is cached.
 */
export function findOfficeBinary(): string | null {
  if (cachedBinary !== undefined) return cachedBinary;
  const windows = process.platform === "win32";
  const candidates = windows ? ["soffice.com", "soffice.exe", "libreoffice.exe"] : ["soffice", "libreoffice"];
  for (const cmd of candidates) {
    try {
      // Statically imported spawnSync, not `require("node:child_process")`.
      // The bundle injects a globalThis.require banner (see build.mjs), so the
      // require form worked in production — but under plain ESM (tsx, and
      // therefore every test) `require` is undefined, the ReferenceError was
      // swallowed by this same catch, and the function silently reported that
      // LibreOffice was missing on a machine where it was installed. Found
      // while building the brief PDF export (Roadmap #60), which reuses this
      // pipeline. Behaviour in the bundle is unchanged; it is the same call.
      const which = spawnSync(windows ? "where.exe" : "which", [cmd], { encoding: "utf8", windowsHide: true });
      const out = (which.stdout ?? "").split(/\r?\n/, 1)[0]?.trim();
      if (which.status === 0 && out) {
        cachedBinary = out;
        return out;
      }
    } catch { /* ignore */ }
  }
  cachedBinary = null;
  return null;
}

export function isOfficeConversionAvailable(): boolean {
  return findOfficeBinary() !== null;
}

export interface ConvertResult {
  outputPath: string;
}

/**
 * Convert an Office file to PDF using `soffice --headless`.
 *
 * Process semantics:
 * - We run with a per-process `-env:UserInstallation` so concurrent conversions
 *   don't fight over the same profile directory (default profile is locked
 *   exclusively by the first soffice instance).
 * - Hard timeout of 60s; on timeout the child is SIGKILL'd and the partial
 *   output (if any) is unlinked.
 * - Output filename is predictable: <basename>.pdf in outputDir.
 *
 * Throws on failure with a descriptive Error.
 */
export async function convertToPdf(inputPath: string, outputDir: string): Promise<ConvertResult> {
  const soffice = findOfficeBinary();
  if (!soffice) throw new Error("LibreOffice not available in this environment");

  if (!fs.existsSync(inputPath)) {
    throw new Error(`convertToPdf: input not found: ${inputPath}`);
  }
  fs.mkdirSync(outputDir, { recursive: true });

  // Predictable output filename: <stem>.pdf where stem comes from the input.
  const inputStem = path.basename(inputPath, path.extname(inputPath));
  const expectedOutput = path.join(outputDir, `${inputStem}.pdf`);
  // Clean any previous attempt — soffice happily overwrites but we want to
  // detect failure by absence of the file.
  try { fs.unlinkSync(expectedOutput); } catch { /* ignore */ }

  // Per-conversion profile dir keeps parallel soffice instances isolated.
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "soffice-profile-"));
  const profileUri = `-env:UserInstallation=${pathToFileURL(profileDir).href}`;

  const args = [
    "--headless",
    "--norestore",
    "--nologo",
    "--nodefault",
    "--nofirststartwizard",
    profileUri,
    "--convert-to", "pdf",
    "--outdir", outputDir,
    inputPath,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(soffice, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, CONVERT_TIMEOUT_MS);

    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`soffice spawn error: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // Cleanup profile dir — best effort.
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (killed) {
        reject(new Error(`soffice timed out after ${CONVERT_TIMEOUT_MS / 1000}s`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`soffice exited with code ${code}: ${stderr.trim() || stdout.trim() || "no output"}`));
        return;
      }
      resolve();
    });
  });

  if (!fs.existsSync(expectedOutput)) {
    throw new Error(`soffice reported success but no PDF appeared at ${expectedOutput}`);
  }

  logger.info({ inputPath, outputPath: expectedOutput }, "office conversion completed");
  return { outputPath: expectedOutput };
}
