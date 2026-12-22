import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { LayoutTemplate, Plus, Trash2, Pencil, Mail, Wrench } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import { useCrmEmailAccess, useCrmFunctions } from "@/lib/crm-email-feature";
import { menuItemShown } from "@/lib/tenantMenu";
import { EmailDistributionTab } from "@/pages/distribution/EmailDistributionTab";

interface TemplateRow {
  id: number;
  name: string;
  canvas_width: number;
  canvas_height: number;
  updated_at: string | null;
  created_at: string;
}

// Phase 4 — visual template library. Editing happens on a dedicated
// Fabric.js canvas page (templates/editor.tsx); this page just lists,
// creates, and deletes templates.
const TEMPLATES_TAB_KEY = "templates.tab";

/**
 * Content Creation → Templates. Two kinds of template are designed here:
 * PDF layouts (the visual canvas below) and, when Approved Email is on, CRM
 * emails — designed, then submitted for MLR review. Approved emails are sent
 * from Publishing → CRM Publishing.
 */
export default function TemplatesIndexPage() {
  const { user, userType, tenant } = useAuth();
  const layoutsOn = menuItemShown("/app/templates", tenant?.enabled_menu_items);
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const crmFunctions = useCrmFunctions();
  const { isReviewer } = useCrmEmailAccess();
  const emailOn = crmFunctions.email_template && isTenantAdmin;
  const [searchParams, setSearchParams] = useSearchParams();
  const patchParams = useCallback(
    (changes: Record<string, string[] | string | null>) =>
      setSearchParams(
        (p) => {
          const n = new URLSearchParams(p);
          for (const [key, value] of Object.entries(changes)) {
            n.delete(key);
            for (const v of Array.isArray(value) ? value : value ? [value] : []) n.append(key, v);
          }
          return n;
        },
        { replace: true },
      ),
    [setSearchParams],
  );
  // The tab last used is where Templates opens next time (an email author lands on Email).
  const urlTab = searchParams.get("tab");
  const remembered = typeof window !== "undefined" ? window.localStorage.getItem(TEMPLATES_TAB_KEY) : null;
  const wanted = urlTab === "email" || urlTab === "layouts" ? urlTab : remembered;
  const tab: "layouts" | "email" = emailOn && (!layoutsOn || wanted === "email") ? "email" : "layouts";
  useEffect(() => { if (emailOn && layoutsOn) window.localStorage.setItem(TEMPLATES_TAB_KEY, tab); }, [emailOn, layoutsOn, tab]);
  const [emailToolsOpen, setEmailToolsOpen] = useState(false);
  const [emailCreateOpen, setEmailCreateOpen] = useState(false);

  const header = (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><LayoutTemplate className="h-5 w-5" /> Templates</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {tab === "email"
            ? "Design CRM emails and submit them for MLR review. Approved emails are published from Publishing → Publish Content → CRM · Approved Email."
            : <>Design a visual layout once, then generate a PDF from it any time — optionally filling in{" "}
                <code>{"{{merge_fields}}"}</code> like brand name or claim text.</>}
        </p>
      </div>
      {tab === "email" && (
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" className="h-9 gap-1.5" onClick={() => setEmailToolsOpen(true)} data-testid="button-email-tools">
            <Wrench className="h-4 w-4" /> Email tools
          </Button>
          <Button type="button" size="sm" className="h-9 gap-1.5" onClick={() => setEmailCreateOpen(true)} data-testid="button-create-email-template">
            <Plus className="h-4 w-4" /> Create email
          </Button>
        </div>
      )}
      {emailOn && layoutsOn && (
        <div role="tablist" aria-label="Template kind" className="flex w-full gap-1 border-b" data-testid="templates-kind-tabs">
          {([["layouts", "PDF layouts", <LayoutTemplate key="l" className="h-4 w-4" />], ["email", "Email", <Mail key="m" className="h-4 w-4" />]] as const).map(([v, label, icon]) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={tab === v}
              data-testid={`tab-templates-${v}`}
              onClick={() => setSearchParams({ tab: v }, { replace: true })}
              className={cn(
                "-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium",
                tab === v ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {icon} {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  if (tab === "email") {
    return (
      <div className="flex h-full min-h-0 flex-col gap-4 p-3 sm:p-5 lg:p-6" data-testid="templates-email">
        {header}
        <EmailDistributionTab
          stage="design"
          isTenantAdmin={isTenantAdmin}
          reviewerOnly={isReviewer}
          searchParams={searchParams}
          patchParams={patchParams}
          toolsOpen={emailToolsOpen}
          onToolsOpenChange={setEmailToolsOpen}
          createOpen={emailCreateOpen}
          onCreateOpenChange={setEmailCreateOpen}
        />
      </div>
    );
  }
  return <PdfLayoutTemplates header={header} />;
}

function PdfLayoutTemplates({ header }: { header: ReactNode }) {
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [newName, setNewName] = useState("");

  const q = useQuery({
    queryKey: ["content-templates"],
    queryFn: () => apiFetch<{ templates: TemplateRow[] }>("/api/templates"),
  });

  const createMut = useMutation({
    mutationFn: (name: string) => apiPost<TemplateRow>("/api/templates", { name }),
    onSuccess: (row) => navigate(`/app/templates/${row.id}`),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/templates/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["content-templates"] }),
  });

  return (
    <div className="p-8 space-y-8 max-w-3xl">
      {dialog}
      {header}

      <Card className="p-4 flex gap-2">
        <Input
          placeholder="New template name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          maxLength={200}
        />
        <Button
          onClick={() => createMut.mutate(newName.trim())}
          disabled={!newName.trim() || createMut.isPending}
        >
          <Plus className="h-4 w-4 mr-1" /> Create
        </Button>
      </Card>

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Size</TableHead>
              <TableHead>Updated</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(q.data?.templates ?? []).map((t) => (
              <TableRow key={t.id}>
                <TableCell>{t.name}</TableCell>
                <TableCell className="text-muted-foreground">{t.canvas_width}×{t.canvas_height}</TableCell>
                <TableCell>{new Date(t.updated_at ?? t.created_at).toLocaleString()}</TableCell>
                <TableCell className="flex gap-1">
                  <Button size="icon" variant="ghost" onClick={() => navigate(`/app/templates/${t.id}`)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    onClick={() =>
                      confirm({ title: "Delete template", description: `"${t.name}" will be permanently removed.`, confirmLabel: "Delete" })
                        .then((ok) => { if (ok) deleteMut.mutate(t.id); })
                    }
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
            {(q.data?.templates.length ?? 0) === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-sm text-muted-foreground py-8">
                  No templates yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
