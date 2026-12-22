import { useMemo, useState } from "react";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Shield, KeyRound, Check, X, Loader2, AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";

interface Requirement {
  id: string;
  label: string;
  test: (pw: string) => boolean;
}

const REQUIREMENTS: Requirement[] = [
  { id: "length", label: "At least 12 characters", test: (pw) => pw.length >= 12 },
  { id: "lower", label: "At least one lowercase letter", test: (pw) => /[a-z]/.test(pw) },
  { id: "upper", label: "At least one uppercase letter", test: (pw) => /[A-Z]/.test(pw) },
  { id: "digit", label: "At least one digit", test: (pw) => /\d/.test(pw) },
  { id: "special", label: "At least one special character", test: (pw) => /[^A-Za-z0-9]/.test(pw) },
];

export default function ProfilePage() {
  const { user } = useAuth();
  const [modalOpen, setModalOpen] = useState(false);

  return (
    <div className="max-w-3xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">My Profile</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Your account identity and security settings.
        </p>
      </div>

      <Card className="p-5">
        <h2 className="text-sm font-semibold text-foreground mb-3">Account</h2>
        <dl className="grid grid-cols-3 gap-3 text-sm">
          <dt className="text-muted-foreground">Name</dt>
          <dd className="col-span-2 font-medium text-foreground">{user?.name ?? "-"}</dd>
          <dt className="text-muted-foreground">Email</dt>
          <dd className="col-span-2 font-medium text-foreground">{user?.email ?? "-"}</dd>
          <dt className="text-muted-foreground">Roles</dt>
          <dd className="col-span-2">
            {(user?.roles ?? []).length === 0 ? (
              <span className="text-xs text-muted-foreground">No roles assigned</span>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {(user?.roles ?? []).map((r) => (
                  <span
                    key={r}
                    className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-muted text-foreground"
                  >
                    {r}
                  </span>
                ))}
              </div>
            )}
          </dd>
        </dl>
      </Card>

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
          <Button
            variant="outline"
            size="sm"
            onClick={() => setModalOpen(true)}
            className="gap-2 flex-shrink-0"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Change Password
          </Button>
        </div>
      </Card>

      <ChangePasswordModal open={modalOpen} onOpenChange={setModalOpen} />
    </div>
  );
}

function ChangePasswordModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { toast } = useToast();
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const reqStatuses = useMemo(
    () => REQUIREMENTS.map((r) => ({ ...r, ok: r.test(newPw) })),
    [newPw],
  );
  const allReqsMet = reqStatuses.every((r) => r.ok);
  const confirmMatches = newPw.length > 0 && newPw === confirmPw;
  const notSameAsCurrent = newPw.length > 0 && newPw !== currentPw;
  const canSubmit =
    !submitting &&
    currentPw.length > 0 &&
    allReqsMet &&
    confirmMatches &&
    notSameAsCurrent;

  function reset() {
    setCurrentPw("");
    setNewPw("");
    setConfirmPw("");
    setSubmitting(false);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await apiFetch<void>("/api/me/change-password", {
        method: "POST",
        body: JSON.stringify({
          current_password: currentPw,
          new_password: newPw,
          new_password_confirm: confirmPw,
        }),
      });
      toast({
        title: "Password changed",
        description:
          "You're still signed in on this device; other sessions have been signed out.",
      });
      reset();
      onOpenChange(false);
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (msg.includes("429") || msg.includes("rate_limited")) {
        toast({
          variant: "destructive",
          title: "Too many attempts",
          description: "Please wait an hour and try again.",
        });
      } else {
        toast({
          variant: "destructive",
          title: "Unable to change password",
          description: "Please verify your current password and try a different new password.",
        });
      }
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) reset();
        onOpenChange(v);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-600" />
            Change Password
          </DialogTitle>
          <DialogDescription>
            Enter your current password and choose a new one.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="current-pw" className="text-xs">
              Current password
            </Label>
            <Input
              id="current-pw"
              type="password"
              autoComplete="current-password"
              value={currentPw}
              onChange={(e) => setCurrentPw(e.target.value)}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="new-pw" className="text-xs">
              New password
            </Label>
            <Input
              id="new-pw"
              type="password"
              autoComplete="new-password"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              required
            />
            <ul className="mt-2 space-y-1">
              {reqStatuses.map((r) => (
                <li
                  key={r.id}
                  className={cn(
                    "flex items-center gap-2 text-[11px]",
                    r.ok ? "text-emerald-700 dark:text-emerald-500" : "text-muted-foreground",
                  )}
                >
                  {r.ok ? (
                    <Check className="h-3 w-3 flex-shrink-0" />
                  ) : (
                    <X className="h-3 w-3 flex-shrink-0 opacity-50" />
                  )}
                  {r.label}
                </li>
              ))}
              {newPw.length > 0 && !notSameAsCurrent && (
                <li className="flex items-center gap-2 text-[11px] text-amber-700 dark:text-amber-500">
                  <AlertCircle className="h-3 w-3 flex-shrink-0" />
                  Must be different from your current password
                </li>
              )}
            </ul>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="confirm-pw" className="text-xs">
              Confirm new password
            </Label>
            <Input
              id="confirm-pw"
              type="password"
              autoComplete="new-password"
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              required
            />
            {confirmPw.length > 0 && !confirmMatches && (
              <p className="text-[11px] text-amber-700 dark:text-amber-500 flex items-center gap-1.5 mt-1">
                <AlertCircle className="h-3 w-3" />
                Passwords don't match
              </p>
            )}
          </div>

          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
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
