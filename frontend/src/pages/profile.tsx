// Step 22 (profile page): canonical "/app/profile".
//
// Folds in the Step 22b Change-Password Security card so there's a
// single landing page for everything user-self-service. Old route
// /app/settings/profile is aliased in App.tsx so stale bookmarks
// don't 404.
//
// Five cards:
//   1. Identity   - avatar + display_name (PATCH /me + POST /me/avatar)
//   2. Preferences - timezone / default_landing / email notifications
//   3. Security   - change-password modal (Step 22b)
//   4. Roles      - read-only (already in /admin/users, kept here for context)
//   5. Activity   - last 20 transitions you performed (GET /me/activity)
//
// Plus a "Connected apps" card for Canva (Roadmap #50), which lives here
// because Canva Connect's OAuth consent is per-USER, not per-tenant.

import { useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CanvaConnectionCard } from "@/components/canva/CanvaConnectionCard";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { PushNotificationCard } from "@/components/PushNotificationCard";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  Shield, KeyRound, Loader2, Upload, Trash2, User as UserIcon, BellRing,
  Globe, History as HistoryIcon, Check, X, AlertCircle, ArrowRight, Mail, Smartphone,
} from "lucide-react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";
import { UserAvatar } from "@/components/UserAvatar";
import { AppVersionLabel } from "@/components/AppVersionLabel";
import { TotpQr } from "@/components/TotpQr";
import { fetchTenantAppVersionHistory } from "@/lib/platform";
import { Badge } from "@/components/ui/badge";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";

interface MeResponse {
  id: number;
  email: string;
  name: string;
  display_name: string | null;
  effective_display_name: string;
  avatar_path: string | null;
  timezone: string;
  default_landing: "tasks" | "documents" | "insights";
  email_notifications_enabled: boolean;
  notification_prefs_json: string | null;
  roles: string[];
}

type NotifPrefKey = "workflow" | "download_requests" | "document_expiry" | "sla_breach" | "delegation" | "bulk_jobs" | "binders";

const NOTIF_PREFS: Array<{ key: NotifPrefKey; label: string; description: string }> = [
  { key: "workflow", label: "Workflow transitions", description: "Stage advances, send-backs, and approvals." },
  { key: "download_requests", label: "Source download requests", description: "When someone requests your source document." },
  { key: "document_expiry", label: "Document expiry alerts", description: "60/30/7-day countdowns and expiry notifications." },
  { key: "sla_breach", label: "SLA breach warnings", description: "When a document exceeds its stage SLA." },
  { key: "delegation", label: "Delegation events", description: "When a delegation is assigned or cancelled." },
  { key: "bulk_jobs", label: "Bulk action results", description: "When a bulk action you started (change state, edit fields, export …) finishes." },
  { key: "binders", label: "Binder filing", description: "When someone else files, removes or moves one of your documents in a binder." },
];

interface ActivityRow {
  transition_id: number;
  performed_at: string;
  action: string | null;
  document_id: number;
  document_number: string | null;
  document_title: string;
  from_stage_name: string | null;
  to_stage_name: string | null;
  delegation_id: number | null;
  delegator_name: string | null;
}

// Curated IANA list - covers Hetero's pilot countries (Step 14B) plus
// the usual western/eastern partners. Free-form would be more powerful
// but less safe; new entries can be added here on request.
const TIMEZONES = [
  "Asia/Kolkata", "Asia/Bangkok", "Asia/Jakarta", "Asia/Manila", "Asia/Kuala_Lumpur",
  "Asia/Singapore", "Asia/Yangon", "Asia/Vientiane", "Asia/Phnom_Penh", "Asia/Ho_Chi_Minh",
  "Asia/Kathmandu", "Asia/Dhaka", "Asia/Karachi", "Asia/Dubai",
  "Europe/London", "Europe/Paris", "Europe/Zurich",
  "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "UTC",
];

const LANDINGS: Array<{ value: MeResponse["default_landing"]; label: string }> = [
  { value: "tasks",     label: "My Tasks" },
  { value: "documents", label: "Documents" },
  { value: "insights",  label: "Insights & Analytics" },
];

