import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Mail } from "lucide-react";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { EmailBuilder, type BuilderIO } from "@/components/email-builder/EmailBuilder";
import type { DesignIssue, EmailDesign, LayoutDetail } from "@/components/email-builder/design-types";
import { FOR_NEW_EMAIL_PARAM, FOR_NEW_EMAIL_VALUE, loadNewEmailWizard, resumeNewEmailUrl } from "@/lib/newEmailWizard";

/** Route: /app/admin/template-manager/email/:id — the visual email builder for one library layout. */
export default function EmailLayoutBuilderPage() {
  const { id } = useParams();
  const layoutId = Number(id);
  // Opened from "Design a new layout" in the New CRM email template dialog: the way back is to that email, not the library.
  const [params] = useSearchParams();
  const wizard = useMemo(() => {
    if (params.get(FOR_NEW_EMAIL_PARAM) !== FOR_NEW_EMAIL_VALUE) return null;
    const saved = loadNewEmailWizard();
    return saved && saved.layoutId === layoutId ? saved : null;
  }, [params, layoutId]);
  const [justPublished, setJustPublished] = useState(false);
  const io = useMemo<BuilderIO | null>(() => {
    if (!Number.isInteger(layoutId) || layoutId <= 0) return null;
    const chip = (d: LayoutDetail) => ({
      label: `v${d.version.version} · ${d.version.status}`,
      published: d.version.status === "published",
    });
    let title = `Layout #${layoutId}`;
    let publishedBefore = false;
    return {
      key: `layout-${layoutId}`,
      mode: "library",
      get title() { return title; },
      backTo: wizard ? resumeNewEmailUrl(wizard) : "/app/admin/template-manager",
      load: async () => {
        const d = await apiFetch<LayoutDetail>(`/api/admin/email-layouts/${layoutId}`);
        title = d.layout.name;
        publishedBefore = d.version.published_at != null || d.version.version > 1 || d.layout.status !== "draft";
        if (d.version.status === "published") setJustPublished(true);
        return { design: d.design, revision: d.version.revision, issues: d.issues, status: chip(d) };
      },
      save: async (design: EmailDesign, revision: number) => {
        const res = await apiPut<{ revision: number; version: number; issues: DesignIssue[] }>(
          `/api/admin/email-layouts/${layoutId}/design`, { design, revision },
        );
        setJustPublished(false);
        return { revision: res.revision, issues: res.issues, status: { label: `v${res.version} · draft`, published: false } };
      },
      preview: async (design: EmailDesign) =>
        apiPost<{ html: string; issues: DesignIssue[] }>(`/api/admin/email-layouts/${layoutId}/preview`, { design }),
      publish: async (changeNote: string) => {
        const d = await apiPost<LayoutDetail>(`/api/admin/email-layouts/${layoutId}/publish`, { note: changeNote });
        publishedBefore = true;
        setJustPublished(true);
        return { note: `Version ${d.version.version} published`, status: chip(d) };
      },
      // Published before (an earlier version, or this one): publishing again asks what changed.
      publishedBefore: () => publishedBefore,
    };
  }, [layoutId, wizard]);

  if (!io) return <div className="p-6 text-sm">Unknown layout.</div>;
  if (!wizard) return <EmailBuilder io={io} />;
  const back = resumeNewEmailUrl(wizard);
  const emailName = wizard.name.trim() || "your new email";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex flex-wrap items-center gap-3 border-b bg-indigo-50 px-4 py-2.5 text-sm text-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200"
        data-testid="layout-for-new-email-banner"
      >
        <Mail className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1">
          {justPublished
            ? <>Layout published. Continue with <span className="font-medium">{emailName}</span>: it is chosen for you.</>
            : <>Designing the layout for <span className="font-medium">{emailName}</span>. Publish it, then continue with your email.</>}
        </span>
        {justPublished ? (
          <Button asChild size="sm" className="gap-1.5" data-testid="button-continue-to-email">
            <Link to={back}>Continue to my email <ArrowRight className="h-4 w-4" /></Link>
          </Button>
        ) : (
          <Button asChild size="sm" variant="ghost" className="gap-1.5" data-testid="button-back-to-email">
            <Link to={back}><ArrowLeft className="h-4 w-4" /> Back to my email</Link>
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1"><EmailBuilder io={io} /></div>
    </div>
  );
}
