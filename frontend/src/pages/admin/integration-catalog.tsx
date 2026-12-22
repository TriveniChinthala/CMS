import { Link, Navigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  BookOpen, Braces, Cloud, ExternalLink, KeyRound, Loader2, Palette,
  Plug, Send, Server, Sparkles, Webhook,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useCrmFunctions } from "@/lib/crm-email-feature";

/**
 * Admin > Integrations (F20).
 *
 * Named `integration-catalog` rather than `integrations` on purpose: there is
 * already a platform/integrations.tsx, which is the SUPER-ADMIN view across
 * every tenant. This is the tenant-admin view of one organisation's own
 * connections, and the two would be confusable under the same name.
 *
 * ---------------------------------------------------------------------------
 * EVERY CARD IS A REAL, BUILT SURFACE
 * ---------------------------------------------------------------------------
 * The brief for this feature listed a hypothetical manufacturing integration.
 * It is not here. This is a screen a real administrator uses to decide what to
 * ask for, and a card for something that does not exist would produce a support
 * request nobody can fulfil. Every card below links to a page that exists in
 * this application, and its status is read from the tenant's real configuration
 * — not hardcoded.
 */

interface IntegrationStatus {
  key: string;
  status: "configured" | "available" | "unavailable";
  detail: string | null;
  count?: number;
}

interface CatalogEntry {
  key: string;
  name: string;
  description: string;
  icon: React.ReactNode;
  /** Internal route, or an absolute path served by the backend. */
  to: string;
  external?: boolean;
  category: "Content & design" | "Publishing" | "Developer";
}

const CATALOG: CatalogEntry[] = [
  {
    key: "crm",
    name: "CRM",
    description:
      "Push approved material to your CRM so field teams present only what MLR has signed off, with its approval code attached.",
    icon: <Cloud className="h-5 w-5" />,
    to: "/app/publishing/queue?tab=crm",
    category: "Publishing",
  },
  {
    key: "publishing",
    name: "Publishing channels",
    description:
      "Where approved material may go — email, portal, field — and the expiry and recall rules that apply to each.",
    icon: <Send className="h-5 w-5" />,
    to: "/app/admin/publishing-channels",
    category: "Publishing",
  },
  {
    key: "webhooks",
    name: "Webhooks",
    description:
      "Outbound notifications to your own systems when a document is approved, published, recalled or expires.",
    icon: <Webhook className="h-5 w-5" />,
    to: "/app/admin/webhooks",
    category: "Developer",
  },
  {
    key: "mcp",
    name: "MCP / Claude Desktop",
    description:
      "Expose a read-only, scope-limited view of this library to an MCP client so an assistant can answer questions about approved content.",
    icon: <Server className="h-5 w-5" />,
    to: "/app/admin/mcp-config",
    category: "Developer",
  },
  {
    key: "api_keys",
    name: "API access",
    description:
      "Issue and revoke scoped API keys for the MCP server and for machine-to-machine access.",
    icon: <KeyRound className="h-5 w-5" />,
    to: "/app/admin/mcp-config",
    category: "Developer",
  },
  {
    key: "api_docs",
    name: "API documentation",
    description:
      "The full OpenAPI specification for this deployment, browsable and signed in as you.",
    icon: <BookOpen className="h-5 w-5" />,
    // The REAL path, read from backend/src/routes/docs.ts rather than assumed:
    // swagger-ui is mounted at /api/docs and the raw spec at /api/docs.json.
    to: "/api/docs",
    external: true,
    category: "Developer",
  },
  {
    key: "ai",
    name: "AI connections",
    description:
      "The model this deployment uses for drafting, localization, pre-checks and review summaries — and the audit trail of every call.",
    icon: <Sparkles className="h-5 w-5" />,
    to: "/app/settings/ai-connections",
    category: "Content & design",
  },
  {
    key: "canva",
    name: "Canva",
    description:
      "Let designers open a document's artwork in Canva and save it back, without leaving the approval workflow.",
    icon: <Palette className="h-5 w-5" />,
    to: "/app/admin/canva",
    category: "Content & design",
  },
];

const STATUS_META: Record<IntegrationStatus["status"], { label: string; className: string }> = {
  configured: { label: "Connected", className: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  available: { label: "Available", className: "bg-slate-50 text-slate-700 border-slate-200" },
  unavailable: { label: "Not available", className: "bg-amber-50 text-amber-700 border-amber-200" },
};

const CATEGORIES: CatalogEntry["category"][] = ["Content & design", "Publishing", "Developer"];

export default function IntegrationCatalogPage() {
  const { user } = useAuth();
  const crmFunctions = useCrmFunctions();
  const isTenantAdmin = (user?.roles ?? []).includes("tenant-admin");

  const q = useQuery({
    queryKey: ["admin", "integrations", "status"],
    queryFn: () => apiFetch<{ integrations: IntegrationStatus[] }>("/api/admin/integrations/status"),
    enabled: isTenantAdmin,
  });

  if (!isTenantAdmin) return <Navigate to="/app/tasks" replace />;

  const statusByKey = new Map((q.data?.integrations ?? []).map((s) => [s.key, s]));

  return (
    <div className="p-8">
      <div className="mb-6">
        <h1 className="flex items-center gap-2 text-xl font-bold">
          <Plug className="h-5 w-5" /> Integrations
        </h1>
        <p className="mt-0.5 max-w-3xl text-sm text-muted-foreground">
          What this system connects to, and what is connected for your organisation right now.
          Everything listed here is built and configurable — each card opens the screen where it is
          set up.
        </p>
      </div>

      {q.isLoading && (
        <Card className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking what is connected…
        </Card>
      )}

      {CATEGORIES.map((category) => {
        // The CRM card goes once the platform admin has switched distribution off.
        const entries = CATALOG.filter((e) => e.category === category && (e.key !== "crm" || crmFunctions.distribution));
        if (entries.length === 0) return null;
        return (
          <section key={category} className="mb-6">
            <h2 className="mb-2 text-sm font-semibold text-muted-foreground">{category}</h2>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {entries.map((entry) => {
                const s = statusByKey.get(entry.key);
                const meta = STATUS_META[s?.status ?? "available"];
                return (
                  <Card key={entry.key} className="flex flex-col p-4" data-testid={`integration-${entry.key}`}>
                    <div className="mb-2 flex items-start gap-2">
                      <span className="mt-0.5 text-muted-foreground">{entry.icon}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-medium">{entry.name}</h3>
                          <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${meta.className}`}>
                            {meta.label}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">{entry.description}</p>
                      </div>
                    </div>

                    {s?.detail && (
                      <p className="mb-3 text-[11px] text-muted-foreground">{s.detail}</p>
                    )}

                    <div className="mt-auto">
                      {entry.external ? (
                        <a href={entry.to} target="_blank" rel="noreferrer">
                          <Button size="sm" variant="outline" className="gap-1.5">
                            <Braces className="h-3.5 w-3.5" /> Open
                            <ExternalLink className="h-3 w-3" />
                          </Button>
                        </a>
                      ) : (
                        <Link to={entry.to}>
                          <Button size="sm" variant="outline">
                            {s?.status === "configured" ? "Manage" : "Set up"}
                          </Button>
                        </Link>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>
          </section>
        );
      })}

      <p className="text-xs text-muted-foreground">
        Looking for something that is not here? It has not been built. This page lists only
        integrations this deployment actually supports, so that asking for one of them is a request
        somebody can act on.
      </p>
    </div>
  );
}
