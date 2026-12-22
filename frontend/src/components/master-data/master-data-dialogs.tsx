import { useCallback, useState, type ReactNode } from "react";
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import type { MasterDataTypeKey } from "@/lib/master-data-hub";
import { TherapyAreaDialog, type TherapyArea } from "./therapy-area-dialog";
import { MoleculeDialog, type Molecule } from "./molecule-dialog";
import { BrandDialog, type Brand, type BrandDefaults, type BrandLocks } from "./brand-dialog";
import { ProductDialog, type Product, type ProductDefaults, type ProductLocks } from "./product-dialog";
import { SkuDialog, type Sku, type SkuDefaults, type SkuLocks } from "./sku-dialog";
import { CountryDialog, type Country } from "./country-dialog";
import { DivisionDialog, type Division } from "./division-dialog";
import { BusinessUnitDialog, type BusinessUnit } from "./business-unit-dialog";
import { LanguageDialog, type Language } from "./language-dialog";
import { MethodOfDeliveryDialog, type Method } from "./method-of-delivery-dialog";
import { RegulatoryAuthorityDialog, type RegAuth } from "./regulatory-authority-dialog";
import { DocumentCategoryDialog, type DocumentCategory } from "./document-category-dialog";

// The Master Data hub opens the SAME create / edit dialogs the Reference Data screens use (this folder). This file
// only decides which one to mount: one dialog at a time, mounted only while it is open, so its reference queries run
// when it is needed and not before.

export interface MasterDataTypeEntry {
  key: MasterDataTypeKey;
  label: string;
  /** "New <singular>" */
  singular: string;
  /** The existing screen. */
  listPath: string;
}

/** The twelve types, in the order the hub lists them. */
export const MASTER_DATA_TYPE_ENTRIES: readonly MasterDataTypeEntry[] = [
  { key: "therapy_areas", label: "Therapy Areas", singular: "Therapy Area", listPath: "/app/admin/reference/therapy-areas" },
  { key: "molecules", label: "Molecules", singular: "Molecule", listPath: "/app/admin/reference/molecules" },
  { key: "brands", label: "Brands", singular: "Brand", listPath: "/app/admin/reference/brands" },
  { key: "products", label: "Products", singular: "Product", listPath: "/app/admin/reference/products" },
  { key: "skus", label: "SKUs", singular: "SKU", listPath: "/app/admin/reference/skus" },
  { key: "countries", label: "Countries", singular: "Country", listPath: "/app/admin/reference/countries" },
  { key: "divisions", label: "Divisions", singular: "Division", listPath: "/app/admin/reference/divisions" },
  { key: "business_units", label: "Business Units", singular: "Business Unit", listPath: "/app/admin/reference/business-units" },
  { key: "languages", label: "Languages", singular: "Language", listPath: "/app/admin/reference/languages" },
  { key: "methods_of_delivery", label: "Methods of Delivery", singular: "Method of Delivery", listPath: "/app/admin/reference/methods-of-delivery" },
  { key: "regulatory_authorities", label: "Regulatory Authorities", singular: "Regulatory Authority", listPath: "/app/admin/reference/regulatory-authorities" },
  { key: "document_categories", label: "Document Categories", singular: "Document Category", listPath: "/app/admin/reference/document-categories" },
];

export const typeEntry = (key: string): MasterDataTypeEntry | undefined => MASTER_DATA_TYPE_ENTRIES.find((t) => t.key === key);

/** What to open: a type, the record to edit (none = create), and for a new child the parent to start with and lock. */
export interface DialogRequest {
  type: MasterDataTypeKey;
  editing?: unknown;
  /** Therapy area: { parent_id }. Molecule: { therapy_area_id }. Brand: { therapy_area_id, molecule_id }. Product: { brand_id, therapy_area_id, molecule_id }. SKU: { brand_id, product_id, product_name }. */
  defaults?: Record<string, number | string | null | undefined>;
  /** Therapy area: { parent }. Molecule: { therapyArea }. Brand: { therapyArea, molecule }. Product: { brand, therapyArea, molecule }. SKU: { brand, product }. */
  lock?: Record<string, boolean | undefined>;
}

