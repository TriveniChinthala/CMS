import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, MessageSquare, Plus, Send, Sparkles, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { cn } from "@/lib/utils";
import Markdown from "@/components/ai/markdown";

// ---------------------------------------------------------------------------
// AI Feature 4 — Document Q&A chat.
//
// A floating "Ask AI" button on the document detail page opens a slide-out
// panel. The disclaimer at the bottom is permanent and not dismissible: the
// answers are grounded in this document's data, but a reviewer is still the
// one accountable for what ships.
// ---------------------------------------------------------------------------

interface ChatMessage { role: "user" | "assistant"; content: string; created_at: string }
interface ChatSession {
  id: number;
  document_id: number;
  title: string | null;
  messages: ChatMessage[];
  total_input_tokens: number;
  total_output_tokens: number;
  created_at: string;
  updated_at: string;
}
interface SessionsResponse {
  sessions: ChatSession[];
  ai_available: boolean;
  suggested_questions: string[];
  disclaimer: string;
}

export default function DocumentChat({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const sessionsQ = useQuery({
    queryKey: ["ai-chat", documentId, "sessions"],
    queryFn: () => apiFetch<SessionsResponse>(`/api/documents/${documentId}/ai-chat/sessions`),
    enabled: open,
  });

  const sessions = sessionsQ.data?.sessions ?? [];
  const active = sessions.find((s) => s.id === activeId) ?? sessions[0] ?? null;
  const aiOff = sessionsQ.data ? !sessionsQ.data.ai_available : false;

  const invalidate = () => qc.invalidateQueries({ queryKey: ["ai-chat", documentId] });

  useEffect(() => {
    if (open && sessions.length === 0 && sessionsQ.isSuccess) newSessionMut.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionsQ.isSuccess, sessions.length]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [active?.messages.length, open]);

  const newSessionMut = useMutation({
    mutationFn: () => apiPost<{ session: ChatSession }>(`/api/documents/${documentId}/ai-chat/sessions`, {}),
    onSuccess: (r) => { setActiveId(r.session.id); setError(null); invalidate(); },
    onError: (e: Error) => setError(e.message),
  });

  const sendMut = useMutation({
    mutationFn: (message: string) => {
      if (!active) throw new Error("No chat session is open.");
      return apiPost<{ session: ChatSession; answer: string }>(
        `/api/documents/${documentId}/ai-chat/sessions/${active.id}/messages`,
        { message },
      );
    },
    onSuccess: () => { setDraft(""); setError(null); invalidate(); },
    onError: (e: Error) => setError(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/documents/${documentId}/ai-chat/sessions/${id}`),
    onSuccess: () => { setActiveId(null); invalidate(); },
    onError: (e: Error) => setError(e.message),
  });

  const send = (text: string) => {
    const t = text.trim();
    if (!t || sendMut.isPending || !active) return;
    sendMut.mutate(t);
  };

  if (!open) {
    return (
      // The positioning lives on a WRAPPER, not on the Button.
      //
      // `Button` carries `hover-elevate`, and that utility sets
      // `position: relative` from a CSS layer that outranks Tailwind's `fixed`
      // utility (see .hover-elevate in index.css). The result was a
      // `bottom-6 right-6` button resolving as relative — it rendered half off
      // the LEFT edge of the screen at every viewport width. Putting the
      // `fixed` on a plain div sidesteps the precedence fight entirely.
      //
      // The bottom offset respects the iOS home-indicator inset, so on a phone
      // the trigger is not sitting underneath the system gesture bar.
      <div
        className="fixed right-4 z-40 sm:right-6"
        style={{ bottom: "calc(1rem + env(safe-area-inset-bottom))" }}
      >
        <Button
          onClick={() => setOpen(true)}
          className="gap-1.5 shadow-lg rounded-full h-11 px-5"
          data-testid="button-ask-ai"
        >
          <Sparkles className="h-4 w-4" /> Ask AI
        </Button>
      </div>
    );
  }

  const messages = active?.messages ?? [];

  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full sm:w-[440px] bg-card border-l border-border shadow-2xl flex flex-col" data-testid="document-chat-panel">
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border">
        <div className="flex items-center gap-1.5 min-w-0">
          <Sparkles className="h-4 w-4 text-violet-600 shrink-0" />
          <h3 className="text-sm font-semibold truncate">Ask AI about this document</h3>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button size="icon" variant="ghost" className="h-7 w-7" title="New conversation"
            disabled={newSessionMut.isPending} onClick={() => newSessionMut.mutate()}>
            <Plus className="h-4 w-4" />
          </Button>
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setOpen(false)}>
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {sessions.length > 1 && (
        <div className="px-4 py-2 border-b border-border flex items-center gap-2">
          <Select value={String(active?.id ?? "")} onValueChange={(v) => setActiveId(Number(v))}>
            <SelectTrigger className="h-8 text-xs flex-1"><SelectValue placeholder="Conversation" /></SelectTrigger>
            <SelectContent>
              {sessions.map((s) => (
                <SelectItem key={s.id} value={String(s.id)}>
                  {s.title ?? `Conversation ${s.id}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {active && (
            <Button size="icon" variant="ghost" className="h-8 w-8 text-destructive"
              title="Delete this conversation" onClick={() => deleteMut.mutate(active.id)}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      )}

      {aiOff && (
        <div className="m-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          AI features require API key configuration. Ask your administrator to set an Anthropic API key.
        </div>
      )}

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
        {messages.length === 0 ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Ask anything about this document. Answers come only from its own data — its claims, linked
              Prescribing Information, regulatory and terminology rules, checklist results, review history
              and reviewer annotations.
            </p>
            <div className="space-y-1.5">
              {(sessionsQ.data?.suggested_questions ?? []).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => send(q)}
                  disabled={aiOff || !active || sendMut.isPending}
                  className="w-full text-left text-xs rounded-md border border-border px-3 py-2 hover:bg-muted disabled:opacity-50"
                >
                  <MessageSquare className="h-3 w-3 inline mr-1.5 text-muted-foreground" />
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m, i) => (
            <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
              <div className={cn(
                "rounded-lg px-3 py-2 max-w-[92%]",
                m.role === "user" ? "bg-primary text-primary-foreground" : "bg-muted",
              )}>
                {m.role === "user"
                  ? <p className="text-sm whitespace-pre-wrap">{m.content}</p>
                  : <Markdown text={m.content} />}
              </div>
            </div>
          ))
        )}
        {sendMut.isPending && (
          <div className="flex justify-start">
            <div className="rounded-lg px-3 py-2 bg-muted flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading this document…
            </div>
          </div>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>

      <div className="border-t border-border p-3 space-y-2">
        <div className="flex items-end gap-2">
          <Textarea
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(draft); }
            }}
            placeholder="Ask about claims, safety, rules, history…"
            disabled={aiOff || !active}
            className="resize-none text-sm"
            data-testid="input-chat-message"
          />
          <Button size="icon" className="h-9 w-9 shrink-0"
            disabled={aiOff || !active || !draft.trim() || sendMut.isPending}
            onClick={() => send(draft)}>
            {sendMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground leading-snug">
          {sessionsQ.data?.disclaimer
            ?? "AI responses are based on document data — always verify with your medical/legal team."}
        </p>
      </div>
    </div>
  );
}
