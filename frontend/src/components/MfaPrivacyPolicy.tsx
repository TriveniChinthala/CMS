import { Link, useSearchParams } from "react-router-dom";
import {
  Shield,
  Lock,
  Mail,
  Smartphone,
  KeyRound,
  Eye,
  Scale,
  BookOpen,
  AlertTriangle,
  CheckCircle2,
  UserRound,
  ChevronLeft,
} from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { PRODUCT, PRODUCT_OWNER } from "@/lib/brand";

export const MFA_PRIVACY_PATH = "/mfa-privacy";
export const MFA_PRIVACY_ADMIN_PATH = "/app/admin/security/policy";
export const MFA_PRIVACY_EFFECTIVE = "13 August 2026";

export type MfaPolicyAudience = "users" | "administrators";

function Callout({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/40 px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 text-primary shrink-0">{icon}</div>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          <div className="text-sm text-muted-foreground mt-1 space-y-2 leading-relaxed">{children}</div>
        </div>
      </div>
    </div>
  );
}

function Section({
  id,
  kicker,
  title,
  children,
}: {
  id: string;
  kicker?: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-24 space-y-3">
      {kicker && (
        <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">{kicker}</p>
      )}
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      <div className="text-sm text-muted-foreground space-y-3 leading-relaxed">{children}</div>
    </section>
  );
}

function UserPolicy() {
  return (
    <div className="space-y-8">
      <Callout icon={<Scale className="h-4 w-4" />} title="Your authority and obligation">
        <p>
          Your organisation’s administrators set the login policy for {PRODUCT.name}. When that
          policy requires a second factor, you must complete it before a session is created. Signing
          in confirms that you will protect your password, one-time codes, authenticator app, and
          secret phrase, and that you will not share them with anyone.
        </p>
      </Callout>

      <Section id="why" kicker="Purpose" title="Why multi-factor authentication is used">
        <p>
          {PRODUCT.name} holds promotional content, claims, workflows, and other regulated records.
          A stolen or guessed password is not enough to take over an account if a second factor is
          required. MFA reduces account takeover, unauthorised access from unknown networks, and
          the risk of changes being made in someone else’s name.
        </p>
        <p>
          A correct password alone does not grant access when MFA is required. The application
          holds only a pending sign-in until the second factor succeeds.
        </p>
      </Section>

      <Section id="how-sign-in" kicker="How it works" title="What happens when you sign in">
        <ol className="list-decimal pl-5 space-y-2">
          <li>You enter your email and password (or complete Single Sign-On, if your organisation uses it).</li>
          <li>
            The system compares your current network address with the trusted networks saved on
            your account.
          </li>
          <li>
            A recognised trusted network can skip MFA, unless a daily sign-in limit or a policy
            change requires a second factor.
          </li>
          <li>
            An unknown network, a first-time setup, or a required extra check asks you to complete
            one allowed method.
          </li>
          <li>Only after that check succeeds is your session created and your network recorded as trusted.</li>
        </ol>
      </Section>

      <Section id="methods" kicker="Methods" title="Second-factor methods you may be asked to use">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-md border border-border p-3 space-y-1.5">
            <Mail className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">Email code</p>
            <p className="text-xs text-muted-foreground">
              A 6-digit code is sent to your registered email. It is short-lived and single-use.
            </p>
          </div>
          <div className="rounded-md border border-border p-3 space-y-1.5">
            <Smartphone className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">Authenticator app</p>
            <p className="text-xs text-muted-foreground">
              You scan a QR code once (or enter a setup key). Later sign-ins use the current 6-digit
              code from Google Authenticator, Microsoft Authenticator, or a similar app.
            </p>
          </div>
          <div className="rounded-md border border-border p-3 space-y-1.5">
            <KeyRound className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">Secret text</p>
            <p className="text-xs text-muted-foreground">
              A phrase you choose (at least 8 characters). You type it when challenged. Store it
              privately; it cannot be recovered in plain form.
            </p>
          </div>
        </div>
        <p>
          Your administrator decides which methods are allowed. If only one method is enabled, you
          must use that method. If more than one is enabled, you enrol one at first setup and can
          add others later from your profile.
        </p>
      </Section>

      <Section id="privacy" kicker="Privacy" title="What we process for MFA">
        <p>
          MFA processing is limited to protecting your account and enforcing your organisation’s
          login policy. {PRODUCT_OWNER.name} and your organisation process:
        </p>
        <ul className="list-disc pl-5 space-y-1.5">
          <li>
            <span className="text-foreground font-medium">Network addresses</span> used at successful
            MFA-gated sign-in, so returning networks can be recognised. Oldest entries are dropped
            when your account exceeds the administrator’s cap.
          </li>
          <li>
            <span className="text-foreground font-medium">Method enrolment</span> (which factors you
            have set up, and when they were verified).
          </li>
          <li>
            <span className="text-foreground font-medium">Authenticator secrets</span> stored
            encrypted at rest, used only to verify codes.
          </li>
          <li>
            <span className="text-foreground font-medium">Secret text</span> stored as a one-way
            hash. It is not stored in readable form and cannot be shown back to you or an
            administrator.
          </li>
          <li>
            <span className="text-foreground font-medium">Email one-time codes</span> delivered to
            your registered address. Codes expire quickly and are not reused.
          </li>
          <li>
            <span className="text-foreground font-medium">Your daily sign-in skip count</span>{" "}
            (UTC day) when your organisation turns on that optional rule. Each account is counted
            separately.
          </li>
        </ul>
        <p>
          We do not sell this data. We do not use MFA data for marketing. Administrators can reset
          your MFA enrolment if you are locked out; they cannot read your secret phrase or
          authenticator codes.
        </p>
      </Section>

      <Section id="your-duties" kicker="Your duties" title="How you are expected to use MFA">
        <ul className="list-disc pl-5 space-y-1.5">
          <li>Do not share one-time codes, authenticator screens, or your secret phrase.</li>
          <li>Use only your own registered email and authenticator device.</li>
          <li>Enrol promptly when setup is requested. Access is withheld until a method is verified.</li>
          <li>
            From Profile you may add another allowed method and forget trusted networks you no
            longer use.
          </li>
          <li>
            If you lose access to every enrolled method, contact your organisation’s administrator
            to reset MFA. Do not ask colleagues to complete the check for you.
          </li>
        </ul>
      </Section>

      <Section id="user-faq" kicker="Questions" title="Common questions">
        <Accordion type="single" collapsible className="border-t border-border">
          <AccordionItem value="skip">
            <AccordionTrigger>Why did I skip MFA this time?</AccordionTrigger>
            <AccordionContent className="text-muted-foreground">
              Your current network is already trusted, and no extra rule (such as a daily sign-in
              limit or a change in allowed methods) required a second factor.
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="asked">
            <AccordionTrigger>Why am I being asked for a code on a familiar device?</AccordionTrigger>
            <AccordionContent className="text-muted-foreground">
              The network may have changed (VPN, office vs home, mobile hotspot), you may have
              reached your own sign-in limit for today, or your administrator may have changed
              allowed methods so you need to enrol again.
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="authority">
            <AccordionTrigger>Who decides that I must use MFA?</AccordionTrigger>
            <AccordionContent className="text-muted-foreground">
              Your organisation’s administrators, on Login Security. {PRODUCT.name} applies that
              policy at sign-in. Completing MFA is a condition of access when the policy requires
              it.
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </Section>
    </div>
  );
}

