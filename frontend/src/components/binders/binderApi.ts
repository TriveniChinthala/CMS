/**
 * Shared binder types, query keys and small helpers for the binder page, the
 * Library binder panel and the create-in-binder flows.
 */
import type { DragEvent } from "react";
import { apiFetch } from "@/lib/api";

export interface BinderRow {
  id: number;
  name: string;
  parent_binder_id: number | null;
  created_by: number;
  created_at: string;
  section_number: string | null;
  position: number;
  show_section_numbers: boolean;
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  target_country: string | null;
  thumbnail_document_id: number | null;
  locked_at: string | null;
  locked_by: number | null;
  lock_version: number;
  last_auto_filed_at: string | null;
  last_auto_filed_by: number | null;
  /** Who may see the binder itself (migration 112). */
  visibility_scope: BinderVisibility;
  /** Lifecycle (migration 113). */
  lifecycle_status: BinderLifecycle;
  archived_at: string | null;
  archived_by: number | null;
  archive_reason: string | null;
  /** Present with ?counts=1 — caller-visible counts. */
  document_count?: number;
  document_count_recursive?: number;
  /** The caller's rights on this row (GET / and GET /list; server-computed). */
  can_manage?: boolean;
  can_unlock?: boolean;
}

export type BinderVisibility = "tenant" | "division" | "private";
export type BinderLifecycle = "draft" | "active" | "locked" | "archived";

export interface BinderDetail {
  binder: BinderRow;
  breadcrumbs: Array<{ id: number; name: string; section_number: string | null }>;
  root_id: number;
  show_section_numbers: boolean;
  thumbnail: { document_id: number; asset_id: number | null; mime_type: string | null } | null;
  context_labels: { brand: string | null; molecule: string | null; therapy_area: string | null };
  /** Own value, else the nearest ancestor's — what a new document here starts from. */
  effective_defaults: {
    brand_id: number | null;
    molecule_id: number | null;
    therapy_area_id: number | null;
    target_country: string | null;
  };
  /** governing_binder_id: the locked binder freezing this one (itself or an ancestor). */
  lock: { governing_binder_id: number | null; locked_at: string | null; locked_by_name: string | null; lock_version: number };
  auto_filing: { last_at: string | null; last_by_name: string | null };
  /** The top-level binder's lifecycle — a section follows it. */
  lifecycle: {
    status: BinderLifecycle;
    root_id: number;
    archived_at: string | null;
    archived_by_name: string | null;
    archive_reason: string | null;
  };
  /** What the CALLER may do here (services/binderPermissions.ts on the server). */
  permissions: BinderPermissions;
}

export interface BinderPermissions {
  /** Rename, move, delete, visibility, lock, lifecycle, rules, ordering, planned slots. */
  can_manage: boolean;
  /** Create Draft (unlock): the user who locked it or a tenant admin. */
  can_unlock: boolean;
  /** File documents (still subject to lock / archive and per-document read access). */
  can_file: boolean;
}

export interface OutlineMember {
  member_id: number;
  binder_id: number;
  position: number;
  added_at: string;
  document_id: number;
  document_number: string;
  title: string;
  current_stage_name: string | null;
  document_state_name: string | null;
  document_state_color: string | null;
  brand_name: string | null;
  document_type_label: string | null;
  is_disabled: number;
  /** Version binding: null = unbound (latest). */
  bound_version_id: number | null;
  bound_major: number | null;
  bound_minor: number | null;
  current_major: number | null;
  current_minor: number | null;
  /** How the document got here: filed by a person, or by auto-filing. */
  origin: "manual" | "auto";
  /** Who filed it — they may remove it again without manage rights. */
  added_by: number;
}

export interface PlannedSlot {
  id: number;
  binder_id: number;
  title: string;
  object_type_id: number | null;
  document_type_id: number | null;
  document_type_label: string | null;
  position: number;
  resulting_document_id: number | null;
}

export interface OutlineSection extends BinderRow {
  planned: PlannedSlot[];
  depth: number;
  direct_count: number;
  recursive_count: number;
  members: OutlineMember[];
  member_total: number;
  matched?: boolean;
}

