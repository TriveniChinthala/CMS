export async function apiFetch<T = unknown>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: "request_failed" }));
    const code = typeof err?.error === "string" ? err.error : "request_failed";
    // Prefer human-readable detail/message over opaque codes like "server_error".
    let detail: string | null = null;
    if (typeof err?.detail === "string") detail = err.detail;
    else if (typeof err?.message === "string") detail = err.message;
    const msg = detail
      ?? (code === "server_error" ? "Something went wrong. Please try again." : code);
    const e = new Error(msg) as Error & { payload?: unknown; status?: number; code?: string };
    e.payload = err;
    e.status = res.status;
    e.code = code;
    throw e;
  }
  // 204 No Content has no body - return undefined cast to T so callers
  // that expect void don't blow up trying to parse "".
  if (res.status === 204) {
    return undefined as T;
  }
  return res.json() as Promise<T>;
}

export function apiPost<T = unknown>(url: string, body: unknown): Promise<T> {
  return apiFetch<T>(url, { method: "POST", body: JSON.stringify(body) });
}

export function apiPut<T = unknown>(url: string, body: unknown): Promise<T> {
  return apiFetch<T>(url, { method: "PUT", body: JSON.stringify(body) });
}

export function apiPatch<T = unknown>(url: string, body: unknown): Promise<T> {
  return apiFetch<T>(url, { method: "PATCH", body: JSON.stringify(body) });
}

export function apiDelete<T = unknown>(url: string): Promise<T> {
  return apiFetch<T>(url, { method: "DELETE" });
}
