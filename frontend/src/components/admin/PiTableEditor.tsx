import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  PiStructuredTable,
  PiTableCell,
} from "@/features/agent-studio/review/piTables";

function cellMap(table: PiStructuredTable) {
  const map = new Map<string, PiTableCell>();
  for (const c of table.cells) {
    map.set(`${c.row}:${c.column}`, c);
  }
  return map;
}

function coveredSet(table: PiStructuredTable) {
  const covered = new Set<string>();
  for (const c of table.cells) {
    for (let r = c.row; r < c.row + c.rowspan; r++) {
      for (let col = c.column; col < c.column + c.colspan; col++) {
        if (r === c.row && col === c.column) continue;
        covered.add(`${r}:${col}`);
      }
    }
  }
  return covered;
}

export function PiTableEditor({
  table,
  onChange,
  onRemoveTable,
}: Readonly<{
  table: PiStructuredTable;
  onChange: (next: PiStructuredTable) => void;
  onRemoveTable?: () => void;
}>) {
  const map = cellMap(table);
  const covered = coveredSet(table);
  const hasMerges = table.cells.some((c) => c.rowspan > 1 || c.colspan > 1);

  const updateCell = (row: number, column: number, text: string) => {
    const key = `${row}:${column}`;
    const existing = map.get(key);
    const nextCells = existing
      ? table.cells.map((c) =>
          c.row === row && c.column === column ? { ...c, text } : c,
        )
      : [
          ...table.cells,
          {
            row,
            column,
            rowspan: 1,
            colspan: 1,
            text,
            is_header: row < table.header_row_count,
          },
        ];
    onChange({ ...table, cells: nextCells });
  };

  const addRow = () => {
    const r = table.row_count;
    const added: PiTableCell[] = [];
    for (let c = 0; c < table.column_count; c++) {
      added.push({
        row: r,
        column: c,
        rowspan: 1,
        colspan: 1,
        text: "",
        is_header: false,
      });
    }
    onChange({
      ...table,
      row_count: r + 1,
      cells: [...table.cells, ...added],
    });
  };

  const removeRow = (rowIdx: number) => {
    if (table.row_count <= 1) return;
    const nextCells = table.cells
      .filter((c) => c.row !== rowIdx)
      .map((c) => {
        if (c.row > rowIdx) return { ...c, row: c.row - 1 };
        if (c.row < rowIdx && c.row + c.rowspan > rowIdx) {
          return { ...c, rowspan: Math.max(1, c.rowspan - 1) };
        }
        return c;
      });
    onChange({
      ...table,
      row_count: table.row_count - 1,
      header_row_count: Math.min(table.header_row_count, Math.max(0, rowIdx < table.header_row_count ? table.header_row_count - 1 : table.header_row_count)),
      cells: nextCells,
    });
  };

  const addColumn = () => {
    const col = table.column_count;
    const added: PiTableCell[] = [];
    for (let r = 0; r < table.row_count; r++) {
      added.push({
        row: r,
        column: col,
        rowspan: 1,
        colspan: 1,
        text: "",
        is_header: r < table.header_row_count,
      });
    }
    onChange({
      ...table,
      column_count: col + 1,
      columns: [...table.columns, ""],
      cells: [...table.cells, ...added],
    });
  };

  const removeColumn = (colIdx: number) => {
    if (table.column_count <= 1) return;
    const nextCells = table.cells
      .filter((c) => c.column !== colIdx)
      .map((c) => {
        if (c.column > colIdx) return { ...c, column: c.column - 1 };
        if (c.column < colIdx && c.column + c.colspan > colIdx) {
          return { ...c, colspan: Math.max(1, c.colspan - 1) };
        }
        return c;
      });
    const nextCols = table.columns.filter((_, i) => i !== colIdx);
    onChange({
      ...table,
      column_count: table.column_count - 1,
      columns: nextCols.length ? nextCols : [""],
      cells: nextCells,
    });
  };

  return (
    <div className="min-w-0 space-y-1.5 rounded-md border bg-background p-2" data-testid="pi-table-editor">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          Table · p.{table.page} · {table.row_count}×{table.column_count}
          {hasMerges ? " · merged cells preserved" : ""}
        </span>
        <div className="flex items-center gap-1">
          <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={addRow}>
            <Plus className="mr-1 h-3 w-3" /> Row
          </Button>
          <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={addColumn}>
            <Plus className="mr-1 h-3 w-3" /> Column
          </Button>
          {onRemoveTable && (
            <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-destructive" onClick={onRemoveTable}>
              <Trash2 className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr>
              {Array.from({ length: table.column_count }).map((_, colIdx) => (
                <th key={colIdx} className="border bg-muted/40 px-1 py-0.5 text-center font-normal">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-5 px-1 text-[10px] text-muted-foreground hover:text-destructive"
                    disabled={table.column_count <= 1}
                    title={`Remove column ${colIdx + 1}`}
                    onClick={() => removeColumn(colIdx)}
                  >
                    Col {colIdx + 1} ×
                  </Button>
                </th>
              ))}
              <th className="w-8 border bg-muted/40" />
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: table.row_count }).map((_, rowIdx) => (
              <tr key={rowIdx} className={rowIdx < table.header_row_count ? "bg-muted/30" : ""}>
                {Array.from({ length: table.column_count }).map((_, colIdx) => {
                  const key = `${rowIdx}:${colIdx}`;
                  if (covered.has(key)) return null;
                  const cell = map.get(key);
                  const isHeader = Boolean(cell?.is_header || rowIdx < table.header_row_count);
                  return (
                    <td
                      key={colIdx}
                      rowSpan={cell?.rowspan ?? 1}
                      colSpan={cell?.colspan ?? 1}
                      className="min-w-[120px] border p-0.5 align-top"
                    >
                      <Input
                        value={cell?.text ?? ""}
                        aria-label={`Table row ${rowIdx + 1} column ${colIdx + 1}`}
                        onChange={(e) => updateCell(rowIdx, colIdx, e.target.value)}
                        className={`h-7 border-0 bg-transparent px-1.5 text-xs shadow-none focus-visible:ring-1 ${isHeader ? "font-semibold" : ""}`}
                      />
                    </td>
                  );
                })}
                <td className="border px-0.5 text-center align-middle">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6 text-muted-foreground hover:text-destructive"
                    disabled={table.row_count <= 1}
                    title={`Remove row ${rowIdx + 1}`}
                    onClick={() => removeRow(rowIdx)}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
