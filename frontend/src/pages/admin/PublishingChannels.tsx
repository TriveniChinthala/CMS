import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPatch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  Send, Mail, Globe, Instagram, Linkedin, Facebook, Printer, Store,
  GraduationCap, Building, MessageSquare, FolderOpen, Settings2,
} from "lucide-react";

export interface PublishingChannel {
  id: number;
  channel_code: string;
  channel_name: string;
  channel_type: string;
  description: string | null;
  config: Record<string, unknown>;
  is_active: boolean;
  requires_format_conversion: boolean;
  output_format: string | null;
  max_file_size_mb: number | null;
  supported_content_types: string[];
  sort_order: number;
}

/**
 * Icons are chosen HERE rather than read from `publishing_channels.icon`.
 *
 * The column exists and round-trips, but rendering an arbitrary string from the
 * database as a component name means either a lookup table like this one anyway
 * or shipping the whole icon set to the client. Keyed on channel_code, with a
 * fall-back on channel_type so a tenant's own custom channel still gets
 * something sensible rather than a blank square.
 */
const CODE_ICONS: Record<string, React.ReactNode> = {
  clm: <Send className="h-5 w-5" />,
  email: <Mail className="h-5 w-5" />,
  website: <Globe className="h-5 w-5" />,
  social_instagram: <Instagram className="h-5 w-5" />,
  social_linkedin: <Linkedin className="h-5 w-5" />,
  social_facebook: <Facebook className="h-5 w-5" />,
  print: <Printer className="h-5 w-5" />,
  brand_portal: <Store className="h-5 w-5" />,
  lms: <GraduationCap className="h-5 w-5" />,
  crm: <Building className="h-5 w-5" />,
  whatsapp: <MessageSquare className="h-5 w-5" />,
  file_share: <FolderOpen className="h-5 w-5" />,
};

const TYPE_ICONS: Record<string, React.ReactNode> = {
  social: <Instagram className="h-5 w-5" />,
  email: <Mail className="h-5 w-5" />,
  print: <Printer className="h-5 w-5" />,
  portal: <Store className="h-5 w-5" />,
};

function channelIcon(c: PublishingChannel): React.ReactNode {
  return CODE_ICONS[c.channel_code] ?? TYPE_ICONS[c.channel_type] ?? <Send className="h-5 w-5" />;
}

const FORMAT_LABELS: Record<string, string> = {
  pdf: "PDF", jpeg: "JPEG", html: "HTML",
  html_zip: "HTML package (.zip)", scorm_zip: "SCORM package (.zip)",
};

