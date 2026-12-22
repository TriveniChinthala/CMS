import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, ExternalLink, Loader2, Palette, Unplug } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";

/**
 * "Connect Canva" — the per-USER half of Roadmap #50.
 *
 * Canva Connect is Authorization Code + PKCE, which means consent is personal:
 * an admin registers the organisation's Canva app (Admin > Canva), but each
 * person authorises their own Canva account here, and every design this CMS
 * creates on their behalf lands in THAT account.
 *
 * The connect click navigates the top-level window rather than fetching the
 * authorisation URL, because it is a real OAuth consent screen the user has to
 * see and interact with.
 */

export interface CanvaStatus {
  tenant: {
    ready: boolean;
    complete: boolean;
    enabled: boolean;
    scopes: string[];
  };
  connection: {
    connected: boolean;
    canva_user_id: string | null;
    canva_display_name: string | null;
    scopes: string[];
    expires_at: string | null;
    connected_at: string | null;
  };
}

export const CANVA_STATUS_KEY = ["canva-status"] as const;

export function useCanvaStatus() {
  return useQuery<CanvaStatus>({
    queryKey: CANVA_STATUS_KEY,
    queryFn: () => apiFetch<CanvaStatus>("/api/canva/status"),
  });
}

/** Human text for the `canva_error` code the callback redirects back with. */
export function canvaErrorMessage(code: string): string {
  switch (code) {
    case "access_denied":
      return "You declined the Canva authorisation request.";
    case "state_expired":
      return "The Canva authorisation took too long. Please try connecting again.";
    case "state_not_found":
    case "state_user_mismatch":
      return "That Canva authorisation could not be matched to your session. Please start again.";
    case "canva_not_configured":
      return "Canva is not configured for this organisation. Ask an administrator to set it up.";
    case "invalid_client":
      return "Canva rejected this organisation's app credentials. Ask an administrator to check them.";
    case "invalid_grant":
      return "Canva rejected the authorisation code. Please try connecting again.";
    default:
      return `Canva connection failed (${code}).`;
  }
}

export function CanvaConnectionCard({ returnTo }: { readonly returnTo?: string }) {
  const qc = useQueryClient();
  const location = useLocation();
  const { confirm, dialog } = useConfirm();
  const { data, isLoading } = useCanvaStatus();
  const [redirecting, setRedirecting] = useState(false);

  // The OAuth callback lands back on this page with a query flag. Report it,
  // then strip it so a refresh does not repeat the toast.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const err = params.get("canva_error");
    const ok = params.get("canva_connected");
    if (!err && !ok) return;
    if (err) {
      toast({
        title: "Canva not connected",
        description: canvaErrorMessage(err),
        variant: "destructive",
      });
    } else {
      toast({ title: "Canva connected" });
      void qc.invalidateQueries({ queryKey: CANVA_STATUS_KEY });
    }
    params.delete("canva_error");
    params.delete("canva_connected");
    const qs = params.toString();
    window.history.replaceState({}, "", `${location.pathname}${qs ? `?${qs}` : ""}`);
  }, [location.search, location.pathname, qc]);

  const connect = useMutation({
    mutationFn: () =>
      apiPost<{ authorize_url: string }>("/api/canva/connect", {
        return_to: returnTo ?? `${location.pathname}`,
      }),
    onSuccess: (r) => {
      setRedirecting(true);
      // A top-level navigation: this is Canva's own consent screen.
      window.location.assign(r.authorize_url);
    },
    onError: (e: Error & { code?: string }) => {
      toast({
        title: "Could not start the Canva connection",
        description:
          e.code === "canva_not_configured"
            ? "Canva is not configured for this organisation yet."
            : e.message,
        variant: "destructive",
      });
    },
  });

  const disconnect = useMutation({
    mutationFn: () => apiDelete<{ note: string }>("/api/canva/connection"),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: CANVA_STATUS_KEY });
      toast({ title: "Canva disconnected", description: r.note });
    },
    onError: (e: Error) =>
      toast({ title: "Could not disconnect", description: e.message, variant: "destructive" }),
  });

  if (isLoading || !data) {
    return (
      <Card className="flex items-center gap-2 p-5 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading Canva status…
      </Card>
    );
  }

  // Graceful degradation, stated rather than hidden: with no tenant app there
  // is nothing a user can do here, and the card says who can fix it.
  if (!data.tenant.ready) {
    return (
      <Card className="space-y-2 p-5" data-testid="card-canva-not-configured">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Palette className="h-4 w-4 text-muted-foreground" /> Canva
        </h2>
        <p className="text-sm text-muted-foreground">
          Canva is not set up for this organisation, so there is nothing to connect yet. A tenant
          administrator enables it under Admin &rsaquo; Canva.
        </p>
      </Card>
    );
  }

  const c = data.connection;

  return (
    <Card className="space-y-4 p-5" data-testid="card-canva-connection">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Palette className="h-4 w-4 text-primary" /> Canva
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Connect your own Canva account to open documents in Canva and save finished designs
            back into the CMS. Designs are created in your account, and no one else can use your
            connection.
          </p>
        </div>
        {c.connected ? (
          <Badge className="gap-1 bg-emerald-600 hover:bg-emerald-600" data-testid="badge-canva-connected">
            <CheckCircle2 className="h-3 w-3" /> Connected
          </Badge>
        ) : (
          <Badge variant="outline" data-testid="badge-canva-connected">
            Not connected
          </Badge>
        )}
      </div>

      {c.connected && (
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          <dt className="text-muted-foreground">Canva account</dt>
          <dd data-testid="text-canva-account">
            {c.canva_display_name ?? c.canva_user_id ?? "Connected"}
          </dd>
          <dt className="text-muted-foreground">Connected</dt>
          <dd>{c.connected_at ?? "—"}</dd>
        </dl>
      )}

      <div className="flex flex-wrap gap-2">
        {c.connected ? (
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            data-testid="button-canva-disconnect"
            disabled={disconnect.isPending}
            onClick={() => {
              void confirm({
                title: "Disconnect Canva?",
                description:
                  "The stored tokens are deleted here. Canva publishes no revocation endpoint, so also remove this app from your Canva account settings if you want the grant gone at Canva's end.",
                confirmLabel: "Disconnect",
                variant: "destructive",
              }).then((ok) => {
                if (ok) disconnect.mutate();
              });
            }}
          >
            <Unplug className="h-3.5 w-3.5" /> Disconnect
          </Button>
        ) : (
          <Button
            size="sm"
            className="gap-1.5"
            data-testid="button-canva-connect"
            disabled={connect.isPending || redirecting}
            onClick={() => connect.mutate()}
          >
            {connect.isPending || redirecting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ExternalLink className="h-3.5 w-3.5" />
            )}
            Connect Canva
          </Button>
        )}
      </div>

      {dialog}
    </Card>
  );
}
