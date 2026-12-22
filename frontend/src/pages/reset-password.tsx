import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Loader2, CheckCircle2, EyeOff, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export default function ResetPassword() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPw, setShowPw] = useState(false);
  const [showCPw, setShowCPw] = useState(false);

  const submit = async () => {
    setError(null);
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if(!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/.test(password)){
      setError("Password must be at least 8 characters with uppercase, lowercase, number and special character."); 
      return;
    };
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(
          data.error === "invalid_or_expired_token"
            ? "This reset link is invalid or has expired. Please request a new one."
            : data.error === "password_too_short"
              ? "Password must be at least 8 characters."
              : "Something went wrong. Please try again.",
        );
        return;
      }
      setDone(true);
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
          {done ? (
            <div className="flex flex-col items-center gap-3 py-4 text-center">
              <CheckCircle2 className="h-8 w-8 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">Password updated</h2>
              <p className="text-xs text-muted-foreground">
                Your password has been changed. You can now sign in with your new password.
              </p>
              <Button asChild className="mt-2 w-full" data-testid="button-go-login">
                <Link to="/login">Go to Sign In</Link>
              </Button>
            </div>
          ) : !token ? (
            <div className="py-4 text-center">
              <p className="text-xs text-muted-foreground">
                This reset link is missing its token. Please use the link from your email, or{" "}
                <Link to="/forgot-password" className="text-primary hover:underline">
                  request a new one
                </Link>
                .
              </p>
            </div>
          ) : (
            <>
              <h2 className="text-sm font-semibold text-foreground mb-1">Choose a new password</h2>
              <p className="text-xs text-muted-foreground mb-5">Minimum 8 characters.</p>
              <div className="space-y-4">
                <div className="space-y-1.5 relative flex-1">
                  <label className="text-xs font-medium text-foreground">New password</label>
                  <Input
                    data-testid="input-new-password"
                    type={showPw ? "text" : "password"}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button type="button" onClick={() => setShowPw(!showPw)}
                    className="absolute right-2 top-1_8 -translate-y text-muted-foreground">
                    {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <div className="space-y-1.5 relative flex-1">
                  <label className="text-xs font-medium text-foreground">Confirm new password</label>
                  <Input
                    data-testid="input-confirm-password"
                    type={showCPw ? "text" : "password"}
                    autoComplete="new-password"
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
                  />
                  <button type="button" onClick={() => setShowCPw(!showCPw)}
                    className="absolute right-2 top-1_8 -translate-y text-muted-foreground">
                    {showCPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                {error && (
                  <p data-testid="text-error" className="text-xs text-destructive">{error}</p>
                )}
                <Button
                  data-testid="button-reset-password"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void submit()}
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Reset Password"}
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