function AdminPolicy() {
  return (
    <div className="space-y-8">
      <Callout icon={<BookOpen className="h-4 w-4" />} title="Administrator notes">
        <p>
          Login Security is the control plane for tenant MFA. Users do not choose the policy; they
          follow it. Turn MFA on only after you understand the methods, trusted-network behaviour,
          and the privacy of the data you will collect.
        </p>
      </Callout>

      <Section id="admin-why" kicker="Why enable it" title="Why this organisation should use MFA">
        <p>
          Password-only access is insufficient for a system that stores promotional materials,
          approval history, and user identities. MFA stops a leaked password from becoming a live
          session, especially from a new network. It is the standard control for production access
          to regulated content systems.
        </p>
        <ul className="list-disc pl-5 space-y-1.5">
          <li>Unknown networks must prove a second factor after a correct password.</li>
          <li>Known networks reduce friction without removing MFA from the policy.</li>
          <li>Optional daily limits catch credential stuffing even from a trusted network.</li>
        </ul>
      </Section>

      <Section id="admin-how" kicker="How to configure" title="How to use Login Security">
        <ol className="list-decimal pl-5 space-y-2">
          <li>
            Confirm your own password to open Login Security. Settings are not shown until that
            check succeeds.
          </li>
          <li>
            Enable MFA, then turn on at least one method. MFA cannot be saved on with zero methods.
          </li>
          <li>
            <span className="text-foreground font-medium">One method:</span> every user must use
            that option. There is no alternate path. Prefer authenticator app for strongest
            protection, or email OTP if users cannot install an app.
          </li>
          <li>
            <span className="text-foreground font-medium">Two or more methods:</span> users enrol
            any one at first setup and can use “Try another way” later if they enrolled more than
            one.
          </li>
          <li>
            Set the trusted-network cap. When a user exceeds it, the oldest network is dropped.
          </li>
          <li>
            Optionally enable the daily sign-in limit. The number you set is a per-user allowance,
            not a shared organisation total. Each user may skip MFA for their first N known-network
            sign-ins in a UTC day; that same user’s next known-network sign-in that day requires
            MFA. Completing MFA does not use the allowance. This rule requires MFA to be on.
          </li>
          <li>Save. Users are challenged on the next sign-in that the policy requires.</li>
        </ol>
      </Section>

      <Section id="admin-methods" kicker="Choosing methods" title="When to enable each method">
        <ul className="list-disc pl-5 space-y-2">
          <li>
            <span className="text-foreground font-medium">Email OTP</span> — simplest to enrol.
            Depends on mailbox security. Suitable as a default or fallback.
          </li>
          <li>
            <span className="text-foreground font-medium">Authenticator app</span> — strongest
            common option. Codes are generated on the user’s device; no email delay. Show QR plus
            manual key at setup.
          </li>
          <li>
            <span className="text-foreground font-medium">Secret text</span> — a user-chosen phrase.
            Useful where apps and email OTP are both impractical. Users must remember it; it cannot
            be retrieved in plain text.
          </li>
        </ul>
        <Callout icon={<AlertTriangle className="h-4 w-4" />} title="Policy changes">
          <p>
            If you disable a method that users already enrolled, accounts whose remaining methods
            no longer overlap the allowed set are sent through setup again — including on a trusted
            network. Plan method changes and tell users before you save.
          </p>
        </Callout>
      </Section>

      <Section id="admin-ops" kicker="Operations" title="Lockouts, resets, and trusted networks">
        <ul className="list-disc pl-5 space-y-1.5">
          <li>
            Reset MFA from Users when someone loses every factor. That clears enrolment so they
            set up again at the next required sign-in.
          </li>
          <li>
            Users can forget individual trusted networks from Profile. Resetting MFA does not
            replace that self-service for a still-working account.
          </li>
          <li>
            Loopback and unresolved addresses are never treated as trusted networks, so local or
            proxied development traffic still challenges MFA.
          </li>
        </ul>
      </Section>

      <Section id="admin-privacy" kicker="Privacy duty" title="What you are authorising when MFA is on">
        <p>
          Enabling MFA authorises the application to process network addresses, enrolment records,
          encrypted authenticator secrets, hashed secret text, one-time email codes, and optional
          daily sign-in counts — solely to enforce this policy. You should:
        </p>
        <ul className="list-disc pl-5 space-y-1.5">
          <li>Enable only the methods your organisation will actually support.</li>
          <li>Keep the trusted-network cap no higher than operationally needed.</li>
          <li>Use the daily limit only if you accept extra challenges for frequent sign-ins per user.</li>
          <li>Reset MFA on request through the Users page rather than sharing codes.</li>
        </ul>
        <p>
          Users are shown this same policy from the sign-in screen so they understand why a second
          factor is required and what is stored.
        </p>
      </Section>

      <Section id="admin-recommend" kicker="Production" title="Recommended production baseline">
        <div className="rounded-md border border-border p-4 space-y-2">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <CheckCircle2 className="h-4 w-4 text-primary" />
            Suggested starting point
          </div>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>MFA on.</li>
            <li>Authenticator app on; email OTP on as fallback (multi-method).</li>
            <li>Secret text off unless you have a defined need.</li>
            <li>Trusted networks cap at 10 or lower.</li>
            <li>Daily sign-in limit off until you have a reason to force extra checks.</li>
          </ul>
        </div>
      </Section>
    </div>
  );
}

