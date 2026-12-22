import { useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { ImagePlus, LifeBuoy, Loader2, Send, X } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";

const ISSUE_TYPES = [
  { value: "bug", label: "Bug" },
  { value: "feature", label: "Feature Request" },
  { value: "other", label: "Other" },
] as const;

const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;
const SCREENSHOT_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export function RaiseRequestButton({ collapsed = false }: { collapsed?: boolean }) {
  const [open, setOpen] = useState(false);
  const [issueType, setIssueType] = useState<string>("bug");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { user } = useAuth();
  const { toast } = useToast();
  const location = useLocation();

  const setScreenshotFile = (f: File | null) => {
    setPreviewUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return f ? URL.createObjectURL(f) : null;
    });
    setScreenshot(f);
  };

  const pickScreenshot = (f: File | null) => {
    if (!f) { setScreenshotFile(null); return; }
    if (!SCREENSHOT_TYPES.includes(f.type)) {
      toast({ title: "Screenshot must be an image (PNG, JPG, WebP or GIF)", variant: "destructive" });
      return;
    }
    if (f.size > SCREENSHOT_MAX_BYTES) {
      toast({ title: "Screenshot too large (max 5 MB)", variant: "destructive" });
      return;
    }
    setScreenshotFile(f);
  };

  const submitMu = useMutation({
    mutationFn: () => {
      const fd = new FormData();
      fd.append("issue_type", issueType);
      if (subject.trim()) fd.append("subject", subject.trim());
      fd.append("message", message.trim());
      fd.append("page_url", window.location.origin + location.pathname);
      if (screenshot) fd.append("screenshot", screenshot, screenshot.name);
      return apiFetch<{ ok: boolean }>("/api/support-requests", {
        method: "POST",
        headers: {},
        body: fd,
      });
    },
    onSuccess: () => {
      toast({ title: "Request submitted" });
      setOpen(false);
      setIssueType("bug");
      setSubject("");
      setMessage("");
      setScreenshotFile(null);
    },
    onError: () => {
      toast({ title: "Failed to submit request", variant: "destructive" });
    },
  });

  return (
    <>
      {collapsed ? (
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setOpen(true)}
              className="sidebar-nav-item w-full justify-start gap-2 text-xs text-muted-foreground h-9 px-3"
              aria-label="Raise a Request"
              data-testid="button-raise-request"
            >
              <LifeBuoy className="h-3.5 w-3.5 flex-shrink-0" />
              <span className="sidebar-label">Raise a Request</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent
            side="right"
            align="center"
            sideOffset={10}
            className="border border-border bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground shadow-md"
          >
            Raise a Request
          </TooltipContent>
        </Tooltip>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setOpen(true)}
          className="sidebar-nav-item w-full justify-start gap-2 text-xs text-muted-foreground h-9 px-3"
          aria-label="Raise a Request"
          data-testid="button-raise-request"
        >
          <LifeBuoy className="h-3.5 w-3.5 flex-shrink-0" />
          <span className="sidebar-label">Raise a Request</span>
        </Button>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Raise a Request</DialogTitle>
            <DialogDescription>
              Report a bug or request a feature. Your details below will be included.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* Read-only submitter details */}
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs space-y-0.5">
              <div>
                <span className="text-muted-foreground">Name: </span>
                <span className="font-medium">{user?.effective_display_name ?? user?.name ?? "-"}</span>
              </div>
              <div>
                <span className="text-muted-foreground">Email: </span>
                <span className="font-medium">{user?.email ?? "-"}</span>
              </div>
              <div>
                <span className="text-muted-foreground">Role: </span>
                <span className="font-medium">{(user?.roles ?? []).join(", ") || "-"}</span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Issue type</label>
              <Select value={issueType} onValueChange={setIssueType}>
                <SelectTrigger data-testid="select-issue-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ISSUE_TYPES.map((t) => (
                    <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Subject <span className="text-muted-foreground font-normal">(optional)</span></label>
              <Input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Short summary"
                maxLength={200}
                data-testid="input-request-subject"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Description</label>
              <Textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Describe the bug or the feature you'd like…"
                rows={5}
                data-testid="textarea-request-message"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Screenshot <span className="text-muted-foreground font-normal">(optional)</span></label>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  pickScreenshot(e.target.files?.[0] ?? null);
                  e.target.value = "";
                }}
                data-testid="input-request-screenshot"
              />
              {screenshot ? (
                <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs">
                  <img
                    src={previewUrl ?? undefined}
                    alt="Screenshot preview"
                    className="h-10 w-10 rounded object-cover border border-border"
                  />
                  <span className="flex-1 truncate">{screenshot.name}</span>
                  <button
                    type="button"
                    onClick={() => setScreenshotFile(null)}
                    className="text-muted-foreground hover:text-foreground"
                    aria-label="Remove screenshot"
                    data-testid="button-remove-screenshot"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="gap-2 text-xs"
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="button-attach-screenshot"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  Attach screenshot
                </Button>
              )}
              <p className="text-[11px] text-muted-foreground">PNG, JPG, WebP or GIF - max 5 MB.</p>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={submitMu.isPending}>
              Cancel
            </Button>
            <Button
              onClick={() => submitMu.mutate()}
              disabled={submitMu.isPending || !message.trim()}
              className="gap-2"
              data-testid="button-submit-request"
            >
              {submitMu.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Submit
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
