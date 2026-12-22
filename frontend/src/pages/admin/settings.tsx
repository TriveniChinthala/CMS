import { useEffect, useRef, useState } from "react";
import { Settings, Lock, Unlock, Loader2, Check, KeyRound, Plug, HardDrive, Cloud, GripVertical, PanelRight, RotateCcw } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { apiFetch } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { EsignMeaningsCard } from "@/components/admin/EsignMeaningsCard";

interface TenantSettings {
  restrict_source_download: boolean;
  enforce_division_scope: boolean;
  max_upload_mb: number;
  /** AI Feature 2 — run the AI pre-review automatically on review-stage entry. */
  ai_precheck_auto_trigger: boolean;
  /** US-FDA compliance package binders + Form 2253 data sheets (off by default). */
  compliance_package_enabled: boolean;
  /** Migration 167 — may the uploader of a library asset approve it themselves? Off by default. */
  dam_allow_self_approval: boolean;
  updated_at: string | null;
}

/** Above this the admin is asked to confirm before saving. */
const CONFIRM_ABOVE_MB = 50;
const SANITY_MAX_MB = 2048;

export default function AdminSettingsPage() {
  const { confirm, dialog } = useConfirm();
  const [settings, setSettings] = useState<TenantSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<{
      restrict_source_download: number;
      enforce_division_scope: number;
      max_upload_mb: number;
      ai_precheck_auto_trigger: number;
      compliance_package_enabled: boolean;
      dam_allow_self_approval: number;
      updated_at: string | null;
    }>(
      "/api/admin/settings",
    )
      .then((d) =>
        setSettings({
          restrict_source_download: d.restrict_source_download !== 0,
          enforce_division_scope: d.enforce_division_scope !== 0,
          max_upload_mb: Number(d.max_upload_mb) || 500,
          ai_precheck_auto_trigger: d.ai_precheck_auto_trigger !== 0,
          compliance_package_enabled: d.compliance_package_enabled === true,
          dam_allow_self_approval: d.dam_allow_self_approval !== 0,
          updated_at: d.updated_at,
        }),
      )
      .catch(() => setError("Failed to load settings."))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    if (!settings) return;
    setError(null);

    const mb = Math.floor(Number(settings.max_upload_mb));
    if (!Number.isInteger(mb) || mb < 1 || mb > SANITY_MAX_MB) {
      setError(`Enter a maximum upload size between 1 and ${SANITY_MAX_MB} MB.`);
      return;
    }
    // Large limits are allowed, but confirm first — uploads are held in memory
    // while they are processed.
    if (mb > CONFIRM_ABOVE_MB &&
        !(await confirm({
          title: `Set upload limit to ${mb} MB?`,
          description: `${mb} MB is a large upload limit. Files are held in memory while being processed, so very large limits can slow the server or exhaust its memory.`,
          confirmLabel: "Set limit anyway",
          variant: "default",
        }))) {
      return;
    }

    setSaving(true);
    try {
      await apiFetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          restrict_source_download: settings.restrict_source_download,
          enforce_division_scope: settings.enforce_division_scope,
          max_upload_mb: mb,
          ai_precheck_auto_trigger: settings.ai_precheck_auto_trigger,
          compliance_package_enabled: settings.compliance_package_enabled,
          dam_allow_self_approval: settings.dam_allow_self_approval,
        }),
      });
      setSavedAt(Date.now());
    } catch {
      setError("Failed to save settings.");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6 mx-auto max-w-2xl flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading settings…
      </div>
    );
  }

  return (
    <div className="mx-auto p-6 max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
          <Settings className="h-5 w-5 text-primary" /> General Settings
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Feature toggles and compliance controls for this tenant.
        </p>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Source Document Downloads</h2>

        <div className="flex items-start gap-4 justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              {settings?.restrict_source_download
                ? <Lock className="h-4 w-4 text-amber-600" />
                : <Unlock className="h-4 w-4 text-emerald-600" />}
              <span className="text-sm font-medium">
                {settings?.restrict_source_download
                  ? "Restricted - Initiator approval required"
                  : "Open - anyone with document access can download source files"}
              </span>
            </div>
            <p className="text-xs text-muted-foreground max-w-sm">
              When restricted, only the document Initiator (creator) can download source files
              directly. All other users must submit a request with a reason, and the Initiator
              must approve it. Approved access expires after 24 hours.
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={settings?.restrict_source_download}
            onClick={() =>
              settings &&
              setSettings((s) =>
                s ? { ...s, restrict_source_download: !s.restrict_source_download } : s,
              )
            }
            className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 ${
              settings?.restrict_source_download ? "bg-primary" : "bg-muted"
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow ring-0 transition-transform ${
                settings?.restrict_source_download ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>
      </Card>

      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Division-Based Content Visibility</h2>
        <div className="flex items-start gap-4 justify-between">
          <div className="space-y-1">
            <span className="text-sm font-medium">
              {settings?.enforce_division_scope
                ? "Enforced - users see documents in their own division(s) plus Common"
                : "Off - divisions do not restrict document visibility"}
            </span>
            <p className="text-xs text-muted-foreground max-w-sm">
              When enforced, users only see documents belonging to their assigned division(s)
              and the shared "Common" division. Documents without a division are treated as
              Common and remain visible to everyone. Tenant admins always see all documents.
              This applies in addition to brand access - it never widens access.
            </p>
          </div>
          <Toggle
            testId="toggle-division-scope"
            checked={settings?.enforce_division_scope ?? false}
            onChange={() =>
              settings &&
              setSettings((s) =>
                s ? { ...s, enforce_division_scope: !s.enforce_division_scope } : s,
              )
            }
          />
        </div>
      </Card>

      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Asset Self-Approval</h2>
        <div className="flex items-start gap-4 justify-between">
          <div className="space-y-1">
            <span className="text-sm font-medium">
              {settings?.dam_allow_self_approval
                ? "Allowed - an uploader may approve their own asset"
                : "Off - an asset is approved by someone other than its uploader"}
            </span>
            <p className="text-xs text-muted-foreground max-w-sm">
              Approving a library asset publishes it publicly (CDN and email use), so by default
              the uploader cannot approve their own upload: a second person with the Asset
              Approver permission has to. Allow self-approval only where one person runs the
              whole library.
            </p>
          </div>
          <Toggle
            testId="toggle-dam-self-approval"
            checked={settings?.dam_allow_self_approval ?? false}
            onChange={() =>
              settings &&
              setSettings((s) =>
                s ? { ...s, dam_allow_self_approval: !s.dam_allow_self_approval } : s,
              )
            }
          />
        </div>
      </Card>

      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Automatic AI Pre-Review</h2>
        <div className="flex items-start gap-4 justify-between">
          <div className="space-y-1">
            <span className="text-sm font-medium">
              {settings?.ai_precheck_auto_trigger
                ? "On - the spelling, grammar and terminology check runs on entry to a review stage"
                : "Off - reviewers run the AI Pre-Review manually from the document"}
            </span>
            <p className="text-xs text-muted-foreground max-w-sm">
              When on, every transition into a Medical, Legal or Regulatory review stage kicks off an
              AI Pre-Review in the background, and notifies the reviewers if it finds anything. This
              spends AI credits on every such transition, so it is off by default. It needs an
              Anthropic API key to be configured; without one the check quietly does nothing.
              Findings are AI suggestions, never a compliance determination.
            </p>
          </div>
          <Toggle
            testId="toggle-ai-precheck-auto"
            checked={settings?.ai_precheck_auto_trigger ?? false}
            onChange={() =>
              settings &&
              setSettings((s) =>
                s ? { ...s, ai_precheck_auto_trigger: !s.ai_precheck_auto_trigger } : s,
              )
            }
          />
        </div>
      </Card>

      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Compliance Package Binders (US FDA Form 2253)</h2>
        <div className="flex items-start gap-4 justify-between">
          <div className="space-y-1">
            <span className="text-sm font-medium">
              {settings?.compliance_package_enabled
                ? "On - binders can be made compliance packages and generate a Form 2253 data sheet"
                : "Off - compliance package features are hidden"}
            </span>
            <p className="text-xs text-muted-foreground max-w-sm">
              For US submissions only. A compliance package binder collects approved promotional pieces and produces a
              Form 2253 DATA SHEET (PDF and XML) to transcribe into the official FDA form — it is not the official
              form. Application, applicant and responsible-official details are entered by users; nothing is
              pre-filled.
            </p>
          </div>
          <Toggle
            testId="toggle-compliance-package"
            checked={settings?.compliance_package_enabled ?? false}
            onChange={() =>
              settings &&
              setSettings((s) =>
                s ? { ...s, compliance_package_enabled: !s.compliance_package_enabled } : s,
              )
            }
          />
        </div>
      </Card>

      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Maximum upload size</h2>
        <p className="text-xs text-muted-foreground max-w-sm">
          Largest file a user may attach to a document, in megabytes. Files are held in
          memory while they are processed.
        </p>
        <div className="flex items-center gap-2">
          <Input
            type="number"
            min={1}
            max={SANITY_MAX_MB}
            className="w-28"
            value={settings?.max_upload_mb ?? 500}
            onChange={(e) =>
              settings &&
              setSettings((s) =>
                s ? { ...s, max_upload_mb: Number(e.target.value) } : s,
              )
            }
          />
          <span className="text-sm text-muted-foreground">MB</span>
        </div>
      </Card>

      <div className="flex items-center gap-3">
        <Button onClick={save} disabled={saving || !settings} className="gap-2">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          Save Settings
        </Button>
        {savedAt && !saving && (
          <span className="text-xs text-muted-foreground">Saved.</span>
        )}
      </div>

      <ApvMetadataCard />

      <CommonFieldsCard />

      <EsignMeaningsCard />

      <StorageSettingsCard />

      <SsoSettingsCard />
      {dialog}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Asset Page View metadata panel configuration                        */
/* ------------------------------------------------------------------ */

interface ApvAvailableField { key: string; label: string }
interface ApvAdminConfig {
  fields: string[];
  is_default: boolean;
  default_fields: string[];
  available: { builtin: ApvAvailableField[]; custom: ApvAvailableField[] };
}

function ApvMetadataCard() {
  const [data, setData] = useState<ApvAdminConfig | null>(null);
  const [fields, setFields] = useState<string[]>([]);
  const [baseline, setBaseline] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const dragKey = useRef<string | null>(null);

  useEffect(() => {
    apiFetch<ApvAdminConfig>("/api/admin/settings/apv-metadata")
      .then((d) => { setData(d); setFields(d.fields); setBaseline(d.fields); })
      .catch(() => setMessage({ kind: "err", text: "Failed to load metadata panel settings." }))
      .finally(() => setLoading(false));
  }, []);

  const labelByKey = new Map<string, string>();
  for (const f of data?.available.builtin ?? []) labelByKey.set(f.key, f.label);
  for (const f of data?.available.custom ?? []) labelByKey.set(f.key, f.label);

  const hidden = [
    ...(data?.available.builtin ?? []),
    ...(data?.available.custom ?? []),
  ].filter((f) => !fields.includes(f.key));

  const dirty = JSON.stringify(fields) !== JSON.stringify(baseline);

  function toggle(key: string, on: boolean) {
    setMessage(null);
    if (on) setFields((f) => [...f, key]);
    else setFields((f) => (f.length <= 1 ? f : f.filter((k) => k !== key)));
  }

  function reorder(from: string, to: string) {
    if (from === to) return;
    setFields((f) => {
      const next = f.filter((k) => k !== from);
      const idx = next.indexOf(to);
      if (idx === -1) return f;
      next.splice(idx, 0, from);
      return next;
    });
  }

  async function save(reset = false) {
    setSaving(true);
    setMessage(null);
    try {
      const res = await apiFetch<{ fields: string[] }>("/api/admin/settings/apv-metadata", {
        method: "PUT",
        body: JSON.stringify({ fields: reset ? null : fields }),
      });
      setFields(res.fields);
      setBaseline(res.fields);
      setData((d) => (d ? { ...d, is_default: reset } : d));
      setMessage({ kind: "ok", text: reset ? "Reset to default." : "Saved." });
    } catch {
      setMessage({ kind: "err", text: "Failed to save." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="p-5 space-y-3" data-testid="card-apv-metadata">
      <div className="flex items-center gap-2">
        <PanelRight className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold text-foreground">Asset View Metadata Panel</h2>
      </div>
      <p className="text-xs text-muted-foreground max-w-lg">
        Choose which fields appear in the metadata panel of the full-window Asset Page View,
        and in what order. Applies to all users in your organization.
        Custom document fields show the value stored on the document's current version.
      </p>
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <>
          <div className="max-w-md border rounded-md p-2 space-y-0.5">
            {fields.map((key) => (
              <div
                key={key}
                draggable
                onDragStart={() => { dragKey.current = key; }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragKey.current) reorder(dragKey.current, key);
                  dragKey.current = null;
                }}
                className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-muted/60 cursor-grab active:cursor-grabbing"
                data-testid={`apv-field-row-${key}`}
              >
                <GripVertical className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <Checkbox
                  id={`apv-${key}`}
                  checked
                  onCheckedChange={(v) => toggle(key, v === true)}
                />
                <label htmlFor={`apv-${key}`} className="text-sm flex-1 cursor-pointer select-none">
                  {labelByKey.get(key) ?? key}
                </label>
                {key.startsWith("field:") && (
                  <span className="text-[10px] px-1 py-0.5 rounded bg-muted text-muted-foreground border">custom</span>
                )}
              </div>
            ))}
            {hidden.length > 0 && (
              <>
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground px-1.5 pt-2 pb-0.5">
                  Hidden
                </div>
                {hidden.map((f) => (
                  <div key={f.key} className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-muted/60">
                    <span className="w-3.5" />
                    <Checkbox
                      id={`apv-${f.key}`}
                      checked={false}
                      onCheckedChange={(v) => toggle(f.key, v === true)}
                    />
                    <label htmlFor={`apv-${f.key}`} className="text-sm flex-1 cursor-pointer select-none text-muted-foreground">
                      {f.label}
                    </label>
                    {f.key.startsWith("field:") && (
                      <span className="text-[10px] px-1 py-0.5 rounded bg-muted text-muted-foreground border">custom</span>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={() => save(false)} disabled={saving || !dirty} className="gap-2" data-testid="button-apv-save">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Save Panel Fields
            </Button>
            <Button size="sm" variant="outline" onClick={() => save(true)} disabled={saving} className="gap-2" data-testid="button-apv-reset">
              <RotateCcw className="h-3.5 w-3.5" /> Reset to Default
            </Button>
            {message && (
              <span className={`text-xs ${message.kind === "ok" ? "text-muted-foreground" : "text-red-600"}`}>
                {message.text}
              </span>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

interface S3Settings {
  bucket_name: string;
  region: string;
  access_key_id: string;
  path_prefix: string;
  enabled: boolean;
  has_secret_access_key: boolean;
  updated_at: string | null;
}

interface StorageSettings {
  storage_provider: "local" | "s3";
  s3: S3Settings | null;
  regions: string[];
  local_asset_count?: number;
}

const EMPTY_S3: S3Settings = {
  bucket_name: "",
  region: "",
  access_key_id: "",
  path_prefix: "",
  enabled: false,
  has_secret_access_key: false,
  updated_at: null,
};

/* ------------------------------------------------------------------ */
/* Common configurable field list (Documents list + Asset Page View)   */
/* ------------------------------------------------------------------ */

interface CommonAvailableField {
  key: string;
  label: string;
  list?: { columnKey: string; defaultWidth: number; sortable: boolean } | null;
  apv?: boolean;
}

interface CommonAdminConfig {
  fields: string[];
  is_default: boolean;
  default_fields: string[];
  available: { builtin: CommonAvailableField[]; custom: CommonAvailableField[] };
}

function SurfaceBadges({ field }: { field?: CommonAvailableField }) {
  if (!field) return null;
  return (
    <span className="flex items-center gap-1 shrink-0">
      {field.list && (
        <span className="text-[10px] px-1 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200">List</span>
      )}
      {field.apv && (
        <span className="text-[10px] px-1 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200">Asset View</span>
      )}
    </span>
  );
}

function CommonFieldsCard() {
  const [data, setData] = useState<CommonAdminConfig | null>(null);
  const [fields, setFields] = useState<string[]>([]);
  const [baseline, setBaseline] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const dragKey = useRef<string | null>(null);

  useEffect(() => {
    apiFetch<CommonAdminConfig>("/api/admin/settings/common-fields")
      .then((d) => { setData(d); setFields(d.fields); setBaseline(d.fields); })
      .catch(() => setMessage({ kind: "err", text: "Failed to load field list settings." }))
      .finally(() => setLoading(false));
  }, []);

  const fieldByKey = new Map<string, CommonAvailableField>();
  for (const f of data?.available.builtin ?? []) fieldByKey.set(f.key, f);
  for (const f of data?.available.custom ?? []) fieldByKey.set(f.key, f);

  const hidden = [
    ...(data?.available.builtin ?? []),
    ...(data?.available.custom ?? []),
  ].filter((f) => !fields.includes(f.key));

  const dirty = JSON.stringify(fields) !== JSON.stringify(baseline);

  function toggle(key: string, on: boolean) {
    setMessage(null);
    if (on) setFields((f) => [...f, key]);
    else setFields((f) => (f.length <= 1 ? f : f.filter((k) => k !== key)));
  }

  function reorder(from: string, to: string) {
    if (from === to) return;
    setFields((f) => {
      const next = f.filter((k) => k !== from);
      const idx = next.indexOf(to);
      if (idx === -1) return f;
      next.splice(idx, 0, from);
      return next;
    });
  }

  async function save(reset = false) {
    setSaving(true);
    setMessage(null);
    try {
      const res = await apiFetch<{ fields: string[] }>("/api/admin/settings/common-fields", {
        method: "PUT",
        body: JSON.stringify({ fields: reset ? null : fields }),
      });
      setFields(res.fields);
      setBaseline(res.fields);
      setData((d) => (d ? { ...d, is_default: reset } : d));
      setMessage({ kind: "ok", text: reset ? "Reset to default." : "Saved." });
    } catch {
      setMessage({ kind: "err", text: "Failed to save." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="p-5 space-y-3" data-testid="card-common-fields">
      <div className="flex items-center gap-2">
        <PanelRight className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold text-foreground">Field List (Documents List &amp; Asset View)</h2>
      </div>
      <p className="text-xs text-muted-foreground max-w-lg">
        One shared master field list - configure it once and it applies everywhere.
        Checked fields (and their order) drive the Documents list columns and the
        Asset Page View metadata panel.
      </p>
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <>
          <div className="max-w-md border rounded-md p-2 space-y-0.5">
            {fields.map((key) => (
              <div
                key={key}
                draggable
                onDragStart={() => { dragKey.current = key; }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragKey.current) reorder(dragKey.current, key);
                  dragKey.current = null;
                }}
                className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-muted/60 cursor-grab active:cursor-grabbing"
              >
                <GripVertical className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <Checkbox
                  id={`cf-${key}`}
                  checked
                  onCheckedChange={(v) => toggle(key, v === true)}
                />
                <label htmlFor={`cf-${key}`} className="text-sm flex-1 cursor-pointer select-none">
                  {fieldByKey.get(key)?.label ?? key}
                  {key.startsWith("field:") && (
                    <span className="ml-1.5 text-[10px] text-muted-foreground font-mono">({key.slice(6)})</span>
                  )}
                </label>
                <SurfaceBadges field={fieldByKey.get(key)} />
              </div>
            ))}
            {hidden.length > 0 && (
              <>
                <div className="text-[10px] text-muted-foreground mt-2 mb-0.5 px-1">Hidden fields</div>
                {hidden.map((f) => (
                  <div key={f.key} className="flex items-center gap-2 px-1.5 py-1 rounded opacity-50">
                    <GripVertical className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <Checkbox
                      id={`cf-h-${f.key}`}
                      checked={false}
                      onCheckedChange={(v) => toggle(f.key, v === true)}
                    />
                    <label htmlFor={`cf-h-${f.key}`} className="text-sm flex-1 cursor-pointer select-none">
                      {f.label}
                    </label>
                    <SurfaceBadges field={f} />
                  </div>
                ))}
              </>
            )}
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={() => save(false)} disabled={saving || !dirty} className="gap-2">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Save Field List
            </Button>
            <Button size="sm" variant="outline" onClick={() => save(true)} disabled={saving} className="gap-2">
              <RotateCcw className="h-3.5 w-3.5" /> Reset to Default
            </Button>
            {message && (
              <span className={`text-xs ${message.kind === "ok" ? "text-muted-foreground" : "text-red-600"}`}>
                {message.text}
              </span>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

function StorageSettingsCard() {
  const [data, setData] = useState<StorageSettings | null>(null);
  const [s3, setS3] = useState<S3Settings>(EMPTY_S3);
  const [secret, setSecret] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [testing, setTesting] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [testedOk, setTestedOk] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    apiFetch<StorageSettings>("/api/admin/storage")
      .then((d) => {
        setData(d);
        setS3(d.s3 ?? EMPTY_S3);
      })
      .catch(() => setMessage({ kind: "err", text: "Failed to load storage settings." }))
      .finally(() => setLoading(false));
  }, []);

  const saveS3 = async () => {
    setMessage(null);
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        bucket_name: s3.bucket_name,
        region: s3.region,
        access_key_id: s3.access_key_id,
        path_prefix: s3.path_prefix,
        enabled: s3.enabled,
      };
      if (secret) body.secret_access_key = secret;
      const updated = await apiFetch<{ storage_provider: "local" | "s3"; s3: S3Settings }>(
        "/api/admin/storage/s3",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      setS3(updated.s3 ?? EMPTY_S3);
      setData((d) => (d ? { ...d, storage_provider: updated.storage_provider, s3: updated.s3 } : d));
      setSecret("");
      setMessage({ kind: "ok", text: "S3 configuration saved." });
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      setMessage({
        kind: "err",
        text:
          code === "incomplete_config"
            ? "Fill in bucket, region, access key ID and secret access key before enabling."
            : code === "invalid_region"
              ? "Select a valid AWS region."
              : code === "invalid_path_prefix"
                ? "The path prefix is invalid."
                : "Failed to save S3 configuration.",
      });
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setMessage(null);
    setTesting(true);
    try {
      const body: Record<string, unknown> = {
        bucket_name: s3.bucket_name,
        region: s3.region,
        access_key_id: s3.access_key_id,
      };
      if (secret) body.secret_access_key = secret;
      const r = await apiFetch<{ ok: boolean; error?: string }>("/api/admin/storage/s3/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (r.ok) {
        setTestedOk(true);
        setMessage({ kind: "ok", text: "Connection OK - the bucket is reachable with these credentials." });
      } else {
        setTestedOk(false);
        setMessage({ kind: "err", text: `Connection test failed (${r.error ?? "unknown error"}).` });
      }
    } catch (e) {
      setTestedOk(false);
      const code = e instanceof Error ? e.message : "";
      setMessage({
        kind: "err",
        text:
          code === "incomplete_config"
            ? "Enter bucket, region, access key ID and secret access key first."
            : `Connection test failed${code ? ` (${code})` : ""}. Check the bucket name, region and credentials.`,
      });
    } finally {
      setTesting(false);
    }
  };

  const switchProvider = async (provider: "local" | "s3") => {
    if (!data || data.storage_provider === provider) return;
    setMessage(null);
    setSwitching(true);
    try {
      await apiFetch("/api/admin/storage", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storage_provider: provider }),
      });
      setData({ ...data, storage_provider: provider });
      setMessage({
        kind: "ok",
        text:
          provider === "s3"
            ? "New uploads will now be stored in Amazon S3. Existing files stay where they are and remain fully accessible."
            : "New uploads will now be stored on local disk. Files already in S3 remain fully accessible.",
      });
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      setMessage({
        kind: "err",
        text:
          code === "s3_not_configured"
            ? "Save and enable a complete S3 configuration before switching to S3."
            : "Failed to switch storage provider.",
      });
    } finally {
      setSwitching(false);
    }
  };

  const migrateLocal = async () => {
    if (!data) return;
    const n = data.local_asset_count ?? 0;
    if (n === 0) return;
    setMessage(null);
    setMigrating(true);
    try {
      const r = await apiFetch<{
        migrated: number;
        errors: Array<{ asset_id: number; error: string }>;
        local_asset_count: number;
      }>("/api/admin/storage/s3/migrate", { method: "POST" });
      setData({ ...data, local_asset_count: r.local_asset_count });
      if (r.errors.length > 0) {
        setMessage({
          kind: "err",
          text: `Copied ${r.migrated} file(s) to S3. ${r.errors.length} failed — check that the local files still exist.`,
        });
      } else {
        setMessage({
          kind: "ok",
          text:
            r.migrated === 0
              ? "No local files left to copy."
              : `Copied ${r.migrated} existing file(s) to S3. Distribution can now use them.`,
        });
      }
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      setMessage({
        kind: "err",
        text:
          code === "s3_not_selected"
            ? "Switch the provider above to Amazon S3 before copying files."
            : code === "s3_not_configured"
              ? "Save and enable a complete S3 configuration first."
              : "Failed to copy local files to S3.",
      });
    } finally {
      setMigrating(false);
    }
  };

  if (loading) {
    return (
      <Card className="p-5 flex items-center gap-2 text-muted-foreground text-sm">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading storage settings…
      </Card>
    );
  }
  if (!data) return null;

  const s3Ready = s3.enabled && s3.bucket_name && s3.region && s3.access_key_id && (s3.has_secret_access_key || secret);

  return (
    <Card className="p-5 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <HardDrive className="h-4 w-4 text-primary" /> File Storage
        </h2>
        <p className="text-xs text-muted-foreground mt-1 max-w-lg">
          Choose where newly uploaded files are stored. Switching providers never moves existing
          files - each file is always served from where it was originally stored.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <button
          type="button"
          data-testid="radio-storage-local"
          onClick={() => switchProvider("local")}
          disabled={switching}
          className={`rounded-lg border p-3 text-left transition-colors ${
            data.storage_provider === "local" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"
          }`}
        >
          <span className="flex items-center gap-2 text-sm font-medium">
            <HardDrive className="h-4 w-4" /> Local Disk
            {data.storage_provider === "local" && <Check className="h-4 w-4 text-primary ml-auto" />}
          </span>
          <p className="text-xs text-muted-foreground mt-1">Files are stored on the application server (default).</p>
        </button>
        <button
          type="button"
          data-testid="radio-storage-s3"
          onClick={() => switchProvider("s3")}
          disabled={switching}
          className={`rounded-lg border p-3 text-left transition-colors ${
            data.storage_provider === "s3" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"
          }`}
        >
          <span className="flex items-center gap-2 text-sm font-medium">
            <Cloud className="h-4 w-4" /> Amazon S3
            {data.storage_provider === "s3" && <Check className="h-4 w-4 text-primary ml-auto" />}
          </span>
          <p className="text-xs text-muted-foreground mt-1">
            Files are stored in your own AWS S3 bucket. Requires a saved, enabled configuration below.
          </p>
        </button>
      </div>

      <div className="space-y-3 border-t pt-4">
        <h3 className="text-xs font-semibold text-foreground">Amazon S3 configuration</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">Bucket name</label>
            <Input
              data-testid="input-s3-bucket"
              placeholder="my-company-assets"
              value={s3.bucket_name}
              onChange={(e) => { setS3({ ...s3, bucket_name: e.target.value }); setTestedOk(false); }}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">Region</label>
            <select
              data-testid="select-s3-region"
              className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
              value={s3.region}
              onChange={(e) => { setS3({ ...s3, region: e.target.value }); setTestedOk(false); }}
            >
              <option value="">Select a region…</option>
              {data.regions.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">Access key ID</label>
            <Input
              data-testid="input-s3-access-key"
              placeholder="AKIA…"
              value={s3.access_key_id}
              onChange={(e) => { setS3({ ...s3, access_key_id: e.target.value }); setTestedOk(false); }}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">Secret access key</label>
            <Input
              data-testid="input-s3-secret-key"
              type="password"
              autoComplete="new-password"
              placeholder={s3.has_secret_access_key ? "•••••••• (stored - enter to replace)" : "Secret access key"}
              value={secret}
              onChange={(e) => { setSecret(e.target.value); setTestedOk(false); }}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label className="text-xs font-medium text-foreground">Path prefix (optional)</label>
            <Input
              data-testid="input-s3-prefix"
              placeholder="sciagen/"
              value={s3.path_prefix}
              onChange={(e) => setS3({ ...s3, path_prefix: e.target.value })}
            />
            <p className="text-[11px] text-muted-foreground">
              Prepended to every object key, e.g. <code className="text-foreground/80">sciagen/</code>.
              The secret key is stored encrypted and never shown again.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4 justify-between">
          <div>
            <span className="text-sm font-medium">Enable this S3 configuration</span>
            <p className="text-xs text-muted-foreground max-w-sm">
              Must be enabled (with a successful connection test recommended) before you can switch
              the provider above to Amazon S3.
            </p>
          </div>
          <Toggle
            testId="toggle-s3-enabled"
            checked={s3.enabled}
            onChange={() => setS3({ ...s3, enabled: !s3.enabled })}
          />
        </div>

        {message && (
          <div
            className={`rounded-md border px-3 py-2 text-xs ${
              message.kind === "ok"
                ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                : "border-destructive/40 bg-destructive/10 text-destructive"
            }`}
          >
            {message.text}
          </div>
        )}

        <div className="flex items-center gap-3">
          <Button data-testid="button-s3-save" onClick={saveS3} disabled={saving} className="gap-2">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            Save S3 Configuration
          </Button>
          <Button
            data-testid="button-s3-test"
            variant="outline"
            onClick={test}
            disabled={testing || !s3.bucket_name || !s3.region || !s3.access_key_id || !(s3.has_secret_access_key || secret)}
            className="gap-2"
          >
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
            Test Connection
          </Button>
          {testedOk && <span className="text-xs text-emerald-700">Last test passed.</span>}
          {!s3Ready && data.storage_provider === "local" && (
            <span className="text-xs text-muted-foreground">Complete and enable the config to switch to S3.</span>
          )}
        </div>
        {data.storage_provider === "s3" && (data.local_asset_count ?? 0) > 0 && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 space-y-2">
            <p className="text-xs text-amber-900">
              {data.local_asset_count} existing file{data.local_asset_count === 1 ? "" : "s"} still
              on local disk. Distribution needs S3. This copies them into the bucket without
              deleting the local copies.
            </p>
            <Button
              data-testid="button-s3-migrate"
              variant="outline"
              size="sm"
              onClick={migrateLocal}
              disabled={migrating || !s3Ready}
              className="gap-2"
            >
              {migrating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Cloud className="h-4 w-4" />}
              Copy existing files to S3
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

interface SsoSettings {
  issuer_url: string;
  client_id: string;
  has_client_secret: boolean;
  enabled: boolean;
  enforce: boolean;
  // Roadmap #11 — just-in-time provisioning.
  jit_provisioning_enabled: boolean;
  jit_default_role_id: number | null;
  /** Built server-side from the pinned public origin, not from window.location. */
  sp_metadata_url: string | null;
  updated_at: string | null;
}

interface SsoRoleOption {
  id: number;
  name: string;
  slug: string;
}

// Kept in lockstep with PRIVILEGED_ROLE_SLUGS in backend/src/services/sso.ts.
// The server refuses these on save and again at login; filtering them out of
// the picker means an admin is never offered a choice that would be rejected.
const SSO_PRIVILEGED_ROLE_SLUGS = ["tenant-admin"];

function Toggle({ checked, onChange, testId }: { checked: boolean; onChange: () => void; testId: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      onClick={onChange}
      className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 ${
        checked ? "bg-primary" : "bg-muted"
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow ring-0 transition-transform ${
          checked ? "translate-x-5" : "translate-x-0"
        }`}
      />
    </button>
  );
}

function SsoSettingsCard() {
  const [sso, setSso] = useState<SsoSettings | null>(null);
  const [roles, setRoles] = useState<SsoRoleOption[]>([]);
  const [secret, setSecret] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    apiFetch<SsoSettings>("/api/admin/sso")
      .then(setSso)
      .catch(() => setMessage({ kind: "err", text: "Failed to load SSO settings." }))
      .finally(() => setLoading(false));
    // Roles populate the JIT default-role picker. A failure here is not fatal
    // to the card — the rest of the SSO config stays editable and the picker
    // simply has nothing to offer.
    apiFetch<SsoRoleOption[]>("/api/admin/roles")
      .then((rs) =>
        setRoles(rs.filter((r) => !SSO_PRIVILEGED_ROLE_SLUGS.includes(r.slug))),
      )
      .catch(() => setRoles([]));
  }, []);

  const save = async () => {
    if (!sso) return;
    setMessage(null);
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        issuer_url: sso.issuer_url,
        client_id: sso.client_id,
        enabled: sso.enabled,
        enforce: sso.enforce,
        jit_provisioning_enabled: sso.jit_provisioning_enabled,
        jit_default_role_id: sso.jit_default_role_id,
      };
      if (secret) body.client_secret = secret;
      const updated = await apiFetch<SsoSettings>("/api/admin/sso", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setSso(updated);
      setSecret("");
      setMessage({ kind: "ok", text: "SSO settings saved." });
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      setMessage({
        kind: "err",
        text:
          code === "incomplete_config"
            ? "Fill in issuer URL, client ID and client secret before enabling SSO."
            : code === "enforce_requires_enabled"
              ? "Enable SSO before enforcing it."
              : code === "jit_requires_enabled"
                ? "Enable SSO before turning on automatic account creation."
                : code === "jit_default_role_not_allowed"
                  ? "That role is too privileged to be granted automatically. Pick a different default role."
                  : code === "invalid_jit_default_role_id"
                    ? "Pick a valid default role for automatically created accounts."
                    : code === "issuer_must_be_https" || code === "invalid_issuer_url"
                      ? "The issuer URL must be a valid HTTPS URL."
                      : "Failed to save SSO settings.",
      });
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setMessage(null);
    setTesting(true);
    try {
      const r = await apiFetch<{ ok: boolean; issuer?: string }>("/api/admin/sso/test", {
        method: "POST",
      });
      setMessage(
        r.ok
          ? { kind: "ok", text: `Connection OK - discovered issuer ${r.issuer}.` }
          : { kind: "err", text: "Connection test failed." },
      );
    } catch {
      setMessage({
        kind: "err",
        text: "Connection test failed - check the issuer URL and credentials (settings must be saved first).",
      });
    } finally {
      setTesting(false);
    }
  };

  if (loading) {
    return (
      <Card className="p-5 flex items-center gap-2 text-muted-foreground text-sm">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading SSO settings…
      </Card>
    );
  }
  if (!sso) return null;

  return (
    <Card className="p-5 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-primary" /> Single Sign-On (OpenID Connect)
        </h2>
        <p className="text-xs text-muted-foreground mt-1 max-w-lg">
          Let users sign in with your corporate identity provider (Microsoft Entra ID, Okta,
          Google Workspace or any OpenID Connect provider). Users are matched by email to
          existing accounts; turn on automatic account creation below to have accounts created
          on first sign-in instead.
        </p>
      </div>

      <div className="space-y-3">
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">Issuer URL</label>
          <Input
            data-testid="input-sso-issuer"
            placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
            value={sso.issuer_url}
            onChange={(e) => setSso({ ...sso, issuer_url: e.target.value })}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">Client ID</label>
          <Input
            data-testid="input-sso-client-id"
            placeholder="Application (client) ID"
            value={sso.client_id}
            onChange={(e) => setSso({ ...sso, client_id: e.target.value })}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">Client Secret</label>
          <Input
            data-testid="input-sso-client-secret"
            type="password"
            placeholder={sso.has_client_secret ? "•••••••• (stored - enter to replace)" : "Client secret"}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            autoComplete="new-password"
          />
          <p className="text-[11px] text-muted-foreground">
            Stored encrypted and never shown again. Register this redirect URL at your identity
            provider: <code className="text-foreground/80">{window.location.origin}/api/auth/sso/callback</code>
          </p>
        </div>

        <div className="flex items-start gap-4 justify-between pt-1">
          <div>
            <span className="text-sm font-medium">Enable SSO</span>
            <p className="text-xs text-muted-foreground">
              Shows a "Sign in with SSO" button on your organisation's login page.
            </p>
          </div>
          <Toggle
            testId="toggle-sso-enabled"
            checked={sso.enabled}
            onChange={() => setSso({ ...sso, enabled: !sso.enabled, enforce: sso.enabled ? false : sso.enforce })}
          />
        </div>

        <div className="flex items-start gap-4 justify-between">
          <div>
            <span className="text-sm font-medium">Enforce SSO</span>
            <p className="text-xs text-muted-foreground max-w-sm">
              Hides password login for your users and rejects password sign-ins. E-signatures on
              workflow approvals still verify the user's local password, so users keep one for
              signing (21 CFR Part 11).
            </p>
          </div>
          <Toggle
            testId="toggle-sso-enforce"
            checked={sso.enforce}
            onChange={() => setSso({ ...sso, enforce: !sso.enforce })}
          />
        </div>

        <div className="flex items-start gap-4 justify-between">
          <div>
            <span className="text-sm font-medium">Create accounts automatically</span>
            <p className="text-xs text-muted-foreground max-w-sm">
              When someone your identity provider authenticates has no account here yet, create
              one for them on first sign-in instead of refusing the login. Leave this off to keep
              access strictly limited to people you have added in advance.
            </p>
          </div>
          <Toggle
            testId="toggle-sso-jit"
            checked={sso.jit_provisioning_enabled}
            onChange={() =>
              setSso({ ...sso, jit_provisioning_enabled: !sso.jit_provisioning_enabled })
            }
          />
        </div>

        {sso.jit_provisioning_enabled && (
          <div className="space-y-1 pl-1 border-l-2 border-muted ml-1 pl-4">
            <label className="text-xs font-medium text-foreground">
              Role for automatically created accounts
            </label>
            <select
              data-testid="select-sso-jit-role"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={sso.jit_default_role_id ?? ""}
              onChange={(e) =>
                setSso({
                  ...sso,
                  jit_default_role_id: e.target.value === "" ? null : Number(e.target.value),
                })
              }
            >
              <option value="">No role — an admin assigns one later</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-muted-foreground">
              Administrator roles cannot be granted this way. With no role selected, a new account
              can sign in but sees nothing until you assign one.
            </p>
          </div>
        )}

        {sso.sp_metadata_url && (
          <div className="space-y-1 pt-1">
            <label className="text-xs font-medium text-foreground">Service provider metadata</label>
            <p className="text-[11px] text-muted-foreground">
              Import this into your identity provider instead of typing the URLs by hand:{" "}
              <a
                data-testid="link-sso-metadata"
                href={sso.sp_metadata_url}
                className="text-primary underline break-all"
              >
                {sso.sp_metadata_url}
              </a>
            </p>
            <p className="text-[11px] text-muted-foreground">
              Register this application as an <strong>OpenID Connect</strong> app. The metadata
              document is provided in the SAML metadata format that Entra ID and Okta import, but
              this server authenticates over OpenID Connect — use the location in it as the OIDC
              redirect URI.
            </p>
          </div>
        )}
      </div>

      {message && (
        <div
          className={`rounded-md border px-3 py-2 text-xs ${
            message.kind === "ok"
              ? "border-emerald-300 bg-emerald-50 text-emerald-800"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="flex items-center gap-3">
        <Button data-testid="button-sso-save" onClick={save} disabled={saving} className="gap-2">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          Save SSO Settings
        </Button>
        <Button
          data-testid="button-sso-test"
          variant="outline"
          onClick={test}
          disabled={testing || !sso.issuer_url || !sso.client_id || !(sso.has_client_secret || secret)}
          className="gap-2"
        >
          {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
          Test Connection
        </Button>
      </div>
    </Card>
  );
}
