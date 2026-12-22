import { useEffect, useRef, useState } from "react";
import { ShieldCheck, Upload, Loader2, Palette, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card } from "@/components/ui/card";
import { useAuth } from "@/context/AuthContext";
import { PRODUCT_OWNER, PRODUCT, DEFAULT_TENANT_PRIMARY } from "@/lib/brand";

interface Branding {
  tenant_id: number;
  tenant_name: string;
  tenant_slug: string;
  logo_path: string | null;
  logo_display_name: string | null;
  tagline: string | null;
  primary_color: string | null;
  secondary_color: string | null;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export default function BrandingPage() {
  const { tenant, refresh } = useAuth();
  const [branding, setBranding] = useState<Branding | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [tagline, setTagline] = useState("");
  const [primary, setPrimary] = useState(DEFAULT_TENANT_PRIMARY);
  const [secondary, setSecondary] = useState("#6B7280");
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/admin/tenants/branding", { credentials: "include" });
        if (!res.ok) throw new Error("load_failed");
        const data: Branding = await res.json();
        setBranding(data);
        setDisplayName(data.logo_display_name || data.tenant_name);
        setTagline(data.tagline || "");
        setPrimary(data.primary_color || DEFAULT_TENANT_PRIMARY);
        setSecondary(data.secondary_color || "#6B7280");
      } catch {
        setError("Failed to load branding.");
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const currentLogoUrl = logoPreview
    ?? (branding?.logo_path
      ? `/api/tenants/${branding.tenant_id}/logo?v=${encodeURIComponent(branding.logo_path)}`
      : null);

  const onPickFile = (file: File | null) => {
    setLogoFile(file);
    if (file) {
      const url = URL.createObjectURL(file);
      setLogoPreview(url);
    } else {
      setLogoPreview(null);
    }
  };

  const onSave = async () => {
    setError(null);
    if (!HEX_RE.test(primary)) { setError("Primary color must be #RRGGBB hex."); return; }
    if (secondary && !HEX_RE.test(secondary)) { setError("Secondary color must be #RRGGBB hex."); return; }
    setSaving(true);
    try {
      const fd = new FormData();
      fd.append("display_name", displayName);
      fd.append("tagline", tagline);
      fd.append("primary_color", primary);
      fd.append("secondary_color", secondary);
      if (logoFile) fd.append("logo", logoFile);
      const res = await fetch("/api/admin/tenants/branding", {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) {
        setError(`Save failed: ${data.error ?? res.status}`);
        return;
      }
      setBranding(data);
      setLogoFile(null);
      setLogoPreview(null);
      setSavedAt(Date.now());
      await refresh();
    } catch {
      setError("Network error while saving.");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6 flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading branding…
      </div>
    );
  }

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
          <Palette className="h-5 w-5 text-primary" /> Tenant Branding
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Customise your tenant's appearance in {PRODUCT.name}. {PRODUCT_OWNER.name} branding
          is preserved in product-owner positions.
        </p>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* LEFT: Editor */}
        <div className="space-y-6">
          <Card className="p-5">
            <h2 className="text-sm font-semibold text-foreground mb-4">Tenant Identity</h2>

            <Label className="text-xs">Logo</Label>
            <div className="mt-2 flex items-center gap-4">
              <div className="h-20 w-20 rounded-lg border border-border bg-white flex items-center justify-center overflow-hidden">
                {currentLogoUrl ? (
                  <img src={currentLogoUrl} alt="logo" className="max-h-16 max-w-16 object-contain" />
                ) : (
                  <ShieldCheck className="h-8 w-8 text-muted-foreground" />
                )}
              </div>
              <div className="flex-1 space-y-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileRef.current?.click()}
                  className="gap-2"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {currentLogoUrl ? "Replace logo" : "Upload logo"}
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/svg+xml"
                  className="hidden"
                  onChange={(e) => onPickFile(e.target.files?.[0] ?? null)}
                />
                <p className="text-[11px] text-muted-foreground">PNG, JPG, or SVG. Max 2 MB.</p>
              </div>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-4">
              <div>
                <Label className="text-xs">Display Name</Label>
                <Input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g. Hetero Pharma"
                  className="mt-1.5"
                />
              </div>
              <div>
                <Label className="text-xs">Tagline (optional)</Label>
                <Input
                  value={tagline}
                  onChange={(e) => setTagline(e.target.value)}
                  placeholder="e.g. Innovation in Generics"
                  className="mt-1.5"
                />
              </div>
            </div>
          </Card>

          <Card className="p-5">
            <h2 className="text-sm font-semibold text-foreground mb-4">Brand Colors</h2>
            <div className="space-y-4">
              <ColorRow label="Primary" value={primary} onChange={setPrimary} />
              <ColorRow label="Secondary (accent)" value={secondary} onChange={setSecondary} />
            </div>
            <div className="mt-5 flex items-center gap-2">
              <button
                type="button"
                className="px-3 py-1.5 rounded-md text-xs font-medium text-white shadow-sm"
                style={{ backgroundColor: primary }}
              >
                Primary Button
              </button>
              <span
                className="px-2 py-0.5 rounded-full text-[11px] font-medium text-white"
                style={{ backgroundColor: secondary }}
              >
                Badge
              </span>
            </div>
          </Card>
        </div>

        {/* RIGHT: Preview + Save */}
        <div className="space-y-6">
          <Card className="p-5">
            <h2 className="text-sm font-semibold text-foreground mb-4">App Shell Preview</h2>
            <div className="rounded-lg border border-border overflow-hidden">
              <div className="flex">
                {/* mini sidebar */}
                <div className="w-32 bg-card border-r border-border p-2 space-y-2">
                  <div className="flex items-center gap-1.5">
                    <div className="h-6 w-6 rounded bg-white border border-border flex items-center justify-center overflow-hidden">
                      {currentLogoUrl
                        ? <img src={currentLogoUrl} alt="" className="h-5 w-5 object-contain" />
                        : <ShieldCheck className="h-3 w-3 text-primary" />}
                    </div>
                    <div className="text-[10px] font-semibold truncate">{displayName || "Tenant"}</div>
                  </div>
                  <div className="space-y-0.5 pt-1">
                    <div className="h-2 rounded-sm" style={{ backgroundColor: primary, opacity: 0.9 }} />
                    <div className="h-2 rounded-sm bg-muted" />
                    <div className="h-2 rounded-sm bg-muted" />
                  </div>
                  <div className="pt-2 mt-2 border-t border-border/60 flex items-center gap-1 opacity-60">
                    <img src={PRODUCT_OWNER.logo_url} alt="" className="h-2.5" />
                    <span className="text-[7px]">by {PRODUCT_OWNER.name}</span>
                  </div>
                </div>
                {/* mini main */}
                <div className="flex-1 p-3 bg-background">
                  <div className="h-2 w-24 rounded-sm bg-muted mb-2" />
                  <div className="h-2 w-40 rounded-sm bg-muted/70 mb-3" />
                  <div className="flex items-center gap-1.5">
                    <span
                      className="text-[9px] px-1.5 py-0.5 rounded-full text-white"
                      style={{ backgroundColor: primary }}
                    >Active</span>
                    <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-green-600 text-white">Approved</span>
                    <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-amber-500 text-white">Send-back</span>
                  </div>
                </div>
              </div>
            </div>
            <p className="mt-3 text-[11px] text-muted-foreground">
              Workflow indicators use your tenant color. Approval / send-back / warning states stay
              universal so reviewers reading multiple tenants' work don't get confused.
            </p>
          </Card>

          <div className="flex items-center gap-3">
            <Button onClick={onSave} disabled={saving} className="gap-2">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Save Changes
            </Button>
            {savedAt && !saving && (
              <span className="text-xs text-muted-foreground">Saved.</span>
            )}
            <div className="flex-1" />
            <span className="text-[11px] text-muted-foreground">
              Tenant slug: <code className="text-foreground">{tenant?.slug}</code>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function ColorRow({
  label, value, onChange,
}: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex items-center gap-3">
      <div className="w-32 text-xs text-muted-foreground">{label}</div>
      <input
        type="color"
        value={HEX_RE.test(value) ? value : "#030460"}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-12 rounded border border-border cursor-pointer"
      />
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="#RRGGBB"
        className="w-32 font-mono text-xs"
      />
    </div>
  );
}
