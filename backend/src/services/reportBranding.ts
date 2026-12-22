import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same resolution convention as backend/src/db/pg/index.ts's MIGRATIONS_DIR:
// __dirname at runtime is the bundled dist/ directory, so this resolves to
// backend/assets/sciagen-logo.png (copied there by build.mjs's copyAssets).
const LOGO_PATH = path.resolve(__dirname, "../assets/sciagen-logo.png");
const FONTS_DIR = path.resolve(__dirname, "../assets/fonts");

let cachedLogoBytes: Buffer | null = null;

export function getSciagenLogoBytes(): Buffer | null {
  if (cachedLogoBytes) return cachedLogoBytes;
  if (!fs.existsSync(LOGO_PATH)) return null;
  cachedLogoBytes = fs.readFileSync(LOGO_PATH);
  return cachedLogoBytes;
}

export interface ReportFontDescriptor {
  normal: string;
  bold: string;
  italics: string;
  bolditalics: string;
}

/**
 * pdfmake font-family descriptors for the Inter weights bundled alongside
 * the report generator (backend/src/assets/fonts, copied to
 * backend/assets/fonts by build.mjs's copyAssets — same convention as the
 * Sciagen logo). Unlike the logo, these aren't optional: a real report
 * document needs real typography, so this throws (via pdfmake's own
 * ENOENT) rather than silently degrading if the build step didn't run.
 */
export function getReportFonts(): Record<string, ReportFontDescriptor> {
  const regular = path.resolve(FONTS_DIR, "Inter-Regular.ttf");
  const medium = path.resolve(FONTS_DIR, "Inter-Medium.ttf");
  const semibold = path.resolve(FONTS_DIR, "Inter-SemiBold.ttf");
  const bold = path.resolve(FONTS_DIR, "Inter-Bold.ttf");
  return {
    Inter: { normal: regular, bold, italics: regular, bolditalics: bold },
    InterMedium: { normal: medium, bold: medium, italics: medium, bolditalics: medium },
    InterSemiBold: { normal: semibold, bold: semibold, italics: semibold, bolditalics: semibold },
  };
}
