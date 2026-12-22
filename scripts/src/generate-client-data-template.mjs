import ExcelJS from "exceljs";
import fs from "node:fs";

const OUT_DIR = "exports";
const OUT = `${OUT_DIR}/PromoVault-Client-Data-Template.xlsx`;
fs.mkdirSync(OUT_DIR, { recursive: true });

const wb = new ExcelJS.Workbook();
wb.creator = "PromoVault";

const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
const EXAMPLE_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } };

function addSheet(name, columns, examples, validations = {}) {
  const ws = wb.addWorksheet(name);
  ws.columns = columns.map((c) => ({ header: c.h, key: c.h, width: c.w ?? 24 }));
  const headerRow = ws.getRow(1);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = HEADER_FILL;
    cell.alignment = { horizontal: "center", vertical: "middle" };
  });
  headerRow.height = 22;
  ws.views = [{ state: "frozen", ySplit: 1 }];
  for (const ex of examples) {
    const row = ws.addRow(ex);
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.fill = EXAMPLE_FILL;
      cell.font = { italic: true, color: { argb: "FF808080" } };
    });
  }
  // Comment on required columns
  columns.forEach((c, i) => {
    if (c.req) {
      const cell = ws.getCell(1, i + 1);
      cell.value = `${c.h} *`;
    }
  });
  // Dropdown validations for rows 2..300
  for (const [colHeader, list] of Object.entries(validations)) {
    const idx = columns.findIndex((c) => c.h === colHeader);
    if (idx === -1) continue;
    const colLetter = ws.getColumn(idx + 1).letter;
    for (let r = 2; r <= 300; r++) {
      ws.getCell(`${colLetter}${r}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`"${list.join(",")}"`],
      };
    }
  }
  return ws;
}

// ---- Instructions sheet ----
const info = wb.addWorksheet("READ ME FIRST");
info.columns = [{ width: 110 }];
const lines = [
  ["PromoVault — Client Data Collection Template", { bold: true, size: 16 }],
  [""],
  ["Purpose: capture your organisation's master data so it can be loaded into PromoVault", {}],
  ["(brands, molecules, SKUs, claims, users, markets, and reference data).", {}],
  [""],
  ["How to fill this in:", { bold: true, size: 12 }],
  ["1. Each tab is one data type. Fill one row per record.", {}],
  ["2. Grey italic rows are EXAMPLES — please delete them before returning the file.", {}],
  ["3. Columns marked with * in the header are required.", {}],
  ["4. Some columns have dropdowns — please pick from the list where provided.", {}],
  ["5. Where a row refers to another tab (e.g. a SKU's Brand), use the exact Name from that tab.", {}],
  ["6. Dates should be entered as YYYY-MM-DD.", {}],
  ["7. Don't rename tabs or reorder columns — the import maps on these names.", {}],
  [""],
  ["Recommended fill order (later tabs reference earlier ones):", { bold: true, size: 12 }],
  ["Therapy Areas → Molecules → Brands → SKUs → Indications → Claims → PI Documents → Markets → Regulatory Authorities → Users", {}],
  [""],
  ["Questions? Reply to the email this file came with.", { italic: true }],
];
lines.forEach(([text, style], i) => {
  const cell = info.getCell(`A${i + 1}`);
  cell.value = text;
  cell.font = { size: 11, ...style };
});

addSheet(
  "Therapy Areas",
  [
    { h: "Therapy Area Name", w: 30, req: 1 },
    { h: "Parent Therapy Area (if sub-area)", w: 32 },
  ],
  [["Diabetes", ""], ["Type 2 Diabetes", "Diabetes"]],
);

addSheet(
  "Molecules",
  [
    { h: "INN / Generic Name", w: 28, req: 1 },
    { h: "ATC Code", w: 14 },
    { h: "Therapeutic Class", w: 30 },
    { h: "Route of Administration", w: 24 },
    { h: "Available Strengths", w: 28 },
    { h: "Combination Product? (Yes/No)", w: 26 },
    { h: "Component Molecules (if combination)", w: 34 },
  ],
  [
    ["Empagliflozin", "A10BK03", "SGLT2 inhibitor", "Oral", "10 mg, 25 mg", "No", ""],
    ["Empagliflozin + Linagliptin", "A10BD19", "SGLT2i + DPP-4i", "Oral", "10/5 mg, 25/5 mg", "Yes", "Empagliflozin; Linagliptin"],
  ],
  { "Combination Product? (Yes/No)": ["Yes", "No"], "Route of Administration": ["Oral", "Injection", "Infusion", "Topical", "Inhalation", "Other"] },
);

addSheet(
  "Brands",
  [
    { h: "Brand Name", w: 24, req: 1 },
    { h: "Molecule (INN)", w: 28, req: 1 },
    { h: "Status", w: 16 },
    { h: "Launch Year", w: 14 },
    { h: "Registered Countries (ISO codes, comma-separated)", w: 44 },
  ],
  [["Empazox-L", "Empagliflozin + Linagliptin", "Active", "2022", "IND, MMR, VNM, THA"]],
  { Status: ["Active", "Pipeline", "Discontinued"] },
);

addSheet(
  "SKUs",
  [
    { h: "SKU Code", w: 20, req: 1 },
    { h: "Brand Name", w: 24, req: 1 },
    { h: "Label / Description", w: 36, req: 1 },
    { h: "Strength", w: 16 },
    { h: "Dosage Form", w: 26 },
    { h: "Pack Size", w: 18 },
    { h: "Active? (Yes/No)", w: 16 },
  ],
  [["EMP+L-25-10S", "Empazox-L", "Empazox-L 25 mg — 10 tablets", "25 mg", "Tablet", "10 tablets", "Yes"]],
  {
    "Dosage Form": ["Tablet", "Capsule", "Powder for injection", "Solution for injection", "Solution for injection (pen)", "Solution for injection (PFS)", "Suspension for injection", "Syrup", "Cream", "Other"],
    "Active? (Yes/No)": ["Yes", "No"],
  },
);

addSheet(
  "Indications",
  [
    { h: "Indication Name", w: 40, req: 1 },
    { h: "Indication Code (optional)", w: 22 },
    { h: "Molecule (INN)", w: 28, req: 1 },
  ],
  [["Type 2 Diabetes Mellitus", "T2DM", "Empagliflozin"]],
);

addSheet(
  "Claims",
  [
    { h: "Claim Text", w: 70, req: 1 },
    { h: "Claim Type", w: 22, req: 1 },
    { h: "Brand Name", w: 22, req: 1 },
    { h: "Molecule (INN)", w: 26 },
    { h: "Approval Status", w: 18 },
    { h: "Expiry Date (YYYY-MM-DD)", w: 24 },
    { h: "Supporting Reference (PI section / study)", w: 40 },
  ],
  [["Empazox-L reduces HbA1c by up to 1.2% at 24 weeks vs placebo", "efficacy", "Empazox-L", "Empagliflozin + Linagliptin", "Approved", "2027-06-30", "PI Section 5.1 / EMPA-REG study"]],
  {
    "Claim Type": ["efficacy", "safety", "dosage", "administration", "mechanism", "comparative", "clinical_evidence", "differentiator", "economic", "patient_population"],
    "Approval Status": ["Approved", "Draft", "Withdrawn"],
  },
);

addSheet(
  "PI Documents",
  [
    { h: "Brand Name", w: 22, req: 1 },
    { h: "Country (ISO code)", w: 18, req: 1 },
    { h: "PI Version", w: 14, req: 1 },
    { h: "Effective Date (YYYY-MM-DD)", w: 26 },
    { h: "Source / Link (optional)", w: 40 },
  ],
  [["Empazox-L", "IND", "v3.0", "2025-11-01", "https://cdsco.gov.in/..."]],
);

addSheet(
  "Markets",
  [
    { h: "Country (ISO code)", w: 18, req: 1 },
    { h: "Country Name", w: 26, req: 1 },
    { h: "Working Days", w: 22 },
    { h: "Public Holidays (YYYY-MM-DD, comma-separated)", w: 60 },
  ],
  [["IND", "India", "Mon-Fri", "2026-01-26, 2026-08-15, 2026-10-02"]],
  { "Working Days": ["Mon-Fri", "Mon-Sat", "Sun-Thu"] },
);

addSheet(
  "Regulatory Authorities",
  [
    { h: "Authority Name", w: 40, req: 1 },
    { h: "Country (ISO code)", w: 18, req: 1 },
    { h: "Region", w: 20 },
    { h: "Regulatory Framework / Code", w: 40 },
  ],
  [["Central Drugs Standard Control Organisation (CDSCO)", "IND", "South Asia", "UCPMP 2024"]],
);

addSheet(
  "Users",
  [
    { h: "Full Name", w: 26, req: 1 },
    { h: "Email", w: 32, req: 1 },
    { h: "Role", w: 28, req: 1 },
    { h: "Brand Scope (comma-separated, blank = all brands)", w: 44 },
    { h: "Country Scope (ISO codes, blank = all)", w: 34 },
    { h: "Timezone", w: 22 },
  ],
  [["Dr. Suresh Rao", "suresh.rao@client.com", "Medical Reviewer", "Empazox-L", "IND, MMR", "Asia/Kolkata"]],
  { Role: ["Tenant Admin", "Country SPOC", "Therapy Lead Marketing", "Medical Reviewer", "Designer", "Compliance Officer", "Gmt Head", "Legal Reviewer"] },
);

await wb.xlsx.writeFile(OUT);
console.log("Wrote", OUT);