export default function PublishingChannelsPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [editing, setEditing] = useState<PublishingChannel | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftConfig, setDraftConfig] = useState("{}");
  const [configError, setConfigError] = useState<string | null>(null);

  const q = useQuery({
    queryKey: ["admin", "publishing-channels"],
    queryFn: () => apiFetch<{ channels: PublishingChannel[] }>("/api/admin/publishing-channels"),
  });

  const patch = useMutation({
    mutationFn: (vars: { id: number; body: Record<string, unknown> }) =>
      apiPatch<PublishingChannel>(`/api/admin/publishing-channels/${vars.id}`, vars.body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["admin", "publishing-channels"] });
      // The publish dialog's channel list comes from a different endpoint that
      // reads the same rows; a disabled channel must disappear from it too.
      void qc.invalidateQueries({ queryKey: ["publish", "available-channels"] });
    },
    onError: (e: Error) => toast({ title: "Could not save channel", description: e.message, variant: "destructive" }),
  });

  function openEditor(c: PublishingChannel) {
    setEditing(c);
    setDraftName(c.channel_name);
    setDraftDescription(c.description ?? "");
    setDraftConfig(JSON.stringify(c.config ?? {}, null, 2));
    setConfigError(null);
  }

  function saveEditor() {
    if (!editing) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(draftConfig || "{}");
    } catch {
      setConfigError("Configuration must be valid JSON.");
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setConfigError("Configuration must be a JSON object.");
      return;
    }
    patch.mutate(
      { id: editing.id, body: { channel_name: draftName, description: draftDescription, config: parsed } },
      { onSuccess: () => setEditing(null) },
    );
  }

  const channels = q.data?.channels ?? [];
  const activeCount = channels.filter((c) => c.is_active).length;

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Send className="h-5 w-5" /> Publishing Channels
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Where approved material is allowed to go. {activeCount} of {channels.length} enabled.
          Disabling a channel removes it from the publish dialog; it never removes anything already
          published through it — the publication log is the record of what was in market.
        </p>
      </div>

      {q.isLoading && <Card className="p-4 text-sm text-muted-foreground">Loading…</Card>}
      {q.isError && (
        <Card className="p-4 text-sm text-destructive">
          Could not load channels: {(q.error as Error).message}
        </Card>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {channels.map((c) => (
          <Card
            key={c.id}
            className={c.is_active ? "p-4 space-y-3" : "p-4 space-y-3 opacity-60"}
            data-testid={`channel-card-${c.channel_code}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="mt-0.5 text-muted-foreground flex-shrink-0">{channelIcon(c)}</div>
                <div className="min-w-0">
                  <div className="font-medium text-sm truncate">{c.channel_name}</div>
                  <div className="text-xs text-muted-foreground font-mono">{c.channel_code}</div>
                </div>
              </div>
              <Switch
                checked={c.is_active}
                disabled={patch.isPending}
                onCheckedChange={(v) => patch.mutate({ id: c.id, body: { is_active: v } })}
                aria-label={`${c.is_active ? "Disable" : "Enable"} ${c.channel_name}`}
              />
            </div>

            {c.description && (
              <p className="text-xs text-muted-foreground leading-relaxed">{c.description}</p>
            )}

            <div className="flex flex-wrap gap-1.5">
              <Badge variant="secondary" className="text-[10px]">{c.channel_type}</Badge>
              {c.output_format && (
                <Badge variant="outline" className="text-[10px]">
                  {FORMAT_LABELS[c.output_format] ?? c.output_format}
                </Badge>
              )}
              {c.requires_format_conversion && (
                <Badge variant="outline" className="text-[10px]">converts</Badge>
              )}
              {c.max_file_size_mb != null && (
                <Badge variant="outline" className="text-[10px]">≤ {c.max_file_size_mb} MB</Badge>
              )}
            </div>

            <div className="text-xs text-muted-foreground">
              {c.supported_content_types.length === 0
                // The empty array is "no restriction", not "nothing" — see
                // channelSupportsContentType on the server.
                ? "Accepts any content type"
                : `Content types: ${c.supported_content_types.join(", ")}`}
            </div>

            <Button variant="outline" size="sm" className="w-full" onClick={() => openEditor(c)}>
              <Settings2 className="h-3.5 w-3.5 mr-1.5" /> Configure
            </Button>
          </Card>
        ))}
      </div>

      <Dialog open={editing !== null} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Configure {editing?.channel_name}</DialogTitle>
            <DialogDescription>
              The channel code <span className="font-mono">{editing?.channel_code}</span> cannot be
              changed — integrations and the publish engine key off it.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="channel-name">Display name</Label>
              <Input
                id="channel-name"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-description">Description</Label>
              <Textarea
                id="channel-description"
                rows={3}
                value={draftDescription}
                onChange={(e) => setDraftDescription(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-config">Configuration (JSON)</Label>
              <Textarea
                id="channel-config"
                rows={6}
                className="font-mono text-xs"
                value={draftConfig}
                onChange={(e) => { setDraftConfig(e.target.value); setConfigError(null); }}
              />
              {configError && <p className="text-xs text-destructive">{configError}</p>}
              <p className="text-xs text-muted-foreground">
                Endpoint and credential settings for this channel. Stored per tenant.
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={saveEditor} disabled={patch.isPending}>
              {patch.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
