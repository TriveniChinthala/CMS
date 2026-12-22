import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AtSign, Loader2, MessageSquare, Send } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

interface CommentRow {
  id: number;
  user_id: number;
  body: string;
  mentions_json: string;
  created_at: string;
  author_name: string | null;
  author_email: string;
}

interface PickerUser {
  id: number;
  name: string;
  email: string;
}

/** Render "@[Name](id)" tokens as highlighted mention chips. */
function renderBody(body: string) {
  const parts: React.ReactNode[] = [];
  const re = /@\[([^\]]+)\]\((\d+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(body)) !== null) {
    if (m.index > last) parts.push(<span key={key++}>{body.slice(last, m.index)}</span>);
    parts.push(
      <span
        key={key++}
        className="inline-flex items-center rounded bg-indigo-50 text-indigo-700 border border-indigo-200 px-1 py-0 text-[13px] font-medium"
      >
        @{m[1]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < body.length) parts.push(<span key={key++}>{body.slice(last)}</span>);
  return parts;
}

function initials(name: string | null, email: string): string {
  const src = (name ?? "").trim() || email;
  return src
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]!.toUpperCase())
    .join("");
}

export function CommentsTab({ documentId, isWithdrawn = false }: { documentId: number; isWithdrawn?: boolean }) {
  const qc = useQueryClient();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  // Mention tokens the user has actually inserted: id → display name.
  // @-autocomplete state
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionAnchor, setMentionAnchor] = useState(0); // index of "@" in draft
  const [highlightIdx, setHighlightIdx] = useState(0);

  const commentsQ = useQuery<CommentRow[]>({
    queryKey: ["document-comments", documentId],
    queryFn: () => apiFetch(`/api/documents/${documentId}/comments`),
  });

  const usersQ = useQuery<PickerUser[]>({
    queryKey: ["users-picker"],
    queryFn: () => apiFetch("/api/users"),
    staleTime: 60_000,
  });

  const suggestions = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const list = usersQ.data ?? [];
    const filtered = q
      ? list.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      : list;
    return filtered.slice(0, 8);
  }, [mentionQuery, usersQ.data]);

  useEffect(() => setHighlightIdx(0), [mentionQuery]);

  const postM = useMutation({
    // Mentions are derived server-side from @[Name](id) tokens in the body.
    mutationFn: (payload: { body: string }) =>
      apiFetch(`/api/documents/${documentId}/comments`, {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      setDraft("");
      setMentionQuery(null);
      qc.invalidateQueries({ queryKey: ["document-comments", documentId] });
    },
    onError: (e: Error) => toast({ title: "Could not post comment", description: e.message, variant: "destructive" }),
  });

  /** Detect an active "@query" immediately before the caret. */
  function updateMentionState(value: string, caret: number) {
    const upto = value.slice(0, caret);
    const at = upto.lastIndexOf("@");
    if (at === -1) { setMentionQuery(null); return; }
    // "@" must be at start or preceded by whitespace, and not inside an inserted token.
    if (at > 0 && !/\s/.test(upto[at - 1]!)) { setMentionQuery(null); return; }
    const q = upto.slice(at + 1);
    // Stop suggesting if the query contains a line break or gets long without a match.
    if (/[\n\]]/.test(q) || q.length > 40) { setMentionQuery(null); return; }
    setMentionAnchor(at);
    setMentionQuery(q);
  }

  function insertMention(u: PickerUser) {
    const ta = textareaRef.current;
    const caret = ta ? ta.selectionStart : draft.length;
    const token = `@[${u.name || u.email}](${u.id})`;
    const next = draft.slice(0, mentionAnchor) + token + " " + draft.slice(caret);
    setDraft(next);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      if (ta) {
        const pos = mentionAnchor + token.length + 1;
        ta.focus();
        ta.setSelectionRange(pos, pos);
      }
    });
  }

  function submit() {
    const body = draft.trim();
    if (!body) return;
    postM.mutate({ body });
  }

  const showDropdown = mentionQuery !== null && suggestions.length > 0;

  return (
    <Card className="p-4 space-y-4" data-testid="comments-tab">
      <div className="flex items-center gap-2">
        <MessageSquare className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">Comments</h3>
        {commentsQ.data && commentsQ.data.length > 0 && (
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted border">{commentsQ.data.length}</span>
        )}
      </div>

      {/* Thread */}
      {commentsQ.isLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-6 justify-center">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading comments…
        </div>
      ) : commentsQ.isError ? (
        <div className="text-sm text-destructive py-6 text-center border border-dashed rounded-md">
          Failed to load comments.{" "}
          <button type="button" className="underline" onClick={() => commentsQ.refetch()}>
            Retry
          </button>
        </div>
      ) : (commentsQ.data ?? []).length === 0 ? (
        <div className="text-sm text-muted-foreground py-6 text-center border border-dashed rounded-md">
          No comments yet. Start the discussion - type <b>@</b> to mention a colleague.
        </div>
      ) : (
        <ul className="space-y-3">
          {(commentsQ.data ?? []).map((c) => (
            <li key={c.id} className="flex gap-3" data-testid={`comment-${c.id}`}>
              <div className="h-8 w-8 shrink-0 rounded-full bg-indigo-100 text-indigo-700 flex items-center justify-center text-xs font-semibold">
                {initials(c.author_name, c.author_email)}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="text-sm font-medium">{c.author_name ?? c.author_email}</span>
                  <span className="text-[11px] text-muted-foreground">{new Date(c.created_at + "Z").toLocaleString()}</span>
                </div>
                <div className="text-sm whitespace-pre-wrap break-words mt-0.5">{renderBody(c.body)}</div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Composer — hidden for withdrawn docs, backend also rejects the POST */}
      {!isWithdrawn && (
      <div className="relative">
        <Textarea
          ref={textareaRef}
          value={draft}
          rows={3}
          placeholder="Write a comment… type @ to mention someone"
          data-testid="comment-input"
          onChange={(e) => {
            setDraft(e.target.value);
            updateMentionState(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={(e) => {
            if (showDropdown) {
              if (e.key === "ArrowDown") { e.preventDefault(); setHighlightIdx((i) => Math.min(i + 1, suggestions.length - 1)); return; }
              if (e.key === "ArrowUp") { e.preventDefault(); setHighlightIdx((i) => Math.max(i - 1, 0)); return; }
              if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); insertMention(suggestions[highlightIdx]!); return; }
              if (e.key === "Escape") { setMentionQuery(null); return; }
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
          }}
          onClick={(e) => updateMentionState(draft, (e.target as HTMLTextAreaElement).selectionStart)}
        />
        {showDropdown && (
          <div
            className="absolute left-0 bottom-full mb-1 w-80 max-h-64 overflow-auto rounded-md border bg-popover shadow-md z-50"
            data-testid="mention-dropdown"
          >
            <div className="px-2 py-1.5 text-[11px] text-muted-foreground flex items-center gap-1 border-b">
              <AtSign className="h-3 w-3" /> Mention a user
            </div>
            {suggestions.map((u, i) => (
              <button
                key={u.id}
                type="button"
                className={cn(
                  "w-full text-left px-2.5 py-1.5 text-sm flex flex-col hover:bg-accent",
                  i === highlightIdx && "bg-accent",
                )}
                onMouseEnter={() => setHighlightIdx(i)}
                onMouseDown={(e) => { e.preventDefault(); insertMention(u); }}
                data-testid={`mention-option-${u.id}`}
              >
                <span className="font-medium">{u.name || u.email}</span>
                <span className="text-[11px] text-muted-foreground">{u.email}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex justify-between items-center mt-2">
          <span className="text-[11px] text-muted-foreground">Mentioned users are notified by email and in-app.</span>
          <Button size="sm" onClick={submit} disabled={postM.isPending || !draft.trim()} data-testid="button-post-comment">
            {postM.isPending ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Send className="h-3.5 w-3.5 mr-1.5" />}
            Post
          </Button>
        </div>
      </div>
      )}
    </Card>
  );
}