export default function ProfilePage() {
  const { refresh } = useAuth();
  const qc = useQueryClient();
  const { toast } = useToast();

  const meQ = useQuery({
    queryKey: ["me"],
    queryFn: () => apiFetch<MeResponse>("/api/me"),
  });
  const activityQ = useQuery({
    queryKey: ["me", "activity"],
    queryFn: () => apiFetch<ActivityRow[]>("/api/me/activity"),
  });

  const me = meQ.data;

  const [displayName, setDisplayName] = useState("");
  useEffect(() => { if (me) setDisplayName(me.display_name ?? ""); }, [me]);

  const patchMu = useMutation({
    mutationFn: (patch: Partial<Pick<MeResponse, "display_name" | "timezone" | "default_landing" | "email_notifications_enabled" | "notification_prefs_json">>) =>
      apiFetch<MeResponse>("/api/me", { method: "PATCH", body: JSON.stringify(patch) }),
    onSuccess: (next) => {
      qc.setQueryData(["me"], next);
      refresh();
      toast({ title: "Saved" });
    },
    onError: () => toast({ variant: "destructive", title: "Update failed" }),
  });

  function parseNotifPrefs(json: string | null): Record<NotifPrefKey, boolean> {
    const defaults: Record<NotifPrefKey, boolean> = {
      workflow: true, download_requests: true, document_expiry: true, sla_breach: true, delegation: true, bulk_jobs: true, binders: true,
    };
    if (!json) return defaults;
    try {
      return { ...defaults, ...(JSON.parse(json) as Record<NotifPrefKey, boolean>) };
    } catch { return defaults; }
  }

  function toggleNotifPref(key: NotifPrefKey, value: boolean) {
    if (!me) return;
    const current = parseNotifPrefs(me.notification_prefs_json);
    const next = { ...current, [key]: value };
    // Send as plain object - backend PATCH /api/me expects an object, not a JSON string.
    // apiFetch's JSON.stringify(patch) will serialize `next` as an object on the wire.
    patchMu.mutate({ notification_prefs_json: next as unknown as string });
  }

  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  async function onPickAvatar(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      toast({ variant: "destructive", title: "Too large", description: "Avatar must be 2 MB or smaller." });
      return;
    }
    setUploading(true);
    try {
      const body = new FormData();
      body.append("avatar", file);
      const res = await fetch("/api/me/avatar", { method: "POST", credentials: "include", body });
      if (!res.ok) {
        const j = await res.json().catch(() => ({} as { error?: string }));
        const code = (j as { error?: string }).error;
        toast({
          variant: "destructive",
          title: "Upload failed",
          description:
            code === "avatar_too_large" ? "Image is larger than 2 MB." :
            code === "unsupported_avatar_format" ? "Use PNG, JPG, or WEBP." :
            code === "avatar_magic_byte_mismatch" ? "File contents don't match the extension." :
            "Please try a different image.",
        });
        return;
      }
      const next = (await res.json()) as MeResponse;
      qc.setQueryData(["me"], next);
      refresh();
      toast({ title: "Avatar updated" });
    } finally { setUploading(false); }
  }

  async function onClearAvatar() {
    const next = await apiFetch<MeResponse>("/api/me/avatar", { method: "DELETE" });
    qc.setQueryData(["me"], next);
    refresh();
    toast({ title: "Avatar removed" });
  }

  const [pwOpen, setPwOpen] = useState(false);

  if (!me) {
    return (
      <div className="max-w-4xl mx-auto p-6">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const dirtyName = (displayName.trim() || null) !== (me.display_name ?? null);

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">My Profile</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Your identity, preferences, and account security.
        </p>
      </div>

      {/* 1. Identity */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-foreground mb-4 flex items-center gap-2">
          <UserIcon className="h-4 w-4 text-primary" />
          Identity
        </h2>
        <div className="flex items-start gap-5">
          <div className="flex flex-col items-center gap-2">
            <UserAvatar
              userId={me.id}
              name={me.effective_display_name}
              avatarPath={me.avatar_path}
              size={88}
            />
            <div className="flex flex-col gap-1.5 w-32">
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={onPickAvatar} />
              <Button size="sm" variant="outline" className="gap-1.5" disabled={uploading} onClick={() => fileRef.current?.click()}>
                {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
                {uploading ? "Uploading…" : "Upload"}
              </Button>
              {me.avatar_path && (
                <Button size="sm" variant="ghost" className="gap-1.5 text-muted-foreground" onClick={onClearAvatar}>
                  <Trash2 className="h-3 w-3" /> Remove
                </Button>
              )}
              <p className="text-[10px] text-muted-foreground text-center leading-tight mt-1">PNG, JPG, WEBP. Max 2 MB.</p>
            </div>
          </div>
          <div className="flex-1 space-y-3">
            <div>
              <Label className="text-xs text-muted-foreground">Email</Label>
              <p className="text-sm font-medium text-foreground mt-0.5">{me.email}</p>
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">Name (admin-managed)</Label>
              <p className="text-sm font-medium text-foreground mt-0.5">{me.name}</p>
            </div>
            <div>
              <Label htmlFor="display_name" className="text-xs text-muted-foreground">
                Display name <span className="text-[10px]">(optional - overrides name in the UI and emails)</span>
              </Label>
              <div className="mt-1 flex gap-2">
                <Input
                  id="display_name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={me.name}
                  maxLength={80}
                />
                <Button
                  size="sm"
                  disabled={!dirtyName || patchMu.isPending}
                  onClick={() => patchMu.mutate({ display_name: displayName.trim() || null })}
                >
                  Save
                </Button>
              </div>
            </div>
          </div>
        </div>
      </Card>

      <TenantVersionHistoryCard />

      {/* 2. Preferences */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-foreground mb-4 flex items-center gap-2">
          <Globe className="h-4 w-4 text-primary" />
          Preferences
        </h2>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label className="text-xs text-muted-foreground">Time zone</Label>
            <Select value={me.timezone} onValueChange={(v) => patchMu.mutate({ timezone: v })}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {TIMEZONES.map((tz) => <SelectItem key={tz} value={tz}>{tz}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs text-muted-foreground">Default landing page (after login)</Label>
            <Select
              value={me.default_landing}
              onValueChange={(v) => patchMu.mutate({ default_landing: v as MeResponse["default_landing"] })}
            >
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {LANDINGS.map((l) => <SelectItem key={l.value} value={l.value}>{l.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {/* Roadmap #68. Sits with timezone and default landing because it is
              the same kind of thing — a per-user interface preference stored on
              the users row. The switcher writes PATCH /api/me itself (it also
              has to work on the login screen, where this page's mutation does
              not exist), so it is not wired through patchMu. */}
          <div className="col-span-2">
            <LanguageSwitcher variant="full" />
          </div>
          <div className="col-span-2 flex items-start justify-between rounded-md border border-border bg-muted/30 p-3">
            <div className="flex gap-2.5">
              <BellRing className="h-4 w-4 text-primary mt-0.5" />
              <div>
                <p className="text-sm font-medium text-foreground">Email notifications</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Workflow alerts (stage transitions, approvals, re-review reminders, delegation, password changes).
                </p>
              </div>
            </div>
            <Switch
              checked={me.email_notifications_enabled}
              onCheckedChange={(v) => patchMu.mutate({ email_notifications_enabled: v })}
            />
          </div>
        </div>
      </Card>

      {/* 2b. In-App Notification Preferences */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-foreground mb-1 flex items-center gap-2">
          <BellRing className="h-4 w-4 text-primary" />
          In-App Notification Preferences
        </h2>
        <p className="text-xs text-muted-foreground mb-4">
          Control which in-app notifications appear in the bell icon. Turning a category off also suppresses
          related email alerts for that category.
        </p>
        <div className="space-y-2">
          {NOTIF_PREFS.map(({ key, label, description }) => {
            const prefs = parseNotifPrefs(me.notification_prefs_json);
            return (
              <div key={key} className="flex items-start justify-between rounded-md border border-border bg-muted/30 p-3">
                <div>
                  <p className="text-sm font-medium text-foreground">{label}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
                </div>
                <Switch
                  checked={prefs[key]}
                  onCheckedChange={(v) => toggleNotifPref(key, v)}
                  disabled={patchMu.isPending}
                />
              </div>
            );
          })}
        </div>
      </Card>

      {/* 2c. Push notifications (Roadmap #17). Renders nothing when the
          browser cannot do push or the server has no VAPID keys. */}
      <PushNotificationCard />

      {/* 3. Security */}
      <Card className="p-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <Shield className="h-4 w-4 text-indigo-600" />
              Security
            </h2>
            <p className="text-xs text-muted-foreground mt-1 max-w-md">
              Change your password. Other active sessions for your account will be signed out
              automatically - your current device stays signed in.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setPwOpen(true)} className="gap-2 flex-shrink-0">
            <KeyRound className="h-3.5 w-3.5" /> Change Password
          </Button>
        </div>
      </Card>

      <MfaProfileCard />

      {/* Connected apps — Canva (Roadmap #50). Per-USER OAuth consent: the
          tenant's Canva app is configured by an admin, but each person
          authorises their own Canva account, so the control belongs here and
          not on an admin screen. */}
      <CanvaConnectionCard returnTo="/app/profile" />

      {/* 4. Roles */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-foreground mb-3">Roles</h2>
        {me.roles.length === 0 ? (
          <p className="text-xs text-muted-foreground">No roles assigned.</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {me.roles.map((r) => (
              <span key={r} className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-muted text-foreground">
                {r}
              </span>
            ))}
          </div>
        )}
        <p className="text-[10px] text-muted-foreground mt-2">
          Roles are managed by your Tenant Admin in Administration → Users.
        </p>
      </Card>

      {/* 5. Activity */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
          <HistoryIcon className="h-4 w-4 text-primary" />
          My Recent Activity
        </h2>
        {activityQ.isLoading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : (activityQ.data?.length ?? 0) === 0 ? (
          <p className="text-xs text-muted-foreground">No transitions yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {(activityQ.data ?? []).map((row) => (
              <li key={row.transition_id} className="py-2.5 flex items-center gap-3 text-xs">
                <span className="text-muted-foreground tabular-nums w-32 flex-shrink-0">
                  {new Date(row.performed_at).toLocaleString()}
                </span>
                <Link to={`/app/documents/${row.document_id}`} className="font-medium text-foreground hover:text-primary truncate flex-shrink-0">
                  {row.document_number ?? `#${row.document_id}`}
                </Link>
                <span className="text-muted-foreground truncate flex-1">{row.document_title}</span>
                <span className="flex items-center gap-1 text-muted-foreground">
                  {row.from_stage_name && <span className="truncate max-w-[12rem]">{row.from_stage_name}</span>}
                  <ArrowRight className="h-3 w-3" />
                  {row.to_stage_name && <span className="font-medium text-foreground truncate max-w-[12rem]">{row.to_stage_name}</span>}
                </span>
                {row.delegation_id && row.delegator_name && (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-50 text-violet-800 border border-violet-200">
                    acting for {row.delegator_name}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ChangePasswordModal open={pwOpen} onOpenChange={setPwOpen} />
    </div>
  );
}

/** Read-only, tenant-isolated app version assignment history. */
function TenantVersionHistoryCard() {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["app-version", "history"],
    queryFn: fetchTenantAppVersionHistory,
  });

  if (isLoading) {
    return <p className="text-[11px] text-muted-foreground mt-1">Loading version history…</p>;
  }
  if (isError) {
    return null;
  }

  const history = data?.history ?? [];
  if (history.length === 0) {
    return (
      <p className="text-[11px] text-muted-foreground mt-1">
        {data?.current.scope === "platform"
          ? `Using platform default (${data.platform_version?.display_label ?? "—"}) — no tenant-specific assignments yet.`
          : "No prior assignment history."}
      </p>
    );
  }

  return (
    <Card className="p-5">
      <div className="mb-4 flex items-start justify-between gap-4">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <HistoryIcon className="h-4 w-4 text-primary" />
            Application Version
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">Current version for your tenant and its assignment history.</p>
        </div>
        <AppVersionLabel className="shrink-0 text-sm font-medium text-foreground tabular-nums" />
      </div>
      <div className="max-h-[360px] overflow-auto rounded-md border border-border">
      <Table>
        <TableHeader className="sticky top-0 z-10 bg-card">
          <TableRow>
            <TableHead className="h-8 text-[11px]">Version</TableHead>
            <TableHead className="h-8 text-[11px]">Mode</TableHead>
            <TableHead className="h-8 text-[11px]">When</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {history.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="py-1.5 text-xs font-medium tabular-nums">
                {row.display_label}
              </TableCell>
              <TableCell className="py-1.5">
                <Badge variant="outline" className="text-[10px]">
                  {row.assignment_mode === "manual" ? "tenant-created" : "from system"}
                </Badge>
              </TableCell>
              <TableCell className="py-1.5 text-[11px] text-muted-foreground whitespace-nowrap">
                {new Date(row.changed_at).toLocaleString()}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      </div>
    </Card>
  );
}

/* ================================================================== */
/* Change-password modal - carried over from Step 22b verbatim.       */
/* ================================================================== */

interface Requirement { id: string; label: string; test: (pw: string) => boolean; }
const REQUIREMENTS: Requirement[] = [
  { id: "length", label: "At least 12 characters", test: (pw) => pw.length >= 12 },
  { id: "lower",  label: "At least one lowercase letter", test: (pw) => /[a-z]/.test(pw) },
  { id: "upper",  label: "At least one uppercase letter", test: (pw) => /[A-Z]/.test(pw) },
  { id: "digit",  label: "At least one digit", test: (pw) => /\d/.test(pw) },
  { id: "special",label: "At least one special character", test: (pw) => /[^A-Za-z0-9]/.test(pw) },
];

function ChangePasswordModal({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { toast } = useToast();
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const reqStatuses = useMemo(() => REQUIREMENTS.map((r) => ({ ...r, ok: r.test(newPw) })), [newPw]);
  const allReqsMet = reqStatuses.every((r) => r.ok);
  const confirmMatches = newPw.length > 0 && newPw === confirmPw;
  const notSameAsCurrent = newPw.length > 0 && newPw !== currentPw;
  const canSubmit = !submitting && currentPw.length > 0 && allReqsMet && confirmMatches && notSameAsCurrent;

  function reset() { setCurrentPw(""); setNewPw(""); setConfirmPw(""); setSubmitting(false); }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await apiFetch<void>("/api/me/change-password", {
        method: "POST",
        body: JSON.stringify({ current_password: currentPw, new_password: newPw, new_password_confirm: confirmPw }),
      });
      toast({ title: "Password changed", description: "You're still signed in on this device; other sessions have been signed out." });
      reset();
      onOpenChange(false);
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (msg.includes("429") || msg.includes("rate_limited")) {
        toast({ variant: "destructive", title: "Too many attempts", description: "Please wait an hour and try again." });
      } else {
        toast({ variant: "destructive", title: "Unable to change password", description: "Please verify your current password and try a different new password." });
      }
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><KeyRound className="h-4 w-4 text-indigo-600" /> Change Password</DialogTitle>
          <DialogDescription>Enter your current password and choose a new one.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="current-pw" className="text-xs">Current password</Label>
            <Input id="current-pw" type="password" autoComplete="current-password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="new-pw" className="text-xs">New password</Label>
            <Input id="new-pw" type="password" autoComplete="new-password" value={newPw} onChange={(e) => setNewPw(e.target.value)} required />
            <ul className="mt-2 space-y-1">
              {reqStatuses.map((r) => (
                <li key={r.id} className={cn("flex items-center gap-2 text-[11px]", r.ok ? "text-emerald-700" : "text-muted-foreground")}>
                  {r.ok ? <Check className="h-3 w-3 flex-shrink-0" /> : <X className="h-3 w-3 flex-shrink-0 opacity-50" />}
                  {r.label}
                </li>
              ))}
              {newPw.length > 0 && !notSameAsCurrent && (
                <li className="flex items-center gap-2 text-[11px] text-amber-700">
                  <AlertCircle className="h-3 w-3 flex-shrink-0" /> Must be different from your current password
                </li>
              )}
            </ul>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="confirm-pw" className="text-xs">Confirm new password</Label>
            <Input id="confirm-pw" type="password" autoComplete="new-password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} required />
            {confirmPw.length > 0 && !confirmMatches && (
              <p className="text-[11px] text-amber-700 flex items-center gap-1.5 mt-1"><AlertCircle className="h-3 w-3" /> Passwords don't match</p>
            )}
          </div>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>Cancel</Button>
            <Button type="submit" disabled={!canSubmit} className="gap-2">
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Change Password
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type MfaMethod = "email_otp" | "totp" | "security_text";

interface MfaStatus {
  enabled: boolean;
  allowed_methods: MfaMethod[];
  enrolled_methods: MfaMethod[];
  recommended_methods: MfaMethod[];
  mode: "single" | "multi";
  current_ip: string;
  trusted_ips: Array<{
    id: number;
    ip_address: string;
    verified_via: string | null;
    last_seen_at: string;
  }>;
}

const MFA_LABELS: Record<MfaMethod, string> = {
  email_otp: "Email OTP",
  totp: "Authenticator app",
  security_text: "Secret text",
};

function MfaProfileCard() {
  const { toast } = useToast();
  const { user } = useAuth();
  const accountEmail = user?.email ?? "";
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["mfa-status"],
    queryFn: () => apiFetch<MfaStatus>("/api/mfa/status"),
  });
  const [enroll, setEnroll] = useState<MfaMethod | null>(null);
  const [code, setCode] = useState("");
  const [totp, setTotp] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const data = q.data;
  if (q.isLoading) {
    return (
      <Card className="p-5 text-sm text-muted-foreground flex items-center gap-2">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading sign-in methods…
      </Card>
    );
  }
  if (!data || !data.enabled) return null;

  const enrollMethod = async (method: MfaMethod) => {
    setBusy(true);
    try {
      if (method === "email_otp") {
        await apiFetch("/api/mfa/email/send", { method: "POST", body: "{}" });
        setEnroll("email_otp");
        toast({ title: "Code sent", description: "Check your email for a 6-digit code." });
      } else if (method === "totp") {
        const r = await apiFetch<{ secret: string; otpauth_url: string }>("/api/mfa/totp/setup", { method: "POST" });
        setTotp({ secret: r.secret, otpauth_url: r.otpauth_url });
        setEnroll("totp");
      } else {
        setEnroll("security_text");
      }
    } catch {
      toast({ title: "Could not start setup", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    try {
      if (enroll === "email_otp") {
        await apiFetch("/api/mfa/email/confirm", { method: "POST", body: JSON.stringify({ code }) });
      } else if (enroll === "totp") {
        await apiFetch("/api/mfa/totp/confirm", { method: "POST", body: JSON.stringify({ code }) });
      } else if (enroll === "security_text") {
        await apiFetch("/api/mfa/security-text", { method: "POST", body: JSON.stringify({ text: code }) });
      }
      toast({ title: "Method added" });
      setEnroll(null);
      setCode("");
      setTotp(null);
      void qc.invalidateQueries({ queryKey: ["mfa-status"] });
    } catch (e) {
      toast({
        title: "Verification failed",
        description: e instanceof Error ? e.message : undefined,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-5 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <Shield className="h-4 w-4 text-indigo-600" /> Sign-in methods
        </h2>
        <p className="text-xs text-muted-foreground mt-1">
          Used when you sign in from a new network. Your current IP is{" "}
          <span className="font-mono">{data.current_ip}</span>.
        </p>
      </div>

      {data.recommended_methods.length > 0 && data.enrolled_methods.length > 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Recommended: add {data.recommended_methods.map((m) => MFA_LABELS[m]).join(" or ")} as a backup.
          This is optional.
        </div>
      )}

      <ul className="space-y-2">
        {data.allowed_methods.map((m) => {
          const enrolled = data.enrolled_methods.includes(m);
          return (
            <li key={m} className="flex items-center justify-between gap-3 text-sm">
              <span className="flex items-center gap-2">
                {m === "email_otp" ? <Mail className="h-3.5 w-3.5" /> : m === "totp" ? <Smartphone className="h-3.5 w-3.5" /> : <KeyRound className="h-3.5 w-3.5" />}
                {MFA_LABELS[m]}
                {enrolled && <Badge variant="secondary" className="text-[10px]">Set up</Badge>}
              </span>
              {!enrolled && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void enrollMethod(m)}>
                  Set up
                </Button>
              )}
            </li>
          );
        })}
      </ul>

      {enroll && (
        <div className="rounded-md border p-3 space-y-2">
          {enroll === "email_otp" && accountEmail && (
            <p className="text-xs text-muted-foreground">
              We sent a 6-digit code to{" "}
              <span className="font-medium text-foreground break-all">{accountEmail}</span>.
            </p>
          )}
          {enroll === "security_text" && accountEmail && (
            <p className="text-xs text-muted-foreground">
              Create a secret phrase for{" "}
              <span className="font-medium text-foreground break-all">{accountEmail}</span>.
            </p>
          )}
          {enroll === "totp" && totp && (
            <TotpQr otpauthUrl={totp.otpauth_url} secret={totp.secret} accountEmail={accountEmail} />
          )}
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={enroll === "security_text" ? "Secret phrase (min 8 characters)" : "6-digit code"}
          />
          <div className="flex gap-2">
            <Button size="sm" disabled={busy || !code} onClick={() => void confirm()}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Confirm"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => { setEnroll(null); setCode(""); setTotp(null); }}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {data.trusted_ips.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium">Trusted networks</p>
          {data.trusted_ips.map((ip) => (
            <div key={ip.id} className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="font-mono">{ip.ip_address}</span>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={async () => {
                  await apiFetch(`/api/mfa/trusted-ips/${ip.id}`, { method: "DELETE" });
                  void qc.invalidateQueries({ queryKey: ["mfa-status"] });
                }}
              >
                Forget
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
