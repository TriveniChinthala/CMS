import { useCallback, useEffect, useState } from "react";
import { BellRing, Loader2, Smartphone } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/hooks/use-toast";
import {
  PushSetupError,
  disablePush,
  enablePush,
  getPushStatus,
  type PushStatus,
} from "@/lib/pwa";

/**
 * Push notification opt-in — Roadmap #17.
 *
 * Renders NOTHING at all when push cannot work: an unsupported browser, or a
 * server with no VAPID keys configured. A toggle that can only ever fail is
 * worse than no toggle, and this is the kind of feature where a deployment
 * legitimately may not have set it up.
 *
 * Push is per-DEVICE, not per-account, because that is what a browser
 * subscription is — allowing it on your phone says nothing about your laptop.
 * The copy says so, otherwise the switch looks broken when the user opens their
 * profile on a second machine and finds it off.
 */
export function PushNotificationCard() {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setStatus(await getPushStatus());
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // Not loaded yet, unsupported browser, or the server has no VAPID keys.
  if (!status || !status.supported || !status.configured) return null;

  const blocked = status.permission === "denied";

  async function toggle(next: boolean) {
    setBusy(true);
    try {
      if (next) {
        await enablePush();
        toast({
          title: "Push notifications on",
          description: "This device will now alert you about reviews, approvals and SLA breaches.",
        });
      } else {
        await disablePush();
        toast({ title: "Push notifications off", description: "This device will stop receiving alerts." });
      }
      await refresh();
    } catch (e) {
      toast({
        title: "Could not change push notifications",
        description:
          e instanceof PushSetupError ? e.message : (e as Error).message ?? "Something went wrong.",
        variant: "destructive",
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5">
      <h2 className="text-sm font-semibold text-foreground mb-1 flex items-center gap-2">
        <Smartphone className="h-4 w-4 text-primary" />
        Push Notifications
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        Alerts on this device, even when Sciagen CMS is closed. Install the app to your home screen
        for the best experience on a phone.
      </p>

      <div className="flex items-start justify-between gap-4 rounded-md border border-border bg-muted/30 p-3">
        <div className="flex gap-2.5">
          <BellRing className="h-4 w-4 text-primary mt-0.5 shrink-0" />
          <div>
            <p className="text-sm font-medium text-foreground">Allow on this device</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {blocked
                ? "Notifications are blocked for this site. Allow them in your browser's site settings, then reload."
                : "Set per device — turning it on here does not affect your other browsers or phones."}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {busy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
          <Switch
            checked={status.subscribed}
            disabled={busy || blocked}
            onCheckedChange={(v) => void toggle(v)}
            aria-label="Allow push notifications on this device"
          />
        </div>
      </div>
    </Card>
  );
}