export interface BinderOutline {
  sections: OutlineSection[];
  q: string | null;
}

/** One row of the binder list page (GET /api/document-binders/list). */
export interface BinderListItem extends Omit<BinderRow, "document_count" | "document_count_recursive"> {
  brand_name: string | null;
  created_by_name: string | null;
  section_count: number;
  /** Recursive, caller-visible; null when counts are unavailable for the caller. */
  document_count: number | null;
  last_modified_at: string;
  thumbnail: { document_id: number; asset_id: number | null; mime_type: string | null } | null;
}

export interface BinderListResponse {
  binders: BinderListItem[];
  total: number;
  page: number;
  page_size: number;
  creators: Array<{ id: number; name: string }>;
}

export const BINDERS_KEY = ["document-binders"] as const;
export const binderDetailKey = (id: number) => ["document-binders", "detail", id] as const;
export const binderOutlineKey = (id: number, q: string) => ["document-binders", "outline", id, q] as const;

export function fetchBinderDetail(id: number): Promise<BinderDetail> {
  return apiFetch<BinderDetail>(`/api/document-binders/${id}`);
}

/** "1.2 Name" when numbering is on and the section has a number. */
export function sectionLabel(b: { name: string; section_number: string | null }, showNumbers: boolean): string {
  return showNumbers && b.section_number ? `${b.section_number} ${b.name}` : b.name;
}

export interface BinderNode extends BinderRow {
  children: BinderNode[];
}

/** Flat rows (already in position order) -> a tree. */
export function buildBinderTree<T extends BinderRow>(rows: T[]): Array<T & { children: Array<T & { children: unknown[] }> }> {
  type N = T & { children: N[] };
  const byId = new Map<number, N>();
  for (const r of rows) byId.set(r.id, { ...r, children: [] } as N);
  const roots: N[] = [];
  for (const node of byId.values()) {
    const parent = node.parent_binder_id === null ? null : byId.get(node.parent_binder_id);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots as Array<T & { children: Array<T & { children: unknown[] }> }>;
}

/** The root's numbering flag governs a whole tree. */
export function rootOf(rows: BinderRow[], id: number): BinderRow | undefined {
  const byId = new Map(rows.map((r) => [r.id, r]));
  let cur = byId.get(id);
  for (let i = 0; cur && cur.parent_binder_id !== null && i < 12; i++) {
    cur = byId.get(cur.parent_binder_id);
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Drag-and-drop payloads (native HTML5 DnD — no library).
// ---------------------------------------------------------------------------

export const DND_DOC = "application/x-sciagen-binder-document";
export const DND_SECTION = "application/x-sciagen-binder-section";
export const DND_LIBRARY_DOC = "application/x-sciagen-library-document";

export interface DragDoc { documentId: number; fromBinderId: number }
export interface DragSection { binderId: number; parentId: number | null }

export function readDrag<T>(e: DragEvent, type: string): T | null {
  try {
    const raw = e.dataTransfer.getData(type);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function hasDragType(e: DragEvent, type: string): boolean {
  return Array.from(e.dataTransfer.types ?? []).includes(type);
}

/** Move `id` to sit before `beforeId` (or to the end when beforeId is null). */
export function reorderIds(ids: number[], id: number, beforeId: number | null): number[] {
  const without = ids.filter((x) => x !== id);
  if (beforeId === null) return [...without, id];
  const idx = without.indexOf(beforeId);
  if (idx < 0) return [...without, id];
  return [...without.slice(0, idx), id, ...without.slice(idx)];
}

/** Swap `id` with its neighbour in direction `delta` (-1 up, +1 down). */
export function nudgeIds(ids: number[], id: number, delta: -1 | 1): number[] | null {
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return null;
  const next = [...ids];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

export function boundLabel(m: Pick<OutlineMember, "bound_version_id" | "bound_major" | "bound_minor" | "current_major" | "current_minor">): string {
  if (m.bound_version_id !== null) return `v${m.bound_major ?? 0}.${m.bound_minor ?? 0}`;
  return m.current_major !== null ? `latest (v${m.current_major}.${m.current_minor ?? 0})` : "latest";
}
