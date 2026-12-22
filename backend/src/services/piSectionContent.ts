import { z } from "zod";

const bounds = z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() }).nullable();
const index = z.number().int().nonnegative();
const span = z.number().int().positive();
const table = z.object({
  page: span,
  bbox: bounds.optional(),
  columns: z.array(z.string()),
  row_count: span,
  column_count: span,
  header_row_count: index,
  cells: z.array(z.object({
    row: index,
    column: index,
    rowspan: span,
    colspan: span,
    text: z.string(),
    bbox: bounds.optional(),
    is_header: z.boolean(),
  })),
}).refine((value) => {
  const { row_count: rows, column_count: columns, cells } = value;
  if (rows * columns > 100_000 || value.header_row_count > rows || value.columns.length !== columns) return false;
  const occupied = new Set<number>();
  for (const cell of cells) {
    if (cell.row + cell.rowspan > rows || cell.column + cell.colspan > columns) return false;
    for (let row = cell.row; row < cell.row + cell.rowspan; row++) {
      for (let column = cell.column; column < cell.column + cell.colspan; column++) {
        const position = row * columns + column;
        if (occupied.has(position)) return false;
        occupied.add(position);
      }
    }
  }
  return true;
});

const blocksSchema = z.array(z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), content: z.string() }),
  z.object({ kind: z.literal("table"), table }),
]));

export type PiSectionContentBlocks = z.infer<typeof blocksSchema>;

export class InvalidPiSectionContentError extends Error {}

export function parsePiSectionContentBlocks(value: unknown): PiSectionContentBlocks | undefined {
  if (value === undefined) return undefined;
  const parsed = blocksSchema.safeParse(value);
  if (!parsed.success) throw new InvalidPiSectionContentError("A section contains an invalid table or text block.");
  return parsed.data;
}

export function piSectionPlainText(blocks: PiSectionContentBlocks): string {
  return blocks.flatMap((block) => block.kind === "text" ? [block.content] : []).join("\n\n");
}