export function MfaPrivacyPolicyDocument({
  defaultAudience = "users",
}: {
  defaultAudience?: MfaPolicyAudience;
}) {
  const [params, setParams] = useSearchParams();
  const fromQuery = params.get("for");
  const audience: MfaPolicyAudience =
    fromQuery === "administrators" || fromQuery === "admin"
      ? "administrators"
      : fromQuery === "users"
        ? "users"
        : defaultAudience;

  const setAudience = (next: MfaPolicyAudience) => {
    const nextParams = new URLSearchParams(params);
    nextParams.set("for", next);
    setParams(nextParams, { replace: true });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
            {PRODUCT.name}
          </p>
          <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
            <Shield className="h-5 w-5 text-primary shrink-0" />
            MFA Privacy &amp; Policy
          </h1>
          <p className="text-sm text-muted-foreground max-w-2xl">
            How multi-factor authentication is used in this application, what is processed, and who
            has authority to require it.
          </p>
        </div>
        <p className="text-[11px] text-muted-foreground tabular-nums">
          Effective {MFA_PRIVACY_EFFECTIVE}
        </p>
      </div>

      <Tabs value={audience} onValueChange={(v) => setAudience(v as MfaPolicyAudience)}>
        <TabsList data-testid="tabs-mfa-policy-audience">
          <TabsTrigger value="users" data-testid="tab-mfa-policy-users" className="gap-1.5">
            <UserRound className="h-3.5 w-3.5" />
            For users
          </TabsTrigger>
          <TabsTrigger value="administrators" data-testid="tab-mfa-policy-admin" className="gap-1.5">
            <Lock className="h-3.5 w-3.5" />
            For administrators
          </TabsTrigger>
        </TabsList>
        <TabsContent value="users" className="mt-6">
          <UserPolicy />
        </TabsContent>
        <TabsContent value="administrators" className="mt-6">
          <AdminPolicy />
        </TabsContent>
      </Tabs>

      <p className="text-xs text-muted-foreground border-t border-border pt-4">
        This notice describes MFA in {PRODUCT.name} by {PRODUCT_OWNER.name}. It does not replace
        your organisation’s employment, privacy, or information-security policies. Questions about
        access should go to your organisation’s administrator.
      </p>
    </div>
  );
}

