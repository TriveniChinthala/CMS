import { useState, useEffect, useRef } from "react";
import { useNavigate, Link, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { useForm } from "react-hook-form";
import { useQueryClient } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2, KeyRound, MailCheck, EyeOff, Eye, Shield, Smartphone, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { useAuth, applyTenantTheme, clearTenantTheme } from "@/context/AuthContext";
import { PRODUCT_OWNER, PRODUCT } from "@/lib/brand";
import { AppVersionLabel } from "@/components/AppVersionLabel";
import { TotpQr } from "@/components/TotpQr";
import { AnimateHeight } from "@/components/AnimateHeight";
import {
  MfaPolicyChallengeNotice,
  mfaPrivacyHref,
} from "@/components/MfaPrivacyPolicy";

const loginSchema = z.object({
  tenantSlug: z.string().optional(),
  email: z.string().email("Invalid email address"),
  password: z.string().min(1, "Password is required"),
  remember: z.boolean().optional(),
});

const REMEMBERED_EMAIL_KEY = "sciagen.rememberedEmail";

type LoginForm = z.infer<typeof loginSchema>;

type MfaMethod = "email_otp" | "totp" | "security_text";

interface MfaChallenge {
  setup_required: boolean;
  methods: MfaMethod[];
  allowed_methods: MfaMethod[];
  enrolled_methods: MfaMethod[];
  mode: "single" | "multi";
  reason?: "setup" | "new_ip" | "login_count";
  email?: string;
}

const MFA_LABELS: Record<MfaMethod, string> = {
  email_otp: "Email code",
  totp: "Authenticator app",
  security_text: "Secret text",
};

function MfaAccountEmail({ email }: { email: string }) {
  if (!email) return null;
  return <span className="font-medium text-foreground break-all">{email}</span>;
}

const SSO_ERROR_MESSAGES: Record<string, string> = {
  sso_not_available: "Single Sign-On is not available for this organisation.",
  idp_unreachable: "Could not reach your organisation's identity provider. Please try again.",
  sso_session_expired: "Your sign-in attempt expired. Please try again.",
  no_email_claim: "Your identity provider did not share an email address. Contact your administrator.",
  user_not_found: "No account with your email exists in this organisation. Contact your administrator.",
  account_disabled: "Account disabled. Contact your administrator.",
  // Roadmap #11 — only reachable when automatic account creation is ON and the
  // account could not be created. Kept distinct from user_not_found so an
  // administrator is not sent looking for a missing account when the real
  // problem is a licence limit.
  user_limit_reached:
    "Your organisation has reached its user limit, so an account could not be created. Contact your administrator.",
  provisioning_failed: "Your account could not be created automatically. Contact your administrator.",
  sso_failed: "Single Sign-On failed. Please try again or contact your administrator.",
  bad_request: "Single Sign-On failed. Please try again.",
};

export default function Login() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { refresh, userType, loading, user } = useAuth();
  const [serverError, setServerError] = useState<string | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [showPw, setShowPw] = useState(false);
  // The organisation slug is only needed when the same email exists in more
  // than one organisation (server answers 409 tenant_ambiguous) or when the
  // user arrives via a tenant deep-link (?tenant=slug).
  const [showSlugField, setShowSlugField] = useState<boolean>(!!searchParams.get("tenant"));

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      tenantSlug: searchParams.get("tenant") ?? "",
      // "Remember me": prefill the last remembered email so returning users
      // see their address instead of an empty form.
      email: localStorage.getItem(REMEMBERED_EMAIL_KEY) ?? "",
      password: "",
      remember: !!localStorage.getItem(REMEMBERED_EMAIL_KEY),
    },
  });

  // Email-OTP (passwordless) sign-in state.
  const [mode, setMode] = useState<"password" | "otp">("password");
  const [otpStep, setOtpStep] = useState<"email" | "code">("email");
  const [otpCode, setOtpCode] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  // Resend cooldown mirrors the server's 60s email throttle.
  const [resendCooldown, setResendCooldown] = useState(0);
  const [mfa, setMfa] = useState<MfaChallenge | null>(null);
  const [mfaMethod, setMfaMethod] = useState<MfaMethod | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [mfaBusy, setMfaBusy] = useState(false);
  const mfaBusyRef = useRef(false);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [emailSent, setEmailSent] = useState(false);
  const mfaAccountEmail = (mfa?.email || form.watch("email") || "").trim();

  const applyMfaChallenge = (challenge: MfaChallenge) => {
    setMfa(challenge);
    const account = (challenge.email ?? "").trim().toLowerCase();
    if (account) form.setValue("email", account);
    const first = (challenge.methods ?? [])[0] ?? null;
    setMfaMethod(first);
    setMfaCode("");
    setTotpSetup(null);
    setEmailSent(false);
    const next = new URLSearchParams(searchParams);
    if (next.get("mfa") !== "1") {
      next.set("mfa", "1");
      const tenant = (next.get("tenant") || form.getValues("tenantSlug") || "").trim();
      if (tenant) next.set("tenant", tenant);
      setSearchParams(next, { replace: true });
    }
  };

  useEffect(() => {
    if (searchParams.get("mfa") !== "1") return;
    if (mfa) return;
    let cancelled = false;
    fetch("/api/auth/mfa/pending", { credentials: "include" })
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (data?.mfa_required && !cancelled) applyMfaChallenge(data as MfaChallenge);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
    // Restore the MFA card from the pending session after a policy-page round-trip.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setInterval(() => setResendCooldown((s) => (s > 1 ? s - 1 : 0)), 1000);
    return () => clearInterval(t);
  }, [resendCooldown > 0]);

  // Surface SSO callback errors (redirected back as /login?sso_error=...).
  const [ssoError, setSsoError] = useState<string | null>(null);
  useEffect(() => {
    const code = searchParams.get("sso_error");
    if (code) {
      setSsoError(SSO_ERROR_MESSAGES[code] ?? SSO_ERROR_MESSAGES.sso_failed);
      // Clean the URL so a refresh doesn't re-show the error.
      const next = new URLSearchParams(searchParams);
      next.delete("sso_error");
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (loading) return;
    if (userType === "user") {
      // Honour per-user default_landing (Step 22 profile page).
      const landing = (user as { default_landing?: string } | null | undefined)?.default_landing ?? "tasks";
      navigate(`/app/${landing}`, { replace: true });
    }
    else if (userType === "admin") navigate("/superadmin", { replace: true });
  }, [loading, userType, navigate, user]);

  // Pre-auth theming: when the user types an organisation slug, fetch its
  // public branding and apply the brand theme + banner so the login splash
  // reflects the tenant's identity before sign-in.
  const [tenantBrand, setTenantBrand] = useState<{
    display_name: string;
    tagline: string | null;
    sso_enabled: boolean;
    sso_enforced: boolean;
  } | null>(null);
  const slugValue = form.watch("tenantSlug") ?? "";
  useEffect(() => {
    const slug = slugValue.trim().toLowerCase();
    if (slug.length < 2) { setTenantBrand(null); clearTenantTheme(); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/tenants/by-slug/${encodeURIComponent(slug)}/branding`);
        if (!res.ok || cancelled) {
          if (!cancelled) { setTenantBrand(null); clearTenantTheme(); }
          return;
        }
        const b = await res.json();
        if (b?.display_name) {
          applyTenantTheme(b?.primary_color, b?.secondary_color);
          setTenantBrand({
            display_name: b.display_name,
            tagline: b.tagline ?? null,
            sso_enabled: b.sso_enabled === true,
            sso_enforced: b.sso_enforced === true,
          });
        } else {
          setTenantBrand(null);
          clearTenantTheme();
        }
      } catch {
        // ignore - fall back to the platform theme
        if (!cancelled) { setTenantBrand(null); clearTenantTheme(); }
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
  }, [slugValue]);

  // Shared post-login handling for both password and OTP sign-in.
  const finishLogin = async (data: { user?: { default_landing?: string } }, remember: boolean, email: string) => {
    if (remember) localStorage.setItem(REMEMBERED_EMAIL_KEY, email);
    else localStorage.removeItem(REMEMBERED_EMAIL_KEY);
    // Drop any cached query data from a previous session so every widget
    // (Insights, documents, tasks…) refetches fresh data for this login.
    queryClient.clear();
    await refresh();
    const landing = data?.user?.default_landing ?? "tasks";
    navigate(`/app/${landing}`, { replace: true });
  };

  const requestOtp = async () => {
    setServerError(null);
    const email = form.getValues("email").trim().toLowerCase();
    if (!/.+@.+\..+/.test(email)) {
      setServerError("Enter a valid email address first.");
      return;
    }
    setOtpBusy(true);
    try {
      const res = await fetch("/api/auth/otp/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, tenantSlug: form.getValues("tenantSlug")?.trim() || undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.error === "tenant_ambiguous") {
          setShowSlugField(true);
          setServerError("Your email exists in more than one organisation. Please enter your organisation slug.");
          return;
        }
        setServerError("Could not send the code. Please try again.");
        return;
      }
      setOtpStep("code");
      setOtpCode("");
      setResendCooldown(60);
    } catch {
      setServerError("Network error. Please try again.");
    } finally {
      setOtpBusy(false);
    }
  };

  const verifyOtp = async (code = otpCode) => {
    setServerError(null);
    const email = form.getValues("email").trim().toLowerCase();
    setOtpBusy(true);
    try {
      const res = await fetch("/api/auth/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          email,
          code: code.trim(),
          tenantSlug: form.getValues("tenantSlug")?.trim() || undefined,
          remember: form.getValues("remember") === true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setServerError(
          data.error === "invalid_code"
            ? "Invalid or expired code. Please try again or request a new code."
            : "Sign-in failed. Please try again.",
        );
        return;
      }
      await finishLogin(data, form.getValues("remember") === true, email);
    } catch {
      setServerError("Network error. Please try again.");
    } finally {
      setOtpBusy(false);
    }
  };

  const onSubmit = async (values: LoginForm) => {
    setServerError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(values),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.error === "tenant_ambiguous") {
          setShowSlugField(true);
          setServerError(
            "Your email exists in more than one organisation. Please enter your organisation slug.",
          );
          return;
        }
        if (data.error === "sso_enforced") {
          // Surface the tenant's SSO button by filling the slug (which also
          // triggers the pre-auth branding fetch).
          if (typeof data.tenantSlug === "string" && data.tenantSlug) {
            setShowSlugField(true);
            form.setValue("tenantSlug", data.tenantSlug);
          }
          setServerError("Your organisation requires Single Sign-On. Use the SSO button to sign in.");
          return;
        }
        setServerError(
          data.error === "invalid_credentials"
            ? "Invalid email or password."
            : "Login failed. Please try again.",
        );
        return;
      }
      if (data.mfa_required) {
        applyMfaChallenge(data as MfaChallenge);
        return;
      }
      await finishLogin(data, values.remember === true, values.email.trim().toLowerCase());
    } catch {
      setServerError("Network error. Please try again.");
    }
  };

  const sendMfaEmail = async () => {
    setServerError(null);
    setMfaBusy(true);
    try {
      const res = await fetch("/api/auth/mfa/email/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: "{}",
      });
      if (!res.ok) {
        setServerError("Could not send the code. Please try again.");
        return;
      }
      setEmailSent(true);
      setResendCooldown(60);
    } catch {
      setServerError("Network error. Please try again.");
    } finally {
      setMfaBusy(false);
    }
  };

  const startTotpSetup = async () => {
    setServerError(null);
    setMfaBusy(true);
    try {
      const res = await fetch("/api/auth/mfa/totp/setup", {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) {
        setServerError("Could not start authenticator setup.");
        return;
      }
      setTotpSetup({ secret: data.secret, otpauth_url: data.otpauth_url });
    } catch {
      setServerError("Network error. Please try again.");
    } finally {
      setMfaBusy(false);
    }
  };

  useEffect(() => {
    if (!mfa?.setup_required || mfaMethod !== "totp" || totpSetup || mfaBusy) return;
    void startTotpSetup();
  }, [mfa?.setup_required, mfaMethod, totpSetup, mfaBusy]);

  const verifyMfa = async (code = mfaCode) => {
    if (!mfaMethod || mfaBusyRef.current) return;
    const trimmed = code.trim();
    if (!trimmed) return;
    mfaBusyRef.current = true;
    setServerError(null);
    setMfaBusy(true);
    try {
      const res = await fetch("/api/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ method: mfaMethod, code: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) {
        setServerError(
          data.error === "invalid_code"
            ? mfaMethod === "security_text"
              ? "That secret text did not match. Please try again."
              : "Invalid or expired code. Please try again."
            : "Verification failed. Please try again.",
        );
        return;
      }
      await finishLogin(data, form.getValues("remember") === true, form.getValues("email").trim().toLowerCase());
    } catch {
      setServerError("Network error. Please try again.");
    } finally {
      mfaBusyRef.current = false;
      setMfaBusy(false);
    }
  };

  const onMfaDigitCode = (raw: string) => {
    const v = raw.replace(/\D/g, "").slice(0, 6);
    setMfaCode(v);
    if (v.length === 6) void verifyMfa(v);
  };

  const lastSecretTried = useRef("");
  useEffect(() => {
    if (mfaMethod !== "security_text") {
      lastSecretTried.current = "";
      return;
    }
    const v = mfaCode.trim();
    if (v.length < 8 || v === lastSecretTried.current || mfaBusyRef.current) return;
    const t = window.setTimeout(() => {
      lastSecretTried.current = v;
      void verifyMfa(v);
    }, 700);
    return () => window.clearTimeout(t);
  }, [mfaCode, mfaMethod]);

  

  return (
    <div className="min-h-screen flex items-start justify-center bg-background px-4 py-8 sm:py-12 overflow-x-hidden">
      <div
        className={`w-full transition-[max-width] duration-300 ease-out ${
          mfa ? "max-w-lg" : "max-w-sm"
        }`}
      >
        <div className="flex flex-col items-center gap-2 mb-6">
          <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-12 w-12 object-contain" />
          {tenantBrand ? (
            <>
              <h1
                data-testid="text-tenant-banner"
                className="text-xl font-bold tracking-tight text-foreground text-center"
              >
                {tenantBrand.display_name}
              </h1>
              {tenantBrand.tagline && (
                <p className="text-xs text-muted-foreground tracking-wide uppercase text-center">
                  {tenantBrand.tagline}
                </p>
              )}
            </>
          ) : (
            <>
              <h1 className="text-xl font-bold tracking-tight text-foreground">Sciagen CMS</h1>
              <p className="text-xs text-muted-foreground tracking-widest uppercase">{t("auth.productSubtitle")}</p>
            </>
          )}
          <AppVersionLabel className="mt-1 opacity-80" withLabel tenantSlug={tenantBrand ? slugValue : undefined} />
          {/* Roadmap #68 — the switcher has to be reachable BEFORE sign-in.
              A user who cannot read English cannot be asked to sign in first
              and change the language afterwards. There is no session here, so
              the choice is kept in localStorage until there is one; see
              i18n/index.ts and LanguageSwitcher's `userType` check. */}
          <LanguageSwitcher className="mt-2" />
        </div>

        <div className="rounded-lg border border-border bg-card p-5 sm:p-6 shadow-sm">
          {mfa ? (
            <div className="space-y-4" data-testid="mfa-panel">
              <div className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-primary" />
                <h2 className="text-sm font-semibold text-foreground">
                  {mfa.setup_required ? "Set up a sign-in method" : "Verify it's you"}
                </h2>
              </div>
              <p className="text-xs text-muted-foreground">
                {mfa.setup_required
                  ? "Choose one method to finish signing in. You can add others later from your profile."
                  : mfa.reason === "login_count"
                    ? "You've reached your sign-in limit for today. Complete a second factor to continue."
                    : "This network isn't recognised. Complete a second factor to continue."}
              </p>
              {(mfa.email || mfaAccountEmail) && (
                <p className="text-xs text-muted-foreground" data-testid="text-mfa-account">
                  Signing in as <MfaAccountEmail email={mfaAccountEmail} />
                </p>
              )}

              {mfa.methods.length > 1 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">Method</p>
                  <div className="grid grid-cols-1 min-[420px]:grid-cols-3 gap-2">
                    {mfa.methods.map((m) => (
                      <button
                        key={m}
                        type="button"
                        data-testid={`mfa-pick-${m}`}
                        onClick={() => {
                          setMfaMethod(m);
                          setMfaCode("");
                          setServerError(null);
                        }}
                        className={`w-full rounded-md border px-2.5 py-2.5 text-xs font-medium transition-colors duration-200 ${
                          mfaMethod === m
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border text-muted-foreground hover:text-foreground hover:border-foreground/20"
                        }`}
                      >
                        {MFA_LABELS[m]}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <AnimateHeight activeKey={mfaMethod}>
                {mfaMethod === "email_otp" && (
                  <div className="space-y-2 pb-0.5">
                    <div className="flex items-start gap-2 text-xs text-muted-foreground">
                      <Mail className="h-3.5 w-3.5 text-primary shrink-0 mt-0.5" />
                      <span>
                        {emailSent ? (
                          <>
                            We emailed a 6-digit code to <MfaAccountEmail email={mfaAccountEmail} />
                          </>
                        ) : (
                          <>
                            We&apos;ll send a 6-digit code to <MfaAccountEmail email={mfaAccountEmail} />
                          </>
                        )}
                      </span>
                    </div>
                    {emailSent && (
                      <Input
                        data-testid="input-mfa-email-code"
                        inputMode="numeric"
                        maxLength={6}
                        placeholder="123456"
                        autoComplete="one-time-code"
                        className="text-center text-lg tracking-[0.5em]"
                        value={mfaCode}
                        onChange={(e) => onMfaDigitCode(e.target.value)}
                        disabled={mfaBusy}
                      />
                    )}
                    {emailSent && (
                      resendCooldown > 0 ? (
                        <p data-testid="text-mfa-resend-countdown" className="text-xs text-muted-foreground">
                          {t("auth.otpResendCountdown", { seconds: resendCooldown })}
                        </p>
                      ) : (
                        <button
                          type="button"
                          data-testid="button-mfa-resend-email"
                          className="text-xs text-primary hover:underline disabled:opacity-50"
                          onClick={() => void sendMfaEmail()}
                          disabled={mfaBusy}
                        >
                          {t("auth.otpResend")}
                        </button>
                      )
                    )}
                  </div>
                )}

                {mfaMethod === "totp" && (
                  <div className="space-y-2 pb-0.5">
                    <div className="flex items-start gap-2 text-xs text-muted-foreground">
                      <Smartphone className="h-3.5 w-3.5 text-primary shrink-0 mt-0.5" />
                      <span>
                        {mfa.setup_required ? (
                          <>
                            Scan the QR code in your authenticator app for{" "}
                            <MfaAccountEmail email={mfaAccountEmail} />, then enter the current code.
                          </>
                        ) : (
                          <>
                            Enter the 6-digit code from the authenticator app registered to{" "}
                            <MfaAccountEmail email={mfaAccountEmail} />.
                          </>
                        )}
                      </span>
                    </div>
                    {mfa.setup_required && totpSetup ? (
                      <TotpQr
                        otpauthUrl={totpSetup.otpauth_url}
                        secret={totpSetup.secret}
                        accountEmail={mfaAccountEmail}
                      >
                        <Input
                          data-testid="input-mfa-totp-code"
                          inputMode="numeric"
                          maxLength={6}
                          placeholder="123456"
                          autoComplete="one-time-code"
                          className="text-center text-lg tracking-[0.5em]"
                          value={mfaCode}
                          onChange={(e) => onMfaDigitCode(e.target.value)}
                          disabled={mfaBusy}
                        />
                      </TotpQr>
                    ) : mfa.setup_required ? (
                      <div className="rounded-md border bg-muted/40 p-3 grid grid-cols-1 sm:grid-cols-[9.5rem_1fr] gap-3 sm:gap-4">
                        <div className="h-36 w-36 sm:h-[9.5rem] sm:w-[9.5rem] rounded-sm bg-white animate-pulse mx-auto sm:mx-0" />
                        <div className="space-y-2">
                          <div className="h-3 w-4/5 rounded bg-muted animate-pulse" />
                          <div className="h-8 rounded bg-muted animate-pulse" />
                          <div className="h-10 rounded bg-muted animate-pulse" />
                        </div>
                      </div>
                    ) : (
                      <Input
                        data-testid="input-mfa-totp-code"
                        inputMode="numeric"
                        maxLength={6}
                        placeholder="123456"
                        autoComplete="one-time-code"
                        className="text-center text-lg tracking-[0.5em]"
                        value={mfaCode}
                        onChange={(e) => onMfaDigitCode(e.target.value)}
                        disabled={mfaBusy}
                      />
                    )}
                  </div>
                )}

                {mfaMethod === "security_text" && (
                  <div className="space-y-2 pb-0.5">
                    <p className="text-xs text-muted-foreground">
                      {mfa.setup_required ? (
                        <>
                          Create a secret phrase for <MfaAccountEmail email={mfaAccountEmail} />{" "}
                          (at least 8 characters). You&apos;ll need it when signing in from a new
                          network.
                        </>
                      ) : (
                        <>
                          Enter the secret phrase you set for <MfaAccountEmail email={mfaAccountEmail} />.
                        </>
                      )}
                    </p>
                    <Input
                      data-testid="input-mfa-secret-text"
                      type="password"
                      autoComplete="off"
                      value={mfaCode}
                      onChange={(e) => setMfaCode(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && mfaCode.trim().length >= 8) {
                          e.preventDefault();
                          lastSecretTried.current = mfaCode.trim();
                          void verifyMfa(mfaCode);
                        }
                      }}
                      disabled={mfaBusy}
                      placeholder={mfa.setup_required ? "Your secret phrase" : "Secret phrase"}
                    />
                  </div>
                )}
              </AnimateHeight>

              {serverError && (
                <p data-testid="text-login-error" className="text-xs text-destructive">
                  {serverError}
                </p>
              )}

              {mfaMethod === "email_otp" && !emailSent ? (
                <Button
                  data-testid="button-mfa-continue"
                  type="button"
                  className="w-full"
                  disabled={mfaBusy}
                  onClick={() => void sendMfaEmail()}
                >
                  {mfaBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Email me a code"}
                </Button>
              ) : mfaBusy ? (
                <Button data-testid="button-mfa-continue" type="button" className="w-full" disabled>
                  <Loader2 className="h-4 w-4 animate-spin" />
                </Button>
              ) : mfaMethod === "security_text" ? (
                <Button
                  data-testid="button-mfa-continue"
                  type="button"
                  className="w-full"
                  disabled={mfaCode.trim().length < 8}
                  onClick={() => {
                    lastSecretTried.current = mfaCode.trim();
                    void verifyMfa();
                  }}
                >
                  Verify & Sign In
                </Button>
              ) : (
                <p className="text-center text-[11px] text-muted-foreground">
                  Sign-in starts automatically when the 6-digit code is complete.
                </p>
              )}

              {mfa.methods.length > 1 && (
                <p className="text-center text-[11px] text-muted-foreground">
                  Can't use this method? Pick another option above.
                </p>
              )}

              <MfaPolicyChallengeNotice
                href={mfaPrivacyHref({
                  tenantSlug: searchParams.get("tenant") || form.getValues("tenantSlug") || null,
                  returnToMfa: true,
                })}
              />

              <button
                type="button"
                className="w-full text-center text-xs text-primary hover:underline"
                onClick={() => {
                  setMfa(null);
                  setMfaMethod(null);
                  setMfaCode("");
                  setServerError(null);
                }}
              >
                {t("auth.backToPassword")}
              </button>
            </div>
          ) : (
          <>
          <h2 className="text-sm font-semibold text-foreground mb-5">{t("auth.signIn")}</h2>
          {tenantBrand?.sso_enforced && (
            <p className="text-xs text-muted-foreground mb-5 -mt-4">
              {t("auth.ssoEnforced")}
            </p>
          )}

          {ssoError && (
            <div
              data-testid="text-sso-error"
              className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {ssoError}
            </div>
          )}

          {tenantBrand?.sso_enabled && (
            <div className="mb-4 space-y-3">
              <Button
                data-testid="button-sso-login"
                type="button"
                variant={tenantBrand.sso_enforced ? "default" : "outline"}
                className="w-full gap-2"
                onClick={() => {
                  window.location.href = `/api/auth/sso/start?tenant=${encodeURIComponent(
                    slugValue.trim().toLowerCase(),
                  )}`;
                }}
              >
                <KeyRound className="h-4 w-4" />
                Sign in with SSO
              </Button>
              {!tenantBrand.sso_enforced && (
                <div className="flex items-center gap-3">
                  <div className="h-px flex-1 bg-border" />
                  <span className="text-[11px] uppercase tracking-wide text-muted-foreground">or</span>
                  <div className="h-px flex-1 bg-border" />
                </div>
              )}
            </div>
          )}

          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              {showSlugField && (
                <FormField
                  control={form.control}
                  name="tenantSlug"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-xs">{t("auth.organisationSlug")}</FormLabel>
                      <FormControl>
                        <Input
                          data-testid="input-tenant-slug"
                          placeholder={t("auth.organisationSlugPlaceholder")}
                          autoCapitalize="none"
                          {...field}
                        />
                      </FormControl>
                      <FormMessage className="text-xs" />
                    </FormItem>
                  )}
                />
              )}
              {!tenantBrand?.sso_enforced && (<>
              <FormField
                control={form.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-xs">{t("auth.email")}</FormLabel>
                    <FormControl>
                      <Input
                        data-testid="input-email"
                        type="email"
                        placeholder={t("auth.emailPlaceholder")}
                        autoComplete="email"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage className="text-xs" />
                  </FormItem>
                )}
              />

              {mode === "password" && (
                <FormField
                  control={form.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex items-center justify-between">
                        <FormLabel className="text-xs">{t("auth.password")}</FormLabel>
                        <Link
                          to="/forgot-password"
                          data-testid="link-forgot-password"
                          className="text-xs text-primary hover:underline"
                        >
                          {t("auth.forgotPassword")}
                        </Link>
                      </div>
                      <FormControl>
                        <div className="relative flex-1">
                          <Input
                            data-testid="input-password"
                            type={showPw ? "text" : "password"}
                            autoComplete="current-password"
                            {...field}
                          />
                          <button type="button" onClick={() => setShowPw(!showPw)}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground">
                            {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          </button>
                        </div> 
                      </FormControl>
                      <FormMessage className="text-xs" />
                    </FormItem>
                  )}
                />
              )}

              {mode === "otp" && otpStep === "code" && (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <MailCheck className="h-3.5 w-3.5 text-primary" />
                    {t("auth.otpSent", { email: form.getValues("email") })}
                  </div>
                  <Input
                    data-testid="input-otp-code"
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="123456"
                    autoComplete="one-time-code"
                    className="text-center text-lg tracking-[0.5em]"
                    value={otpCode}
                    onChange={(e) => {
                      const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                      setOtpCode(v);
                      if (v.length === 6) void verifyOtp(v);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (otpCode.length === 6) void verifyOtp(otpCode);
                      }
                    }}
                  />
                  {resendCooldown > 0 ? (
                    <p data-testid="text-resend-countdown" className="text-xs text-muted-foreground">
                      {t("auth.otpResendCountdown", { seconds: resendCooldown })}
                    </p>
                  ) : (
                    <button
                      type="button"
                      data-testid="button-resend-otp"
                      className="text-xs text-primary hover:underline disabled:opacity-50"
                      onClick={() => void requestOtp()}
                      disabled={otpBusy}
                    >
                      {t("auth.otpResend")}
                    </button>
                  )}
                </div>
              )}

              <FormField
                control={form.control}
                name="remember"
                render={({ field }) => (
                  <FormItem className="flex flex-row items-center gap-2 space-y-0">
                    <FormControl>
                      <Checkbox
                        data-testid="checkbox-remember-me"
                        checked={field.value === true}
                        onCheckedChange={(v) => field.onChange(v === true)}
                      />
                    </FormControl>
                    <FormLabel className="text-xs font-normal cursor-pointer">
                      {t("auth.rememberMe")}
                    </FormLabel>
                  </FormItem>
                )}
              />

              {serverError && (
                <p data-testid="text-login-error" className="text-xs text-destructive">
                  {serverError}
                </p>
              )}

              {mode === "password" ? (
                <Button
                  data-testid="button-login"
                  type="submit"
                  className="w-full"
                  disabled={form.formState.isSubmitting}
                >
                  {form.formState.isSubmitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    t("auth.signIn")
                  )}
                </Button>
              ) : (
                <Button
                  data-testid="button-otp-action"
                  type="button"
                  className="w-full"
                  disabled={otpBusy || (otpStep === "code" && otpCode.length !== 6)}
                  onClick={() => void (otpStep === "email" ? requestOtp() : verifyOtp())}
                >
                  {otpBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : otpStep === "email" ? (
                    t("auth.otpRequest")
                  ) : (
                    t("auth.otpVerify")
                  )}
                </Button>
              )}

              <button
                type="button"
                data-testid="button-toggle-otp-mode"
                className="w-full text-center text-xs text-primary hover:underline"
                onClick={() => {
                  setServerError(null);
                  setOtpStep("email");
                  setOtpCode("");
                  setMode((m) => (m === "password" ? "otp" : "password"));
                }}
              >
                {mode === "password"
                  ? t("auth.switchToOtp")
                  : t("auth.switchToPassword")}
              </button>
              </>)}
            </form>
          </Form>
          </>
          )}
        </div>

        {/* Product attribution - suppressed once a tenant is identified so the
            login splash shows only the tenant's own branding. */}
        {!tenantBrand && (
          <div className="mt-8 pt-4 border-t border-border/60 flex items-center justify-center gap-2 opacity-70">
            <img src={PRODUCT_OWNER.logo_url} alt={PRODUCT_OWNER.name} className="h-4 w-auto" />
            <span className="text-[11px] text-muted-foreground">
              {PRODUCT.name} <span className="opacity-70">by</span> <span className="font-medium text-foreground/80">{PRODUCT_OWNER.name}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