export function MasterDataDialog({ request, onClose, onSaved }: { request: DialogRequest | null; onClose: () => void; onSaved: () => void }): ReactNode {
  if (!request) return null;
  const common = { open: true, onOpenChange: (o: boolean) => { if (!o) onClose(); }, onSaved };
  const editing = request.editing ?? null;
  switch (request.type) {
    case "therapy_areas":
      return <TherapyAreaDialog {...common} editing={editing as TherapyArea | null} defaults={request.defaults as { parent_id?: number | null } | undefined} lockParent={request.lock?.parent} />;
    case "molecules":
      return <MoleculeDialog {...common} editing={editing as Molecule | null} defaults={request.defaults as { therapy_area_id?: number | null } | undefined} lockTherapyArea={request.lock?.therapyArea} />;
    case "brands":
      return <BrandDialog {...common} editing={editing as Brand | null} defaults={request.defaults as BrandDefaults | undefined} lock={request.lock as BrandLocks | undefined} />;
    case "products":
      return <ProductDialog {...common} editing={editing as Product | null} defaults={request.defaults as ProductDefaults | undefined} lock={request.lock as ProductLocks | undefined} />;
    case "skus":
      return <SkuDialog {...common} editing={editing as Sku | null} defaults={request.defaults as SkuDefaults | undefined} lock={request.lock as SkuLocks | undefined} />;
    case "countries":
      return <CountryDialog {...common} editing={editing as Country | null} />;
    case "divisions":
      return <DivisionDialog {...common} editing={editing as Division | null} />;
    case "business_units":
      return <BusinessUnitDialog {...common} editing={editing as BusinessUnit | null} />;
    case "languages":
      return <LanguageDialog {...common} editing={editing as Language | null} />;
    case "methods_of_delivery":
      return <MethodOfDeliveryDialog {...common} editing={editing as Method | null} />;
    case "regulatory_authorities":
      return <RegulatoryAuthorityDialog {...common} editing={editing as RegAuth | null} />;
    case "document_categories":
      return <DocumentCategoryDialog {...common} editing={editing as DocumentCategory | null} />;
  }
}

// ---------------------------------------------------------------------------
// Loading the record to edit (from a list of problems, the tree ...)
// ---------------------------------------------------------------------------

/** The list each screen loads (same key and URL, so the cache is shared); the record is found in it by id. */
const LISTS: Partial<Record<MasterDataTypeKey, { key: QueryKey; url: string }>> = {
  therapy_areas: { key: ["therapy-areas"], url: "/api/admin/reference/therapy-areas" },
  molecules: { key: ["molecules"], url: "/api/admin/reference/molecules" },
  brands: { key: ["brands"], url: "/api/admin/reference/brands" },
  countries: { key: ["countries", "include_aliases"], url: "/api/admin/reference/countries?include_aliases=1" },
  divisions: { key: ["admin", "divisions"], url: "/api/admin/reference/divisions" },
  business_units: { key: ["admin", "business-units"], url: "/api/admin/reference/business-units" },
  languages: { key: ["admin", "languages"], url: "/api/admin/reference/languages" },
  methods_of_delivery: { key: ["admin", "methods-of-delivery"], url: "/api/admin/reference/methods-of-delivery" },
  regulatory_authorities: { key: ["regulatory-authorities"], url: "/api/admin/reference/regulatory-authorities" },
  document_categories: { key: ["admin", "document-categories"], url: "/api/admin/reference/document-categories" },
};

export async function loadMasterDataRecord(qc: QueryClient, type: MasterDataTypeKey, id: number): Promise<unknown> {
  if (type === "products") return apiFetch(`/api/admin/reference/products/${id}`);
  if (type === "skus") return apiFetch(`/api/admin/reference/skus/${id}`);
  const list = LISTS[type];
  if (!list) throw new Error("unknown_type");
  const rows = await qc.fetchQuery({ queryKey: list.key, queryFn: () => apiFetch<Array<{ id: number }>>(list.url), staleTime: 15_000 });
  const found = rows.find((r) => Number(r.id) === id);
  if (!found) throw new Error("This record no longer exists.");
  return found;
}

/**
 * The hub's dialogs: `openNew` / `openChild` for a create, `openEdit` to edit a record by id. `element` goes anywhere in
 * the page; `onSaved` runs after any of them saves (the hub refreshes its own views there).
 */
export function useMasterDataDialogs(onSaved: () => void) {
  const qc = useQueryClient();
  const [request, setRequest] = useState<DialogRequest | null>(null);
  // A new key remounts the dialog, so a second request never shows the form of the first.
  const [serial, setSerial] = useState(0);

  const open = useCallback((r: DialogRequest) => {
    setSerial((n) => n + 1);
    setRequest(r);
  }, []);
  const openNew = useCallback((type: MasterDataTypeKey) => open({ type }), [open]);
  const openEdit = useCallback(async (type: MasterDataTypeKey, id: number) => {
    try {
      open({ type, editing: await loadMasterDataRecord(qc, type, id) });
    } catch (e) {
      toast({ title: "Could not open the record", description: (e as Error).message, variant: "destructive" });
    }
  }, [open, qc]);

  const element = (
    <MasterDataDialog key={serial} request={request} onClose={() => setRequest(null)} onSaved={onSaved} />
  );
  return { openNew, openChild: open, openEdit, openRecord: open, element };
}
