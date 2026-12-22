// Reference data (therapy areas, molecules, brands, products, SKUs, business units, divisions, languages, methods of
// delivery) can be set inactive. An inactive value is kept for history but must not be offered when a new record is made.
//
// The admin list endpoints return every row, active or not (the Reference Data screens need all of them), so a picker
// in a create or edit form filters with `activeOnly`. A value the record being edited already holds stays in the list,
// so the form can still show it.

interface MaybeInactive {
  id?: number | string;
  status?: string | null;
  is_active?: number | boolean | null;
}

/** True unless the row says it is inactive. A row with no status column (countries, authorities) is always active. */
export function isActiveRow(row: MaybeInactive): boolean {
  if (row.status != null) return row.status === "active";
  if (row.is_active != null) return row.is_active === true || Number(row.is_active) === 1;
  return true;
}

/**
 * The rows to offer in a picker: the active ones, plus the rows whose id is in `keep` (the value already chosen or saved).
 * `keep` may hold numbers, numeric strings, null or undefined; only the ids that match a row matter.
 */
export function activeOnly<T extends MaybeInactive>(
  rows: readonly T[] | undefined | null,
  keep?: ReadonlyArray<number | string | null | undefined> | number | string | null,
): T[] {
  const keepIds = new Set(
    (Array.isArray(keep) ? keep : [keep])
      .filter((k): k is number | string => k !== null && k !== undefined && k !== "")
      .map((k) => String(k)),
  );
  return (rows ?? []).filter((r) => isActiveRow(r) || (r.id != null && keepIds.has(String(r.id))));
}
