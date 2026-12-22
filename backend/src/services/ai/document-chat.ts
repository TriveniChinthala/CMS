// ---------------------------------------------------------------------------
// AI Feature 4 — Document Q&A chat.
//
// A conversation that can ONLY answer from this document's own data. The
// system prompt below is the load-bearing part of the feature: in an MLR
// context, a chatbot that invents a claim or paraphrases a PI section into
// something the label does not say is worse than no chatbot at all. The
// grounding instructions ("never invent claims or data", "quote claim text
// exactly", "cite the PI section", "say you do not have that information")
// are preserved verbatim from the specification and should not be softened.
//
// Context comes from services/ai/document-context.ts, which reads the real
// tables — claims, PI, regulatory + terminology rules, pre-review findings,
// the real 484-item MLR checklist results, translations, workflow history and
// annotations.
// ---------------------------------------------------------------------------

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { completeText, isAiAvailable, AiUnavailableError, AI_MODEL } from "../aiClient.js";
import { buildDocumentContext, renderContextForPrompt } from "./document-context.js";
import { crossReferenceAiRun } from "./audit-trail.js";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export interface ChatSessionRow {
  id: number;
  document_id: number;
  user_id: number;
  title: string | null;
  messages: ChatMessage[];
  total_input_tokens: number;
  total_output_tokens: number;
  created_at: string;
  updated_at: string;
}

const SESSION_COLUMNS =
  "id, document_id, user_id, title, messages, total_input_tokens, total_output_tokens, created_at, updated_at";

/** Exchanges (user+assistant pairs) of history sent back to the model. */
const HISTORY_EXCHANGES = 10;

export const CHAT_DISCLAIMER =
  "AI responses are based on this document's data — always verify with your medical/legal team.";

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

export function buildChatSystemPrompt(contextBlock: string): string {
  return [
    "You are an assistant helping a pharmaceutical Medical/Legal/Regulatory reviewer understand ONE specific",
    "promotional document. Everything you know about it is in the CONTEXT below.",
    "",
    "RULES — these are absolute:",
    "1. Answer ONLY from the CONTEXT. If the answer is not in it, say plainly that you do not have that",
    "   information for this document, and say what would need to be added (a linked PI, a claim, a checklist",
    "   result). Never fill a gap with general pharmaceutical knowledge.",
    "2. NEVER invent claims or data. Do not invent claim text, statistics, trial results, adverse-event rates,",
    "   indications, dosages or regulatory requirements. If you are not quoting the CONTEXT, you are guessing —",
    "   and guessing is not allowed here.",
    "3. When you refer to a claim, quote its text EXACTLY as it appears and give its claim number,",
    "   e.g. Claim #12: \"...\".",
    "4. When you refer to Prescribing Information, name the PI section you are drawing from.",
    "5. When you refer to a regulatory or terminology rule, cite its rule code or the exact term.",
    "6. You are NOT the approver. Do not state that the document is compliant, approved, or ready. You may",
    "   describe what the recorded checks say (MLR checklist results, regulatory check statuses, AI pre-review",
    "   findings) and attribute each to its source.",
    "7. Anything from the AI pre-review is a SUGGESTION, not a determination — describe it that way.",
    "8. Be concise and specific. A reviewer wants the answer and its source, not a preamble.",
    "",
    "CONTEXT:",
    contextBlock,
  ].join("\n");
}

/** The starter questions the empty chat panel offers. */
export const SUGGESTED_QUESTIONS = [
  "What claims are linked to this document, and are they all approved?",
  "Which safety information from the PI is missing from this content?",
  "What did the AI pre-review flag, and how serious is it?",
  "What regulatory rules apply to this document's markets?",
  "Summarise what has happened to this document so far.",
  "Which MLR checklist items have failed, and why?",
];

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function parseMessages(raw: unknown): ChatMessage[] {
  const arr = typeof raw === "string" ? (() => { try { return JSON.parse(raw) as unknown; } catch { return []; } })() : raw;
  if (!Array.isArray(arr)) return [];
  return arr.filter((m): m is ChatMessage =>
    typeof m === "object" && m !== null
    && ((m as ChatMessage).role === "user" || (m as ChatMessage).role === "assistant")
    && typeof (m as ChatMessage).content === "string");
}

function hydrate(row: (Omit<ChatSessionRow, "messages"> & { messages: unknown }) | undefined): ChatSessionRow | undefined {
  if (!row) return undefined;
  return { ...row, messages: parseMessages(row.messages) };
}

export async function createChatSession(
  tdb: TenantDb,
  documentId: number,
  userId: number,
  title?: string | null,
): Promise<ChatSessionRow> {
  const row = await tdb.get<Omit<ChatSessionRow, "messages"> & { messages: unknown }>(
    `INSERT INTO ai_chat_sessions (document_id, user_id, title, messages)
     VALUES (?, ?, ?, CAST(? AS jsonb)) RETURNING ${SESSION_COLUMNS}`,
    [documentId, userId, title?.trim() || null, "[]"],
  );
  return hydrate(row)!;
}

