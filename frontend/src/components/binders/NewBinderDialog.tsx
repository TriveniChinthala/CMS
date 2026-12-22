import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import type { BinderRow, BinderVisibility } from "./binderApi";
import { VisibilityPicker } from "./BinderBadges";

interface TemplateOption { id: number; label: string; section_count: number; rule_count: number; planned_count: number }

/**
 * "New binder" — shared by the Library binder panel and the binder list page,
 * so the create flow (plain binder, or a copy of an active template) lives in
 * one place. `parentId` null creates a top-level binder.
 */
export function NewBinderDialog({
  open, parentId, parentName, onOpenChange, onCreated, onError,
}: {
  open: boolean;
  parentId: number | null;
  parentName: string | null;
  onOpenChange: (open: boolean) => void;
  onCreated: (binder: BinderRow) => void;
  onError: (e: Error) => void;
}) {
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState("");
  // A section inherits its parent's visibility unless narrowed here (the
  // server refuses a wider one), so it starts at "inherit" and omits the field.
  const initialVisibility: BinderVisibility | "inherit" = parentId === null ? "tenant" : "inherit";
  const [visibility, setVisibility] = useState<BinderVisibility | "inherit">(initialVisibility);
  const [brand, setBrand] = useState("");
  useEffect(() => { if (open) { setName(""); setTemplateId(""); setVisibility(initialVisibility); setBrand(""); } }, [open, initialVisibility]);

  // Brands for a division-only binder: the brand is what maps it to divisions.
  const brandsQ = useQuery({
    queryKey: ["ref", "brands"],
    queryFn: () => apiFetch<Array<{ id: number; name?: string }>>("/api/admin/reference/brands"),
    enabled: open && visibility === "division",
  });

  const templatesQ = useQuery({
    queryKey: ["document-binders", "templates"],
    queryFn: () => apiFetch<{ templates: TemplateOption[] }>("/api/document-binders/templates"),
    enabled: open,
  });

  const createMut = useMutation({
    mutationFn: (v: { name: string; parent_binder_id: number | null; visibility_scope?: BinderVisibility; brand_id?: number }) =>
      templateId
        ? apiPost<{ binder: BinderRow }>("/api/document-binders/from-template", { ...v, template_id: Number(templateId) })
        : apiPost<{ binder: BinderRow }>("/api/document-binders", v),
    onSuccess: (data) => onCreated(data.binder),
    onError,
  });

  const needsBrand = visibility === "division" && !brand;
  const submit = () => {
    if (!name.trim() || needsBrand || createMut.isPending) return;
    createMut.mutate({
      name: name.trim(), parent_binder_id: parentId,
      ...(visibility !== "inherit" ? { visibility_scope: visibility } : {}),
      ...(visibility === "division" && brand ? { brand_id: Number(brand) } : {}),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>New binder</DialogTitle>
          <DialogDescription>
            {parentName ? `Created inside "${parentName}".` : "Created at the top level."}
          </DialogDescription>
        </DialogHeader>
        {(templatesQ.data?.templates.length ?? 0) > 0 && (
          <div className="space-y-1">
            <label htmlFor="binder-template" className="text-sm font-medium">Start from a template (optional)</label>
            <select
              id="binder-template"
              className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
              data-testid="select-binder-template"
            >
              <option value="">Empty binder</option>
              {(templatesQ.data?.templates ?? []).map((t) => (
                <option key={t.id} value={String(t.id)}>
                  {t.label} — {t.section_count} sections, {t.rule_count} filing rules, {t.planned_count} planned
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">The template's structure is copied; later changes to either do not affect the other.</p>
          </div>
        )}
        <Input
          autoFocus
          value={name}
          maxLength={120}
          placeholder="e.g. Q3 Launch — Glycomet"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
          aria-label="Binder name"
          data-testid="input-new-binder-name"
        />
        <VisibilityPicker<BinderVisibility | "inherit"> value={visibility} onChange={setVisibility} name="new-binder-visibility" allowInherit={parentId !== null} />
        {visibility === "division" && (
          <div className="space-y-1">
            <label htmlFor="new-binder-brand" className="text-sm font-medium">Brand</label>
            <select
              id="new-binder-brand"
              className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
              value={brand}
              onChange={(e) => setBrand(e.target.value)}
              data-testid="select-new-binder-brand"
            >
              <option value="">— choose a brand —</option>
              {activeOnly(brandsQ.data, brand).map((b) => <option key={b.id} value={String(b.id)}>{b.name ?? `#${b.id}`}</option>)}
            </select>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!name.trim() || needsBrand || createMut.isPending} onClick={submit} data-testid="button-create-binder">
            {createMut.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Create
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
