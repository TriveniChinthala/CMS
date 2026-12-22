import { useEffect, useState } from "react";

/** Delays reflecting `value` by `delayMs` of no further changes — the
 *  standard guard for a query key driven by free-text input, so a search or
 *  preview request fires once typing pauses instead of once per keystroke. */
export function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}
