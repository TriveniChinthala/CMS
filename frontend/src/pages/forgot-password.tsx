import { useState } from "react";
import { Link } from "react-router-dom";
import { Loader2, MailCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [tenantSlug, setTenantSlug] = useState("");
  const [showSlug, setShowSlug] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (!/.+@.+\..+/.test(email.trim())) {
      setError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          tenantSlug: tenantSlug.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.error === "tenant_ambiguous") {
          setShowSlug(true);
          setError("Your email exists in more than one organisation. Please enter your organisation slug.");
          return;
        }
        setError("Something went wrong. Please try again.");
        return;
      }
      setSent(true);
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center gap-2 mb-8">
          <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-12 w-12 object-contain" />
          <h1 className="text-xl font-bold tracking-tight text-foreground">Sciagen CMS</h1>
        </div>

        <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
          {sent ? (
            <div className="flex flex-col items-center gap-3 py-4 text-center">
              <MailCheck className="h-8 w-8 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">Check your email</h2>
              <p className="text-xs text-muted-foreground">
                If an account exists for <span className="font-medium">{email.trim()}</span>, we've
                sent a password reset link. The link expires in 60 minutes.
              </p>
            </div>
          ) : (
            <>
              <h2 className="text-sm font-semibold text-foreground mb-1">Forgot your password?</h2>
              <p className="text-xs text-muted-foreground mb-5">
                Enter your email and we'll send you a reset link.
              </p>
              <div className="space-y-4">
                {showSlug && (
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">Organisation Slug</label>
                    <Input
                      data-testid="input-tenant-slug"
                      placeholder="e.g. hetero"
                      autoCapitalize="none"
                      value={tenantSlug}
                      onChange={(e) => setTenantSlug(e.target.value)}
                    />
                  </div>
                )}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">Email</label>
                  <Input
                    data-testid="input-email"
                    type="email"
                    placeholder="you@example.com"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
                  />
                </div>
                {error && (
                  <p data-testid="text-error" className="text-xs text-destructive">{error}</p>
                )}
                <Button
                  data-testid="button-send-reset"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void submit()}
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Send Reset Link"}
                </Button>
              </div>
            </>
          )}
        </div>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          <Link to="/login" className="text-primary hover:underline" data-testid="link-back-to-login">
            Back to sign in
          </Link>
        </p>
      </div>
    </div>
  );
}