export function MfaPolicyChallengeNotice({ href }: { href: string }) {
  return (
    <p className="text-[11px] text-muted-foreground leading-relaxed text-center">
      This check is required by your organisation’s login policy.{" "}
      <Link to={href} data-testid="link-mfa-privacy-challenge" className="text-primary hover:underline">
        MFA Privacy &amp; Policy
      </Link>
    </p>
  );
}

export function MfaPolicyAdminLink() {
  return (
    <Link
      to={MFA_PRIVACY_ADMIN_PATH}
      data-testid="link-mfa-privacy-admin"
      className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
    >
      <BookOpen className="h-3.5 w-3.5" />
      MFA Privacy &amp; Policy
    </Link>
  );
}

/** Compact security-notes strip for Login Security. */
export function MfaPolicyAdminBanner() {
  return (
    <div className="rounded-lg border border-border bg-card px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
      <div className="flex items-start gap-3 min-w-0">
        <div className="mt-0.5 rounded-md bg-primary/10 p-2 text-primary shrink-0">
          <Eye className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">Security notes for administrators</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            Why MFA is required, how each setting is used, and what personal data this policy
            processes — including trusted networks, codes, and enrolment.
          </p>
        </div>
      </div>
      <Link
        to={MFA_PRIVACY_ADMIN_PATH}
        data-testid="link-mfa-privacy-admin-banner"
        className="inline-flex items-center justify-center rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted shrink-0"
      >
        Read MFA Privacy &amp; Policy
      </Link>
    </div>
  );
}

export function MfaPolicyPublicChrome({ children }: { children: React.ReactNode }) {
  const [params] = useSearchParams();
  const backTo = mfaPrivacyReturnHref(params);
  const fromMfa = params.get("from") === "mfa";

  return (
    <div className="min-h-screen bg-background px-4 py-8 sm:py-12">
      <div className="mx-auto w-full max-w-3xl">
        <div className="flex flex-col items-center gap-2 mb-6">
          <img src="/assets/sciagen-logo.png" alt={PRODUCT.name} className="h-12 w-12 object-contain" />
          <h1 className="text-xl font-bold tracking-tight text-foreground">{PRODUCT.name}</h1>
          <p className="text-xs text-muted-foreground tracking-widest uppercase">{PRODUCT.tagline}</p>
        </div>
        <div className="mb-3">
          <Link
            to={backTo}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            data-testid="link-back-from-mfa-policy"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            {fromMfa ? "Back to verification" : "Back to sign in"}
          </Link>
        </div>
        <div className="rounded-lg border border-border bg-card p-5 sm:p-8 shadow-sm">{children}</div>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs">
          <Link to={backTo} className="text-primary hover:underline" data-testid="link-back-to-login">
            {fromMfa ? "Back to verification" : "Back to sign in"}
          </Link>
          <span className="text-muted-foreground/40">·</span>
          <span className="text-muted-foreground">
            {PRODUCT.name} <span className="opacity-70">by</span> {PRODUCT_OWNER.name}
          </span>
        </div>
      </div>
    </div>
  );
}

/** Public policy URL. `returnToMfa` sends the reader back to the MFA card, not a fresh login. */
export function mfaPrivacyHref(opts?: { tenantSlug?: string | null; returnToMfa?: boolean }) {
  const params = new URLSearchParams();
  const tenant = opts?.tenantSlug?.trim();
  if (tenant) params.set("tenant", tenant);
  if (opts?.returnToMfa) params.set("from", "mfa");
  const q = params.toString();
  return q ? `${MFA_PRIVACY_PATH}?${q}` : MFA_PRIVACY_PATH;
}

/** Safe return path from the public policy page. Only login URLs are allowed. */
export function mfaPrivacyReturnHref(params: URLSearchParams): string {
  const tenant = params.get("tenant")?.trim();
  if (params.get("from") === "mfa") {
    const next = new URLSearchParams();
    next.set("mfa", "1");
    if (tenant) next.set("tenant", tenant);
    return `/login?${next.toString()}`;
  }
  return tenant ? `/login?tenant=${encodeURIComponent(tenant)}` : "/login";
}
