/** ASCII-safe empty-cell placeholder for tables/forms.
 *  Use this instead of Unicode em/en dashes so empty cells never mojibake on Windows.
 */
export const EMPTY_CELL = "-";

/** Return value if non-empty, otherwise EMPTY_CELL. */
export function emptyCell(value: string | null | undefined): string {
  return value && value.length > 0 ? value : EMPTY_CELL;
}
