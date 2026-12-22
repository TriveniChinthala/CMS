import { FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { Shield, Loader2, Check, Mail, Smartphone, KeyRound, Lock, Hash } from "lucide-react";
import { MfaPolicyAdminBanner, MfaPolicyAdminLink } from "@/components/MfaPrivacyPolicy";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";

interface MfaSettings {
  enabled: boolean;
  allow_email_otp: boolean;
  allow_authenticator_app: boolean;
  allow_security_text: boolean;
  max_registered_ips: number;
  login_count_mfa_enabled: boolean;
  login_count_mfa_limit: number;
  mode: "single" | "multi";
  updated_at: string | null;
}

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

function unlockErrorMessage(code: string): string {
  if (code === "invalid_credentials") return "Incorrect password. Try again.";
  if (code === "rate_limited") return "Too many attempts. Wait a minute and try again.";
  if (code === "password_required") return "Password is required.";
  return "Could not verify password.";
}

export default function AdminSecurityPage() {
  const [s, setS] = useState<MfaSettings | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [password, setPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const lockPage = (reason?: string) => {
    setUnlocked(false);
    setS(null);
    setPassword("");
    setMessage(null);
    setGateError(reason ?? null);
  };

  const loadSettings = async () => {
    setLoading(true);
    try {
      const settings = await apiFetch<MfaSettings>("/api/admin/mfa");
      setS(settings);
      setUnlocked(true);
      setPassword("");
      setGateError(null);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "password_required") {
        lockPage("Re-enter your password to continue.");
      } else {
        setGateError("Failed to load MFA settings.");
      }
    } finally {
      setLoading(false);
    }
  };

  const unlock = async (e: FormEvent) => {
    e.preventDefault();
    setGateError(null);
    setUnlocking(true);
    try {
      await apiFetch("/api/admin/mfa/unlock", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      await loadSettings();
    } catch (e) {
      const err = e as Error & { code?: string };
      setGateError(unlockErrorMessage(err.code ?? err.message));
    } finally {
      setUnlocking(false);
    }
  };

  const methodCount =
    (s?.allow_email_otp ? 1 : 0) +
    (s?.allow_authenticator_app ? 1 : 0) +
    (s?.allow_security_text ? 1 : 0);

  const save = async () => {
    if (!s) return;
    setMessage(null);
    if (s.enabled && methodCount === 0) {
      setMessage({ kind: "err", text: "Enable at least one MFA method before turning MFA on." });
      return;
    }
    setSaving(true);
    try {
      const updated = await apiFetch<MfaSettings>("/api/admin/mfa", {
        method: "PUT",
        body: JSON.stringify({
          enabled: s.enabled,
          allow_email_otp: s.allow_email_otp,
          allow_authenticator_app: s.allow_authenticator_app,
          allow_security_text: s.allow_security_text,
          max_registered_ips: s.max_registered_ips,
          login_count_mfa_enabled: s.login_count_mfa_enabled,
          login_count_mfa_limit: s.login_count_mfa_limit,
        }),
      });
      setS(updated);
      setMessage({ kind: "ok", text: "Login security settings saved." });
    } catch (e) {
      const err = e as Error & { code?: string };
      const code = err.code ?? err.message;
      if (code === "password_required") {
        lockPage("Session expired. Re-enter your password to continue.");
        return;
      }
      setMessage({
        kind: "err",
        text:
          code === "enable_requires_method"
            ? "Enable at least one MFA method before turning MFA on."
            : code === "login_count_requires_mfa"
              ? "Turn on MFA before enabling the daily login-count rule."
              : code === "invalid_login_count"
                ? "Login count must be between 1 and 50."
                : "Failed to save MFA settings.",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto p-6 max-w-5xl space-y-6">
      <div>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
              <Shield className="h-5 w-5 text-primary" /> Login Security
            </h1>
            <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
              Multi-factor authentication for tenant users. You configure methods, trusted networks,
              and optional daily login limits here — users follow this policy at sign-in.
            </p>
          </div>
          <MfaPolicyAdminLink />
        </div>
      </div>

      <MfaPolicyAdminBanner />

      {!unlocked && (
        <Card className="p-6 max-w-lg space-y-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-md bg-primary/10 p-2 text-primary">
              <Lock className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">Confirm your password</h2>
              <p className="text-xs text-muted-foreground mt-1">
                Re-enter your account password to view or change login security settings.
              </p>
            </div>
          </div>
          <form onSubmit={(e) => void unlock(e)} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="mfa-gate-password">Password</Label>
              <Input
                id="mfa-gate-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                data-testid="input-mfa-gate-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={unlocking || loading}
              />
            </div>
            {gateError && (
              <p className="text-xs text-destructive" data-testid="text-mfa-gate-error">
                {gateError}
              </p>
            )}
            <Button
              type="submit"
              data-testid="button-mfa-gate-unlock"
              disabled={unlocking || loading || !password}
              className="gap-2"
            >
              {unlocking || loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Lock className="h-4 w-4" />
              )}
              Continue
            </Button>
          </form>
        </Card>
      )}

      {unlocked && !s && (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading login security…
        </div>
      )}

      {unlocked && s && (
        <Card className="p-6 space-y-5">
          <div className="flex items-start gap-4 justify-between">
            <div>
              <h2 className="text-sm font-semibold">Enable MFA</h2>
              <p className="text-xs text-muted-foreground mt-1 max-w-2xl">
                After a correct password, unknown IP addresses must complete a second factor.
                Known networks skip MFA.
              </p>
            </div>
            <Toggle
              testId="toggle-mfa-enabled"
              checked={s.enabled}
              onChange={() =>
                setS({
                  ...s,
                  enabled: !s.enabled,
                  login_count_mfa_enabled: s.enabled ? false : s.login_count_mfa_enabled,
                })
              }
            />
          </div>

          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            {methodCount <= 1
              ? "Single method: users must use the option you enable. No alternate path."
              : "Multiple methods: users choose one at first setup, and can use “Try another way” later."}
          </div>

          <div className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Allowed methods
            </h3>
            <div className="grid gap-3 md:grid-cols-3">
              <MethodRow
                icon={<Mail className="h-4 w-4 text-primary" />}
                title="Email OTP"
                description="Send a 6-digit code to the user's registered email."
                testId="toggle-mfa-email"
                checked={s.allow_email_otp}
                onChange={() => setS({ ...s, allow_email_otp: !s.allow_email_otp })}
              />
              <MethodRow
                icon={<Smartphone className="h-4 w-4 text-primary" />}
                title="Authenticator app"
                description="Google / Microsoft Authenticator (or similar). User scans a setup key once."
                testId="toggle-mfa-totp"
                checked={s.allow_authenticator_app}
                onChange={() => setS({ ...s, allow_authenticator_app: !s.allow_authenticator_app })}
              />
              <MethodRow
                icon={<KeyRound className="h-4 w-4 text-primary" />}
                title="Secret text"
                description="A security phrase the user sets and types when challenged."
                testId="toggle-mfa-text"
                checked={s.allow_security_text}
                onChange={() => setS({ ...s, allow_security_text: !s.allow_security_text })}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Email OTP copy is edited in{" "}
              <Link
                to="/app/admin/email-templates?event=mfa_otp"
                className="text-primary hover:underline"
                data-testid="link-mfa-email-template"
              >
                Email Templates → MFA Verification Code
              </Link>
              .
            </p>
          </div>

          <div className="flex flex-wrap items-end gap-6">
            <div className="space-y-1">
              <label className="text-xs font-medium">Max trusted networks per user</label>
              <Input
                type="number"
                min={1}
                max={50}
                className="w-28"
                data-testid="input-mfa-max-ips"
                value={s.max_registered_ips}
                onChange={(e) => setS({ ...s, max_registered_ips: Number(e.target.value) || 1 })}
              />
              <p className="text-[11px] text-muted-foreground">
                Oldest network is dropped when a user exceeds this cap.
              </p>
            </div>
          </div>

          <div className="rounded-md border border-border p-4 space-y-4">
            <div className="flex items-start gap-4 justify-between">
              <div className="flex gap-3 min-w-0">
                <Hash className="h-4 w-4 text-primary mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-sm font-semibold">MFA after daily login limit</h2>
                  <p className="text-xs text-muted-foreground mt-1 max-w-2xl">
                    Optional. Applies to each user separately — not as one count for the whole
                    organisation. When on, that user can skip MFA for the first{" "}
                    {s.login_count_mfa_limit} known-network sign-ins in a UTC day. That same
                    user&apos;s next known-network sign-in that day requires MFA. Completing MFA
                    does not use this allowance. Other users keep their own counts. Saving these
                    settings starts a fresh skip count for each user today.
                  </p>
                </div>
              </div>
              <Toggle
                testId="toggle-mfa-login-count"
                checked={s.login_count_mfa_enabled}
                onChange={() => {
                  const on = !s.login_count_mfa_enabled;
                  setS({
                    ...s,
                    login_count_mfa_enabled: on,
                    enabled: on ? true : s.enabled,
                  });
                }}
              />
            </div>
            <div className="space-y-1 pl-7">
              <label className="text-xs font-medium">Allowed sign-ins per user per day before MFA</label>
              <Input
                type="number"
                min={1}
                max={50}
                className="w-28"
                data-testid="input-mfa-login-count"
                disabled={!s.login_count_mfa_enabled}
                value={s.login_count_mfa_limit}
                onChange={(e) => setS({ ...s, login_count_mfa_limit: Number(e.target.value) || 1 })}
              />
              <p className="text-[11px] text-muted-foreground">
                Example: 5 means each user skips MFA on their first five known-network sign-ins
                today; that user&apos;s 6th requires it. Another user still has their own five.
                Turn this off to use IP-only MFA.
              </p>
            </div>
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

          <Button data-testid="button-mfa-save" onClick={() => void save()} disabled={saving} className="gap-2">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            Save MFA Settings
          </Button>
        </Card>
      )}
    </div>
  );
}

function MethodRow({
  icon,
  title,
  description,
  checked,
  onChange,
  testId,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  checked: boolean;
  onChange: () => void;
  testId: string;
}) {
  return (
    <div className="flex items-start gap-3 justify-between rounded-md border border-border p-3 h-full">
      <div className="flex gap-3 min-w-0">
        <div className="mt-0.5">{icon}</div>
        <div>
          <div className="text-sm font-medium">{title}</div>
          <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
        </div>
      </div>
      <Toggle testId={testId} checked={checked} onChange={onChange} />
    </div>
  );
}
