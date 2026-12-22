export function effectiveModels<T extends { alias: string; tenant_id: number | null; version: number }>(models: T[]): T[] {
  const effective = new Map<string, T>();
  for (const row of models) {
    const current = effective.get(row.alias);
    if (!current || (row.tenant_id !== null && current.tenant_id === null) ||
      (row.tenant_id === current.tenant_id && row.version > current.version))
      effective.set(row.alias, row);
  }
  return [...effective.values()];
}
