import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, RefreshCw, Upload, Copy } from "lucide-react";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { TENANT_MENU_ITEMS } from "@/lib/tenantMenu";
import { useToast } from "@/hooks/use-toast";
import {
  createTenant, updateTenant, uploadTenantLogo, generateTempPassword,
  type PlatformTenant,
} from "@/lib/platform";

// CMS-264: the menu-item catalogue grouped as the sidebar groups it.
const PICKABLE_MENU_ITEMS = TENANT_MENU_ITEMS.filter((i) => !i.automatic);
const MENU_GROUPS = [...new Set(PICKABLE_MENU_ITEMS.map((i) => i.group))].map((group) => ({
  group,
  items: PICKABLE_MENU_ITEMS.filter((i) => i.group === group),
}));

function slugify(s: string) {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const ERROR_COPY: Record<string, string> = {
  slug_taken: "That slug is already in use. Choose another.",
  invalid_slug: "Slug may only contain lowercase letters, numbers, and hyphens.",
  invalid_admin_email: "Enter a valid admin email address.",
  weak_admin_password: "Temporary password must be at least 8 characters.",
  name_required: "Tenant name is required.",
  admin_name_required: "Admin name is required.",
  invalid_max_users: "Max users must be a whole number of 1 or more.",
  anthropic_not_configured: "Configure and enable Anthropic AI for this tenant before enabling Harvest Claims.",
};

interface Props {
  open: boolean;
  onClose: () => void;
  /** When set, the modal is in edit mode. */
  tenant?: PlatformTenant | null;
}

export default function TenantFormModal({ open, onClose, tenant }: Props) {
  const isEdit = !!tenant;
  const qc = useQueryClient();
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [primary, setPrimary] = useState("#030460");
  const [secondary, setSecondary] = useState("#1E293B");
  const [tagline, setTagline] = useState("");
  // CMS-101: empty string = unlimited.
  const [maxUsers, setMaxUsers] = useState("");
  // CMS-173: promotes PI Documents + Claims Library to top-level nav.
  const [promotePiClaimsNav, setPromotePiClaimsNav] = useState(false);
  const [adoptionReportEnabled, setAdoptionReportEnabled] = useState(false);
  const [harvestClaimsEnabled, setHarvestClaimsEnabled] = useState(false);
  // CMS-264: newer menu items switched on for this tenant.
  const [enabledMenuItems, setEnabledMenuItems] = useState<string[]>([]);
  const [adminName, setAdminName] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setLogoFile(null);
    setLogoPreview(null);
    if (tenant) {
      setName(tenant.name);
      setDisplayName(tenant.display_name ?? tenant.name);
      setSlug(tenant.slug);
      setSlugTouched(true);
      setPrimary(tenant.primary_color ?? "#030460");
      setSecondary(tenant.secondary_color ?? "#1E293B");
      setTagline(tenant.tagline ?? "");
      setMaxUsers(tenant.max_users != null ? String(tenant.max_users) : "");
      setPromotePiClaimsNav(Boolean(tenant.promote_pi_claims_nav));
      setAdoptionReportEnabled(Boolean(tenant.adoption_report_enabled));
      setHarvestClaimsEnabled(Boolean(tenant.harvest_claims_enabled));
      setEnabledMenuItems(tenant.enabled_menu_items ?? []);
    } else {
      setName("");
      setDisplayName("");
      setSlug("");
      setSlugTouched(false);
      setPrimary("#030460");
      setSecondary("#1E293B");
      setTagline("");
      setMaxUsers("");
      setPromotePiClaimsNav(false);
      setAdoptionReportEnabled(false);
      setHarvestClaimsEnabled(false);
      setAdminName("");
      setAdminEmail("");
      setAdminPassword(generateTempPassword());
    }
  }, [open, tenant]);

  const handleName = (v: string) => {
    setName(v);
    if (!isEdit && !slugTouched) setSlug(slugify(v));
  };

  const onLogoPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    setLogoFile(f);
    setLogoPreview(f ? URL.createObjectURL(f) : null);
  };

  const mutation = useMutation({
    mutationFn: async () => {
      if (isEdit && tenant) {
        await updateTenant(tenant.id, {
          name: name.trim(),
          display_name: (displayName || name).trim(),
          primary_color: primary || undefined,
          secondary_color: secondary || undefined,
          tagline: tagline.trim() || undefined,
          max_users: maxUsers.trim() ? Number(maxUsers.trim()) : null,
          promote_pi_claims_nav: promotePiClaimsNav,
          adoption_report_enabled: adoptionReportEnabled,
          harvest_claims_enabled: harvestClaimsEnabled,
          enabled_menu_items: enabledMenuItems,
        });
        if (logoFile) await uploadTenantLogo(tenant.id, logoFile);
        return tenant.id;
      }
      const created = await createTenant({
        name: name.trim(),
        display_name: (displayName || name).trim(),
        slug: slug.trim(),
        primary_color: primary || undefined,
        secondary_color: secondary || undefined,
        tagline: tagline.trim() || undefined,
        admin_name: adminName.trim(),
        admin_email: adminEmail.trim(),
        admin_password: adminPassword,
      });
      if (logoFile) await uploadTenantLogo(created.tenant.id, logoFile);
      return created.tenant.id;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["platform"] });
      toast({
        title: isEdit ? "Tenant updated" : "Tenant created successfully.",
      });
      onClose();
    },
    onError: (err: Error) => {
      const copy = ERROR_COPY[err.message] ?? "Something went wrong. Please try again.";
      setFormError(copy);
    },
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) return setFormError(ERROR_COPY.name_required);
    if (isEdit && maxUsers.trim() && (!/^\d+$/.test(maxUsers.trim()) || Number(maxUsers.trim()) < 1)) {
      return setFormError(ERROR_COPY.invalid_max_users);
    }
    if (!isEdit) {
      if (!slug.trim()) return setFormError("Slug is required.");
      if (!adminName.trim()) return setFormError(ERROR_COPY.admin_name_required);
      if (!adminEmail.trim()) return setFormError(ERROR_COPY.invalid_admin_email);
      if (adminPassword.length < 8) return setFormError(ERROR_COPY.weak_admin_password);
    }
    mutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Tenant" : "Create Tenant"}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? "Update tenant information and branding."
              : "Provision a new tenant organization and its admin account."}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="space-y-5">
          {/* Basic Information */}
          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Basic Information
            </h3>
            <div className="space-y-1.5">
              <Label htmlFor="t-name">Tenant Name *</Label>
              <Input id="t-name" data-testid="input-name" value={name}
                onChange={(e) => handleName(e.target.value)} placeholder="Hetero Pharma" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-display">Display Name *</Label>
              <Input id="t-display" data-testid="input-display-name" value={displayName}
                onChange={(e) => setDisplayName(e.target.value)} placeholder="Hetero Pharma" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-slug">Tenant Slug *</Label>
              <Input id="t-slug" data-testid="input-slug" value={slug}
                disabled={isEdit}
                onChange={(e) => { setSlugTouched(true); setSlug(slugify(e.target.value)); }}
                placeholder="hetero" />
              {isEdit && (
                <p className="text-[11px] text-muted-foreground">
                  Slug is the tenant identity and cannot be changed.
                </p>
              )}
            </div>
          </section>

          {isEdit && (
            <>
              <Separator />
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Limits
                </h3>
                <div className="space-y-1.5">
                  <Label htmlFor="t-max-users">Max Users</Label>
                  <Input id="t-max-users" data-testid="input-max-users" type="number" min={1} value={maxUsers}
                    onChange={(e) => setMaxUsers(e.target.value)} placeholder="Unlimited" className="max-w-[160px]" />
                  <p className="text-[11px] text-muted-foreground">
                    {tenant?.user_count != null && `Currently ${tenant.user_count} user${tenant.user_count === 1 ? "" : "s"}. `}
                    Blocks new user creation once reached. Leave blank for unlimited.
                  </p>
                </div>
              </section>

              <Separator />

              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Navigation
                </h3>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-sm font-medium">Promote PI Documents &amp; Claims Library</div>
                    <div className="text-[11px] text-muted-foreground">
                      Shows both as top-level nav items (below Documents) instead of under Admin Console.
                    </div>
                  </div>
                  <Switch
                    checked={promotePiClaimsNav}
                    onCheckedChange={setPromotePiClaimsNav}
                    data-testid="switch-promote-pi-claims-nav"
                  />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-sm font-medium">Adoption &amp; Usage Report</div>
                    <div className="text-[11px] text-muted-foreground">
                      Lets this tenant's own tenant-admins see the Adoption tab on Insights &amp; Analytics. You can always see every tenant's report from Platform Admin regardless of this setting.
                    </div>
                  </div>
                  <Switch
                    checked={adoptionReportEnabled}
                    onCheckedChange={setAdoptionReportEnabled}
                    data-testid="switch-adoption-report-enabled"
                  />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-sm font-medium">Harvest Claims</div>
                    <div className="text-[11px] text-muted-foreground">
                      Enables the AI-assisted Harvest Claims action in the Claims tab. Configure Anthropic AI for this tenant before enabling it.
                    </div>
                  </div>
                  <Switch
                    checked={harvestClaimsEnabled}
                    onCheckedChange={setHarvestClaimsEnabled}
                    data-testid="switch-harvest-claims-enabled"
                  />
                </div>
              </section>

              <Separator />

              {/* CMS-264 */}
              <section className="space-y-3" data-testid="section-menu-items">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Menu items
                    </h3>
                    <p className="text-[11px] text-muted-foreground mt-1">
                      The menu items every tenant has always show. These newer ones show only when ticked
                      ({enabledMenuItems.length} of {PICKABLE_MENU_ITEMS.length} on).
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button type="button" variant="outline" size="sm" className="h-7 text-xs"
                      onClick={() => setEnabledMenuItems(PICKABLE_MENU_ITEMS.map((i) => i.path))}
                      data-testid="button-menu-items-all">All</Button>
                    <Button type="button" variant="outline" size="sm" className="h-7 text-xs"
                      onClick={() => setEnabledMenuItems([])}
                      data-testid="button-menu-items-none">None</Button>
                  </div>
                </div>
                <div className="max-h-72 overflow-y-auto rounded-md border border-border p-3 space-y-3">
                  {MENU_GROUPS.map(({ group, items }) => (
                    <div key={group} className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-muted-foreground">{group}</div>
                      {items.map((item) => {
                        const id = `menu-${group}-${item.path}`;
                        return (
                          <label key={id} htmlFor={id} className="flex items-center gap-2 text-sm cursor-pointer">
                            <Checkbox
                              id={id}
                              checked={enabledMenuItems.includes(item.path)}
                              onCheckedChange={(on) => setEnabledMenuItems((cur) =>
                                on ? [...new Set([...cur, item.path])] : cur.filter((p) => p !== item.path))}
                              data-testid={`checkbox-menu-${item.path}`}
                            />
                            {item.label}
                          </label>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}

          <Separator />

          {/* Branding */}
          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Branding
            </h3>
            <div className="space-y-1.5">
              <Label>Logo</Label>
              <div className="flex items-center gap-3">
                {logoPreview ? (
                  <img src={logoPreview} alt="logo preview" className="h-12 w-12 rounded object-contain border border-border" />
                ) : isEdit && tenant?.logo_path ? (
                  <img src={`/api/tenants/${tenant.id}/logo`} alt="current logo" className="h-12 w-12 rounded object-contain border border-border" />
                ) : (
                  <div className="h-12 w-12 rounded border border-dashed border-border" />
                )}
                <input ref={fileRef} type="file" accept=".png,.jpg,.jpeg,.svg,image/png,image/jpeg,image/svg+xml"
                  className="hidden" onChange={onLogoPick} data-testid="input-logo" />
                <Button type="button" variant="outline" size="sm" className="gap-2"
                  onClick={() => fileRef.current?.click()}>
                  <Upload className="h-3.5 w-3.5" />
                  {logoFile ? logoFile.name.slice(0, 24) : "Upload (PNG, JPG, SVG)"}
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="t-primary">Primary Color</Label>
                <div className="flex items-center gap-2">
                  <input type="color" value={primary} onChange={(e) => setPrimary(e.target.value)}
                    className="h-9 w-10 rounded border border-border bg-background p-1" />
                  <Input id="t-primary" data-testid="input-primary-color" value={primary}
                    onChange={(e) => setPrimary(e.target.value)} className="font-mono text-xs" />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="t-secondary">Secondary Color</Label>
                <div className="flex items-center gap-2">
                  <input type="color" value={secondary} onChange={(e) => setSecondary(e.target.value)}
                    className="h-9 w-10 rounded border border-border bg-background p-1" />
                  <Input id="t-secondary" data-testid="input-secondary-color" value={secondary}
                    onChange={(e) => setSecondary(e.target.value)} className="font-mono text-xs" />
                </div>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-tagline">Tagline</Label>
              <Input id="t-tagline" data-testid="input-tagline" value={tagline}
                onChange={(e) => setTagline(e.target.value)}
                placeholder="Innovation in Generics & Biosimilars" />
            </div>
          </section>

          {/* Admin Account (create only) */}
          {!isEdit && (
            <>
              <Separator />
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Admin Account
                </h3>
                <div className="space-y-1.5">
                  <Label htmlFor="a-name">Admin Name *</Label>
                  <Input id="a-name" data-testid="input-admin-name" value={adminName}
                    onChange={(e) => setAdminName(e.target.value)} placeholder="Hetero Admin" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="a-email">Admin Email *</Label>
                  <Input id="a-email" data-testid="input-admin-email" type="email" value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)} placeholder="admin@hetero.com" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="a-pw">Temporary Password *</Label>
                  <div className="flex items-center gap-2">
                    <Input id="a-pw" data-testid="input-admin-password" value={adminPassword}
                      onChange={(e) => setAdminPassword(e.target.value)} className="font-mono text-xs" />
                    <Button type="button" variant="outline" size="icon" title="Generate"
                      onClick={() => setAdminPassword(generateTempPassword())}>
                      <RefreshCw className="h-4 w-4" />
                    </Button>
                    <Button type="button" variant="outline" size="icon" title="Copy"
                      onClick={() => { navigator.clipboard?.writeText(adminPassword); toast({ title: "Password copied" }); }}>
                      <Copy className="h-4 w-4" />
                    </Button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Share this with the tenant admin. They should change it after first sign-in.
                  </p>
                </div>
              </section>
            </>
          )}

          {formError && (
            <p data-testid="text-form-error" className="text-sm text-destructive">{formError}</p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={mutation.isPending}>
              Cancel
            </Button>
            <Button type="submit" data-testid="button-save-tenant" disabled={mutation.isPending}>
              {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              {isEdit ? "Save Changes" : "Create Tenant"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