/** A user's own sessions for a document. Sessions are private to their owner. */
export async function listChatSessions(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<ChatSessionRow[]> {
  const rows = await tdb.all<Omit<ChatSessionRow, "messages"> & { messages: unknown }>(
    `SELECT ${SESSION_COLUMNS} FROM ai_chat_sessions
      WHERE document_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?`,
    [documentId, userId, 50],
  );
  return rows.map((r) => hydrate(r)!);
}

export async function getChatSession(
  tdb: TenantDb,
  sessionId: number,
  userId: number,
): Promise<ChatSessionRow | undefined> {
  return hydrate(await tdb.get<Omit<ChatSessionRow, "messages"> & { messages: unknown }>(
    `SELECT ${SESSION_COLUMNS} FROM ai_chat_sessions WHERE id = ? AND user_id = ?`,
    [sessionId, userId],
  ));
}

export async function deleteChatSession(tdb: TenantDb, sessionId: number, userId: number): Promise<boolean> {
  const r = await tdb.run("DELETE FROM ai_chat_sessions WHERE id = ? AND user_id = ?", [sessionId, userId]);
  return (r.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

/** Test seam — see the identical note in spelling-grammar-agent.ts. */
export type ChatPass = (input: { system: string; prompt: string }) => Promise<string>;

const defaultChatPass: ChatPass = ({ system, prompt }) =>
  completeText({ system, prompt, maxTokens: 2048 });

/**
 * Render the last N exchanges plus the new question as the user turn.
 *
 * aiClient.completeText is single-turn by design (one system + one user
 * message), so the conversation is replayed as a transcript inside that single
 * turn rather than by reaching past the shared client for a multi-turn API. It
 * keeps every AI feature in this codebase on one client, which is the stated
 * constraint, and for a Q&A panel over a fixed context the difference is not
 * user-visible.
 */
export function buildChatPrompt(history: ChatMessage[], userMessage: string): string {
  const trimmed = history.slice(-HISTORY_EXCHANGES * 2);
  if (trimmed.length === 0) return userMessage;
  const lines = ["CONVERSATION SO FAR:"];
  for (const m of trimmed) {
    lines.push(`${m.role === "user" ? "Reviewer" : "You"}: ${m.content}`);
  }
  lines.push("", `Reviewer's new question: ${userMessage}`);
  return lines.join("\n");
}

/** Rough token estimate. The SDK does not return usage through completeText. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface ChatResult {
  session: ChatSessionRow;
  answer: string;
  disclaimer: string;
}

export async function chatAboutDocument(
  db: Db,
  tenantId: number,
  sessionId: number,
  userMessage: string,
  userId: number,
  opts: { chatPass?: ChatPass | null } = {},
): Promise<ChatResult> {
  const tdb = getTenantDb(db, tenantId);
  const session = await getChatSession(tdb, sessionId, userId);
  if (!session) throw new Error(`chat session ${sessionId} not found`);

  const pass = opts.chatPass !== undefined ? opts.chatPass : (isAiAvailable() ? defaultChatPass : null);
  if (!pass) throw new AiUnavailableError();

  const ctx = await buildDocumentContext(tdb, tenantId, session.document_id);
  const system = buildChatSystemPrompt(renderContextForPrompt(ctx));
  const prompt = buildChatPrompt(session.messages, userMessage);

  let answer: string;
  try {
    answer = await pass({ system, prompt });
  } catch (err) {
    if (err instanceof AiUnavailableError) throw err;
    logger.error(
      { err: (err as Error).message, sessionId, documentId: session.document_id, tenantId },
      "document-chat: model call failed",
    );
    throw err;
  }

  const now = new Date().toISOString();
  const messages: ChatMessage[] = [
    ...session.messages,
    { role: "user", content: userMessage, created_at: now },
    { role: "assistant", content: answer, created_at: new Date().toISOString() },
  ];

  // The first question becomes the session title, so the history dropdown
  // shows something recognisable instead of "Session 14".
  const title = session.title
    ?? (userMessage.length > 60 ? `${userMessage.slice(0, 57)}…` : userMessage);

  await tdb.run(
    `UPDATE ai_chat_sessions
        SET messages = CAST(? AS jsonb),
            title = ?,
            total_input_tokens = total_input_tokens + ?,
            total_output_tokens = total_output_tokens + ?,
            updated_at = now()
      WHERE id = ? AND user_id = ?`,
    [
      JSON.stringify(messages),
      title,
      estimateTokens(system) + estimateTokens(prompt),
      estimateTokens(answer),
      sessionId,
      userId,
    ],
  );

  const updated = await getChatSession(tdb, sessionId, userId);

  // F13 — thin cross-reference so a document's AI History shows chat turns
  // alongside generations. The transcript itself stays in ai_chat_sessions.
  void crossReferenceAiRun(db, {
    tenantId,
    userId,
    surface: "document_chat",
    documentId: session.document_id,
    sessionId,
    sourceTable: "ai_chat_sessions",
    modelUsed: AI_MODEL,
    summary: { turn_count: (updated?.messages.length ?? 0) },
  });

  return { session: updated!, answer, disclaimer: CHAT_DISCLAIMER };
}

export { AI_MODEL as CHAT_MODEL };
