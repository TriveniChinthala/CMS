import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus, Search, Eye, Pencil, Power, PowerOff, Building2, ChevronLeft, ChevronRight, Loader2,
} from "lucide-react";
import {
  fetchTenants, setTenantStatus, tenantLogoUrl, type PlatformTenant,
} from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import TenantFormModal from "./TenantFormModal";

const PAGE_SIZE = 8;

function StatusBadge({ status }: { status: string }) {
  const active = status === "active";
  return (
    <Badge
      data-testid="badge-status"
      variant="outline"
      className={
        active
          ? "border-emerald-200 bg-emerald-50 text-emerald-700"
          : "border-rose-200 bg-rose-50 text-rose-700"
      }
    >
      <span className={`mr-1.5 h-1.5 w-1.5 rounded-full ${active ? "bg-emerald-500" : "bg-rose-500"}`} />
      {active ? "Active" : "Inactive"}
    </Badge>
  );
}

function TenantLogo({ t }: { t: PlatformTenant }) {
  const url = tenantLogoUrl(t);
  if (url) {
    return <img src={url} alt={t.name} className="h-8 w-8 rounded object-contain border border-border bg-white" />;
  }
  return (
    <div
      className="h-8 w-8 rounded flex items-center justify-center text-white text-xs font-semibold"
      style={{ backgroundColor: t.primary_color ?? "#030460" }}
    >
      {t.name.charAt(0).toUpperCase()}
    </div>
  );
}

export default function PlatformTenants() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();

  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTenant, setEditTenant] = useState<PlatformTenant | null>(null);
  const [statusTarget, setStatusTarget] = useState<PlatformTenant | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["platform", "tenants"],
    queryFn: fetchTenants,
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: number; status: "active" | "inactive" }) =>
      setTenantStatus(id, status),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["platform"] });
      toast({ title: vars.status === "active" ? "Tenant enabled" : "Tenant disabled" });
      setStatusTarget(null);
    },
    onError: () => toast({ title: "Failed to update status", variant: "destructive" }),
  });

  const filtered = useMemo(() => {
    const all = data?.tenants ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        (t.display_name ?? "").toLowerCase().includes(q),
    );
  }, [data, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const openCreate = () => { setEditTenant(null); setModalOpen(true); };
  const openEdit = (t: PlatformTenant) => { setEditTenant(t); setModalOpen(true); };

  return (
    <div className="max-w-6xl mx-auto px-8 py-8">
      <header className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">Tenants</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Manage all tenant organizations on the platform.
          </p>
        </div>
        <Button onClick={openCreate} data-testid="button-create-tenant" className="gap-2">
          <Plus className="h-4 w-4" /> Create Tenant
        </Button>
      </header>

      <div className="mb-4 relative max-w-xs">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          data-testid="input-search"
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          placeholder="Search tenants..."
          className="pl-9"
        />
      </div>

      <Card className="overflow-hidden">
        {isError ? (
          <div className="p-10 text-center text-sm text-destructive">
            Failed to load tenants. Please retry.
          </div>
        ) : isLoading ? (
          <div className="p-4 space-y-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : pageRows.length === 0 ? (
          <div className="p-14 text-center" data-testid="empty-state">
            <div className="mx-auto h-12 w-12 rounded-full bg-muted flex items-center justify-center mb-3">
              <Building2 className="h-6 w-6 text-muted-foreground" />
            </div>
            <p className="text-sm font-medium text-foreground">
              {search ? "No tenants match your search" : "No tenants yet"}
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {search ? "Try a different name or slug." : "Create your first tenant to get started."}
            </p>
            {!search && (
              <Button onClick={openCreate} variant="outline" size="sm" className="mt-4 gap-2">
                <Plus className="h-4 w-4" /> Create Tenant
              </Button>
            )}
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16">Logo</TableHead>
                <TableHead>Tenant Name</TableHead>
                <TableHead>Slug</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Created</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageRows.map((t) => (
                <TableRow key={t.id} data-testid={`row-tenant-${t.id}`}>
                  <TableCell><TenantLogo t={t} /></TableCell>
                  <TableCell>
                    <div className="font-medium text-foreground">{t.name}</div>
                    {t.display_name && t.display_name !== t.name && (
                      <div className="text-xs text-muted-foreground">{t.display_name}</div>
                    )}
                  </TableCell>
                  <TableCell>
                    <code className="text-xs bg-muted px-1.5 py-0.5 rounded">{t.slug}</code>
                  </TableCell>
                  <TableCell><StatusBadge status={t.status} /></TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {new Date(t.created_at).toLocaleDateString(undefined, {
                      year: "numeric", month: "short", day: "numeric",
                    })}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      <Button variant="ghost" size="icon" title="View"
                        data-testid={`button-view-${t.id}`}
                        onClick={() => navigate(`/platform-admin/tenants/${t.id}`)}>
                        <Eye className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" title="Edit"
                        data-testid={`button-edit-${t.id}`}
                        onClick={() => openEdit(t)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon"
                        title={t.status === "active" ? "Disable" : "Enable"}
                        data-testid={`button-toggle-${t.id}`}
                        onClick={() => setStatusTarget(t)}>
                        {t.status === "active"
                          ? <PowerOff className="h-4 w-4 text-rose-600" />
                          : <Power className="h-4 w-4 text-emerald-600" />}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {!isLoading && !isError && filtered.length > PAGE_SIZE && (
        <div className="flex items-center justify-between mt-4">
          <p className="text-xs text-muted-foreground">
            Showing {(safePage - 1) * PAGE_SIZE + 1}-{Math.min(safePage * PAGE_SIZE, filtered.length)} of {filtered.length}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" className="gap-1"
              disabled={safePage <= 1} onClick={() => setPage((p) => p - 1)}>
              <ChevronLeft className="h-4 w-4" /> Prev
            </Button>
            <span className="text-xs text-muted-foreground">Page {safePage} of {totalPages}</span>
            <Button variant="outline" size="sm" className="gap-1"
              disabled={safePage >= totalPages} onClick={() => setPage((p) => p + 1)}>
              Next <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      <TenantFormModal open={modalOpen} onClose={() => setModalOpen(false)} tenant={editTenant} />

      <AlertDialog open={!!statusTarget} onOpenChange={(o) => !o && setStatusTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {statusTarget?.status === "active" ? "Disable tenant?" : "Enable tenant?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {statusTarget?.status === "active"
                ? `Users of "${statusTarget?.name}" will no longer be able to sign in until re-enabled.`
                : `"${statusTarget?.name}" users will be able to sign in again.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-confirm-status"
              onClick={() =>
                statusTarget &&
                statusMutation.mutate({
                  id: statusTarget.id,
                  status: statusTarget.status === "active" ? "inactive" : "active",
                })
              }
            >
              {statusMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              {statusTarget?.status === "active" ? "Disable" : "Enable"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
