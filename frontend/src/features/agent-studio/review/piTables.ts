import { object } from "./importModel";

export interface PiTableCell {
  row: number;
  column: number;
  rowspan: number;
  colspan: number;
  text: string;
  bbox?: { x0: number; y0: number; x1: number; y1: number } | null;
  is_header: boolean;
}

export interface PiStructuredTable {
  page: number;
  bbox?: { x0: number; y0: number; x1: number; y1: number } | null;
  columns: string[];
  row_count: number;
  column_count: number;
  header_row_count: number;
  cells: PiTableCell[];
}

export type PiContentBlock =
  | { kind: "text"; content: string }
  | { kind: "table"; table: PiStructuredTable };

function bboxKey(page: number, bbox: unknown): string | null {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((n) => typeof n === "number")) {
    return null;
  }
  return `${page}:${bbox.map((n) => Math.round(n * 2) / 2).join(",")}`;
}

function normalizeBbox(bbox: unknown): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((n) => typeof n === "number")) {
    return null;
  }
  return { x0: bbox[0], y0: bbox[1], x1: bbox[2], y1: bbox[3] };
}

export function rowsToStructuredTable(
  page: number,
  rows: string[][],
  bbox?: { x0: number; y0: number; x1: number; y1: number } | null,
): PiStructuredTable {
  const columnCount = Math.max(1, rows.reduce((m, r) => Math.max(m, r.length), 0));
  const rowCount = Math.max(1, rows.length);
  const cells: PiTableCell[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] ?? [];
    for (let c = 0; c < columnCount; c++) {
      cells.push({
        row: r,
        column: c,
        rowspan: 1,
        colspan: 1,
        text: String(row[c] ?? ""),
        is_header: r === 0,
      });
    }
  }
  return {
    page,
    ...(bbox !== undefined ? { bbox } : {}),
    columns: Array(columnCount).fill(""),
    row_count: rowCount,
    column_count: columnCount,
    header_row_count: rows.length > 0 ? 1 : 0,
    cells,
  };
}

/**
 * Extract unique physical tables keyed by block_id. Deduplicates only when two
 * blocks point to the exact same physical table (same page + bbox), never
 * dropping genuinely distinct tables with similar headers or text.
 */
export function piSourceTables(source: unknown) {
  const result = new Map<string, { page: number; rows: string[][]; bbox?: { x0: number; y0: number; x1: number; y1: number } | null }>();
  const seenIds = new Set<string>();
  const seenBboxes = new Set<string>();
  const pages = object(object(source).document).pages;
  if (!Array.isArray(pages)) return result;
  for (const value of pages) {
    const page = object(value);
    if (
      typeof page.page_number !== "number" ||
      !Number.isSafeInteger(page.page_number) ||
      page.page_number < 1 ||
      !Array.isArray(page.blocks)
    )
      continue;
    for (const entry of page.blocks) {
      const block = object(entry);
      if (typeof block.block_id !== "string" || !block.block_id) continue;
      if (seenIds.has(block.block_id)) {
        result.delete(block.block_id);
        continue;
      }
      seenIds.add(block.block_id);
      if ((block.kind !== "table" && block.type !== "table") || !Array.isArray(block.table_rows)) continue;
      const rows = block.table_rows as unknown[];
      if (
        !rows.length ||
        !rows.every(
          (row): row is string[] =>
            Array.isArray(row) && row.every((cell) => typeof cell === "string"),
        )
      )
        continue;
      const physKey = bboxKey(page.page_number, block.bbox);
      if (physKey && seenBboxes.has(physKey)) continue;
      if (physKey) seenBboxes.add(physKey);
      const bbox = normalizeBbox(block.bbox);
      result.set(block.block_id, {
        page: page.page_number,
        rows,
        ...(bbox !== null ? { bbox } : {}),
      });
    }
  }
  return result;
}

/**
 * Build ordered text & table content blocks matching the section's exact PDF
 * reading order so preceding headings stay directly above their corresponding
 * table and physical duplicates are never emitted twice.
 */
export function buildOrderedPiBlocks(
  source: unknown,
  blockIds: string[],
): PiContentBlock[] {
  const byId = new Map<string, { page: number; block: Record<string, unknown> }>();
  const pages = object(object(source).document).pages;
  if (Array.isArray(pages)) {
    for (const value of pages) {
      const page = object(value);
      const pageNum = typeof page.page_number === "number" ? page.page_number : 1;
      if (!Array.isArray(page.blocks)) continue;
      for (const entry of page.blocks) {
        const block = object(entry);
        if (typeof block.block_id === "string" && block.block_id) {
          byId.set(block.block_id, { page: pageNum, block });
        }
      }
    }
  }
  const tables = piSourceTables(source);
  const emittedPhysKeys = new Set<string>();
  const out: PiContentBlock[] = [];
  for (const id of blockIds) {
    const table = tables.get(id);
    if (table) {
      const physKey = table.bbox
        ? `${table.page}:${Math.round(table.bbox.x0 * 2) / 2},${Math.round(table.bbox.y0 * 2) / 2},${Math.round(table.bbox.x1 * 2) / 2},${Math.round(table.bbox.y1 * 2) / 2}`
        : null;
      if (physKey && emittedPhysKeys.has(physKey)) continue;
      if (physKey) emittedPhysKeys.add(physKey);
      out.push({
        kind: "table",
        table: rowsToStructuredTable(table.page, table.rows, table.bbox),
      });
      continue;
    }
    const found = byId.get(id);
    if (!found) continue;
    const isTableBlock = found.block.kind === "table" || found.block.type === "table";
    if (isTableBlock) continue; // Skipped duplicate physical table.
    const text = typeof found.block.text === "string" ? found.block.text.trim() : "";
    if (!text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.kind === "text") {
      prev.content = `${prev.content}\n\n${text}`;
    } else {
      out.push({ kind: "text", content: text });
    }
  }
  return out;
}
