import React, { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, ArrowUpDown, ArrowUp, ArrowDown } from "lucide-react";
import { fetchTenants, fetchPlatformTenantStorage } from "@/lib/platform";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip as RTooltip, PieChart, Pie, Cell, Legend } from "recharts";

function humanBytes(b?: number | null) {
  if (b == null) return "-";
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}

type SortKey = "name" | "size" | "date";
type SortDirection = "asc" | "desc";

function renderSortIcon(activeKey: SortKey, currentKey: SortKey, direction: SortDirection) {
  if (activeKey !== currentKey) return <ArrowUpDown className="ml-2 h-4 w-4" />;
  if (direction === "asc") return <ArrowUp className="ml-2 h-4 w-4" />;
  return <ArrowDown className="ml-2 h-4 w-4" />;
}

export default function PlatformStoragePage() {
  const tenantsQ = useQuery({ queryKey: ["platform-tenants"], queryFn: fetchTenants });
  const [tenantId, setTenantId] = useState<number | null>(null);
  const [objectQuery, setObjectQuery] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const storageQ = useQuery({
    queryKey: ["platform-tenant-storage", tenantId],
    queryFn: () => fetchPlatformTenantStorage(tenantId!),
    enabled: tenantId !== null,
  });

  useEffect(() => {
    if (tenantsQ.data?.tenants?.length) setTenantId(tenantsQ.data.tenants[0].id);
  }, [tenantsQ.data]);

  useEffect(() => {
    setPage(1);
  }, [tenantId, objectQuery]);

  const objectRows = useMemo(() => {
    const rows = storageQ.data?.objects ?? [];
    const query = objectQuery.trim().toLowerCase();
    const filtered = query ? rows.filter((row) => row.key.toLowerCase().includes(query)) : rows.slice();
    const multiplier = sortDir === "asc" ? 1 : -1;

    filtered.sort((a, b) => {
      if (sortKey === "size") {
        return (a.size - b.size) * multiplier || a.key.localeCompare(b.key);
      }
      if (sortKey === "date") {
        const aDate = a.last_modified ? new Date(a.last_modified).getTime() : 0;
        const bDate = b.last_modified ? new Date(b.last_modified).getTime() : 0;
        return (aDate - bDate) * multiplier || a.key.localeCompare(b.key);
      }
      return a.key.localeCompare(b.key) * multiplier;
    });

    return filtered;
  }, [objectQuery, sortDir, sortKey, storageQ.data?.objects]);

  const totalPages = Math.max(1, Math.ceil(objectRows.length / pageSize));
  const pageRows = useMemo(() => {
    const start = (page - 1) * pageSize;
    return objectRows.slice(start, start + pageSize);
  }, [objectRows, page, pageSize]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSortKey(key);
    setSortDir(key === "size" ? "desc" : "asc");
  };

  const colors = ["#4f46e5", "#0891b2", "#16a34a", "#ca8a04", "#dc2626", "#7c3aed", "#db2777", "#0d9488"];
  const pieData = storageQ.data?.usage?.groups?.slice(0, 8) ?? [];

  let bucketState: "loading" | "error" | "ready" = "ready";
  if (storageQ.isLoading) {
    bucketState = "loading";
  } else if (storageQ.isError) {
    bucketState = "error";
  }

  const isObjectListLoading = storageQ.isLoading;
  const hasObjectRows = Boolean(storageQ.data?.objects?.length);

  let objectState: "loading" | "ready" | "empty" = "empty";
  if (isObjectListLoading) {
    objectState = "loading";
  } else if (hasObjectRows) {
    objectState = "ready";
  }

  return (
    <div className="p-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Tenant Storage</h1>
        <p className="text-sm text-muted-foreground">
          View any tenant's adoption &amp; usage storage report, regardless of whether that tenant's own admins can see it.
        </p>
      </div>
      <div className="flex items-center gap-4">
        <Select onValueChange={(v) => setTenantId(Number(v))} value={tenantId ? String(tenantId) : undefined}>
          <SelectTrigger className="w-72">
            <SelectValue placeholder="Select tenant" />
          </SelectTrigger>
          <SelectContent>
            {tenantsQ.data?.tenants?.map((t) => (
              <SelectItem key={t.id} value={String(t.id)}>
                {t.display_name ?? t.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader><CardTitle>Bucket Name</CardTitle></CardHeader>
          <CardContent>
            {bucketState === "loading" && 
            <div
                className={bucketState === "loading" ? `auth-loading show` : `auth-loading d-none`}
              >
                <div className="auth_ring_css">
                <div />
                </div>
              </div>
            }
            {bucketState === "error" && <p className="text-muted-foreground">Failed to load storage</p>}
            {bucketState === "ready" && (
              <div>
                <div className="text-sm">{storageQ.data?.s3 ? storageQ.data.s3.bucket_name : "No S3 configured"}</div>
                <div className="text-xs text-muted-foreground">Prefix: {storageQ.data?.s3?.path_prefix ?? ""}</div>
              </div>
            )}
          </CardContent>
          <CardContent>
            <h3>Total Storage</h3>
            <div className="text-2xl font-semibold">{humanBytes(storageQ.data?.usage?.total_bytes ?? null)}</div>
            <div className="text-sm text-muted-foreground">{storageQ.data?.usage?.total_objects ?? 0} objects</div>
          </CardContent>
        </Card>        
        <Card>
          <CardHeader><CardTitle>Usage Breakdown Analytics</CardTitle></CardHeader>
          <CardContent>
            {pieData.length > 0 ? (
              <ResponsiveContainer width="100%" height={300}>
                <PieChart>
                  <Pie data={pieData} dataKey="bytes" nameKey="key" outerRadius={120} innerRadius={60}>
                    {pieData.map((entry, index) => <Cell key={`${entry.key}-${index}`} fill={colors[index % colors.length]} />)}
                  </Pie>
                  <RTooltip formatter={(value: any) => humanBytes(value as number)} />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <p className="text-sm text-muted-foreground">No usage data</p>
            )}
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader><CardTitle>Storage Folders Analytics</CardTitle></CardHeader>
        <CardContent>
          {storageQ.data?.usage?.groups && storageQ.data.usage.groups.length > 0 ? (
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={storageQ.data.usage.groups.slice(0, 8)} layout="vertical" margin={{ left: 24 }}>
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="key" width={160} tick={{ fontSize: 11 }} />
                <RTooltip formatter={(value: any) => humanBytes(value as number)} />
                <Bar dataKey="bytes" fill="#4f46e5" radius={[3, 3, 3, 3]} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <p className="text-sm text-muted-foreground">No folders</p>
          )}
        </CardContent>
      </Card>
      <div style={{ display: 'none'}}>    
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between gap-3">
              <CardTitle></CardTitle>
              <div className="relative w-full max-w-sm ml-auto">
                <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input
                  value={objectQuery}
                  onChange={(e) => setObjectQuery(e.target.value)}
                  placeholder="Filter object names"
                  className="pl-9"
                />
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {objectState === "loading" && <div className="px-6 py-8 text-sm text-muted-foreground">Loading objects…</div>}
            {objectState === "empty" && <div className="px-6 py-8 text-sm text-muted-foreground">No S3 objects found for this tenant.</div>}
            {objectState === "ready" && (
              <div className="overflow-auto border-t">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[10%] text-center">
                        <span>S.No</span>
                      </TableHead>
                      <TableHead className="w-[40%] text-left">
                        <Button variant="ghost" size="sm" className="h-8 px-2 font-medium" onClick={() => handleSort("name")}>
                          <span>File Name</span>
                          {renderSortIcon("name", sortKey, sortDir)}
                        </Button>
                      </TableHead>
                      <TableHead className="w-[20%] text-center">
                        <Button variant="ghost" size="sm" className="h-8 px-2 font-medium" onClick={() => handleSort("size")}>
                          <span>Size</span>
                          {renderSortIcon("size", sortKey, sortDir)}
                        </Button>
                      </TableHead>
                      <TableHead className="w-[30%] text-center">
                        <Button variant="ghost" size="sm" className="h-8 px-2 font-medium" onClick={() => handleSort("date")}>
                          <span>Last Modified</span>
                          {renderSortIcon("date", sortKey, sortDir)}
                        </Button>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pageRows.map((row, i) => (
                      <TableRow key={row.key}>
                        <TableCell className="font-mono text-xs text-center break-all">{i+1}</TableCell>
                        <TableCell className="font-mono text-xs text-left break-all">
                          {storageQ.data?.s3 ? storageQ.data.s3.bucket_name : ""}/{storageQ.data?.s3?.path_prefix ?? ""}{row.key}</TableCell>
                        <TableCell className="tabular-nums text-center text-sm">{humanBytes(row.size)}</TableCell>
                        <TableCell className="text-sm text-center text-muted-foreground">
                          {row.last_modified ? new Date(row.last_modified).toLocaleString() : "-"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

            {objectState === "ready" && (
              <div className="flex items-center justify-between gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
                <div>
                  Showing {(objectRows.length === 0 ? 0 : (page - 1) * pageSize + 1)}-{Math.min(page * pageSize, objectRows.length)} of {objectRows.length}
                </div>
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-2">
                    <span>Rows</span>
                    <select
                      value={pageSize}
                      onChange={(e) => {
                        setPageSize(Number(e.target.value));
                        setPage(1);
                      }}
                      className="h-8 rounded border bg-background px-2 text-sm"
                    >
                      {[5, 10, 20, 50].map((size) => (
                        <option key={size} value={size}>{size}</option>
                      ))}
                    </select>
                  </label>
                  <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                    Previous
                  </Button>
                  <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
                    Next
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card> 
      </div>    
    </div>
  );
}
