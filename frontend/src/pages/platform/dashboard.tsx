import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Building2, CheckCircle2, XCircle, Users, FileText, ArrowRight } from "lucide-react";
import { fetchStats, type PlatformStats } from "@/lib/platform";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface MetricDef {
  key: keyof PlatformStats;
  label: string;
  icon: typeof Building2;
  tone: string;
}

const METRICS: MetricDef[] = [
  { key: "total_tenants", label: "Total Tenants", icon: Building2, tone: "text-sky-600 bg-sky-50" },
  { key: "active_tenants", label: "Active Tenants", icon: CheckCircle2, tone: "text-emerald-600 bg-emerald-50" },
  { key: "inactive_tenants", label: "Inactive Tenants", icon: XCircle, tone: "text-rose-600 bg-rose-50" },
  { key: "total_users", label: "Total Users", icon: Users, tone: "text-violet-600 bg-violet-50" },
  { key: "total_documents", label: "Total Documents", icon: FileText, tone: "text-amber-600 bg-amber-50" },
];

export default function PlatformDashboard() {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["platform", "stats"],
    queryFn: fetchStats,
  });

  return (
    <div className="max-w-6xl mx-auto px-8 py-8">
      <header className="mb-8">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Dashboard</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Platform-wide overview across all Sciagen CMS tenants.
        </p>
      </header>

      {isError && (
        <Card className="p-6 border-destructive/40 bg-destructive/5">
          <p className="text-sm text-destructive">Failed to load platform metrics. Please retry.</p>
        </Card>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {METRICS.map((m) => (
          <Card key={m.key} data-testid={`card-${m.key}`} className="p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {m.label}
              </span>
              <span className={cn("h-9 w-9 rounded-lg flex items-center justify-center", m.tone)}>
                <m.icon className="h-5 w-5" />
              </span>
            </div>
            <div className="mt-3">
              {isLoading ? (
                <Skeleton className="h-9 w-16" />
              ) : (
                <span className="text-3xl font-bold text-foreground tabular-nums">
                  {data?.[m.key] ?? 0}
                </span>
              )}
            </div>
          </Card>
        ))}
      </div>

      <Card className="mt-6 p-6 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Manage Tenants</h2>
          <p className="text-xs text-muted-foreground mt-1">
            Create, edit, and activate or deactivate tenant organizations.
          </p>
        </div>
        <Button asChild data-testid="link-manage-tenants">
          <Link to="/platform-admin/tenants" className="gap-2">
            Go to Tenants <ArrowRight className="h-4 w-4" />
          </Link>
        </Button>
      </Card>
    </div>
  );
}
