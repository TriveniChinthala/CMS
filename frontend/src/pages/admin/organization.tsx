import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Building2, Landmark, Users, FolderTree, Loader2, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";

interface BusinessUnit {
  id: number;
  name: string;
  slug: string;
  status: string;
  division_count: number;
}

interface Division {
  id: number;
  name: string;
  slug: string;
  status: string;
  business_unit_id: number | null;
  business_unit_name: string | null;
  usage: number;
  doc_count: number;
  user_count: number;
}

export default function Organization() {
  const { tenant } = useAuth();

  const { data: businessUnits = [], isLoading: buLoading } = useQuery({
    queryKey: ["admin", "business-units"],
    queryFn: () => apiFetch<BusinessUnit[]>("/api/admin/reference/business-units"),
  });

  const { data: divisions = [], isLoading: divLoading } = useQuery({
    queryKey: ["admin", "divisions"],
    queryFn: () => apiFetch<Division[]>("/api/admin/reference/divisions"),
  });

  const isLoading = buLoading || divLoading;
  const logoUrl = tenant?.logo_path ? `/api/tenants/${tenant.id}/logo` : null;
  const totalUsers = divisions.reduce((sum, d) => sum + d.user_count, 0);

  return (
    <div className="p-8 max-w-4xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Organization</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Company → Business Units → Divisions. Manage the pieces from their dedicated pages.
          </p>
        </div>
        <div className="flex gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to="/app/admin/reference/business-units">Business Units</Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link to="/app/admin/reference/divisions">Divisions</Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link to="/app/admin/roles">Roles</Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link to="/app/admin/users">Users</Link>
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-10 justify-center">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <div className="space-y-4">
          {/* Level 1: Company */}
          <div className="rounded-lg border border-border bg-card p-4 flex items-center gap-3" data-testid="org-company">
            {logoUrl ? (
              <img src={logoUrl} alt={tenant?.name ?? "Company logo"} className="h-10 w-10 rounded-md object-contain bg-muted p-1" />
            ) : (
              <div className="h-10 w-10 rounded-md bg-primary/10 flex items-center justify-center">
                <Landmark className="h-5 w-5 text-primary" />
              </div>
            )}
            <div className="flex-1">
              <div className="font-semibold text-foreground">{tenant?.name ?? "Company"}</div>
              <div className="text-xs text-muted-foreground">
                {businessUnits.length} business unit{businessUnits.length !== 1 ? "s" : ""}  |  {divisions.length} division{divisions.length !== 1 ? "s" : ""}  |  {totalUsers} user assignment{totalUsers !== 1 ? "s" : ""}
              </div>
            </div>
            <Badge variant="outline">Company</Badge>
          </div>

          {/* Level 2 + 3: Business Units → Divisions */}
          <div className="ml-5 border-l-2 border-border pl-5 space-y-4">
            {businessUnits.length === 0 && (
              <p className="text-sm text-muted-foreground py-4">No business units yet.</p>
            )}
            {businessUnits.map((bu) => {
              const buDivisions = divisions.filter((d) => d.business_unit_id === bu.id);
              return (
                <div key={bu.id} className="space-y-2" data-testid={`org-bu-${bu.id}`}>
                  <div className={`rounded-lg border border-border bg-card p-3 flex items-center gap-3 ${bu.status === "inactive" ? "opacity-60" : ""}`}>
                    <div className="h-8 w-8 rounded-md bg-indigo-500/10 flex items-center justify-center">
                      <Building2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div className="flex-1">
                      <div className="font-medium text-sm text-foreground">{bu.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {buDivisions.length} division{buDivisions.length !== 1 ? "s" : ""}
                      </div>
                    </div>
                    {bu.status === "inactive" && <Badge variant="secondary">inactive</Badge>}
                    <Badge variant="outline">Business Unit</Badge>
                  </div>
                  {buDivisions.length > 0 && (
                    <div className="ml-4 border-l-2 border-border pl-4 space-y-1.5">
                      {buDivisions.map((d) => (
                        <div key={d.id} className={`rounded-md border border-border bg-card/60 px-3 py-2 flex items-center gap-2.5 ${d.status === "inactive" ? "opacity-60" : ""}`} data-testid={`org-division-${d.id}`}>
                          <FolderTree className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                          <span className="text-sm text-foreground flex-1">{d.name}</span>
                          {d.status === "inactive" && <Badge variant="secondary" className="text-[10px]">inactive</Badge>}
                          <span className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums" title={`${d.user_count} user(s) assigned`}>
                            <Users className="h-3 w-3" /> {d.user_count}
                          </span>
                          <Link
                            to="/app/admin/reference/divisions"
                            className="text-muted-foreground hover:text-foreground"
                            title="Manage divisions"
                          >
                            <ChevronRight className="h-3.5 w-3.5" />
                          </Link>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
