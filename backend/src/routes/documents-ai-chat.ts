// AI Feature 4 — Document Q&A chat.
//
// Mounted at root, BEFORE documentsRouter (see routes/index.ts) so it claims
// /documents/:id/ai-chat/* first.
//
// Sessions are PRIVATE TO THEIR OWNER. Every query filters on user_id as well
// as the tenant scope: a reviewer's half-formed questions about a document are
// their working notes, not a shared artefact, and nothing in the spec asks for
// them to be shared. A user must still pass the normal document read check to
// open a session at all.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db as rawDb } from "../db/pg/index";
import { canRead, getUserRoleIds, type DocumentRow } from "../services/document";
import { isAiAvailable, AiUnavailableError } from "../services/aiClient";
import {
  createChatSession, listChatSessions, getChatSession, deleteChatSession,
  chatAboutDocument, SUGGESTED_QUESTIONS, CHAT_DISCLAIMER,
} from "../services/ai/document-chat";

const router: IRouter = Router();
router.use(requireUser);

const MAX_MESSAGE_LENGTH = 4000;

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, roleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  return doc;
}

router.get("/documents/:id/ai-chat/sessions", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  res.json({
    sessions: await listChatSessions(req.tenantDb!, doc.id, req.session.userId!),
    ai_available: isAiAvailable(),
    suggested_questions: SUGGESTED_QUESTIONS,
    disclaimer: CHAT_DISCLAIMER,
  });
});

router.post("/documents/:id/ai-chat/sessions", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const title = typeof req.body?.title === "string" ? req.body.title.slice(0, 200) : null;
  const session = await createChatSession(req.tenantDb!, doc.id, req.session.userId!, title);
  res.status(201).json({ session, suggested_questions: SUGGESTED_QUESTIONS, disclaimer: CHAT_DISCLAIMER });
});

router.get("/documents/:id/ai-chat/sessions/:sessionId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const sessionId = Number(req.params.sessionId);
  if (!Number.isFinite(sessionId)) { res.status(400).json({ error: "invalid_session_id" }); return; }
  const session = await getChatSession(req.tenantDb!, sessionId, req.session.userId!);
  if (!session || session.document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ session, disclaimer: CHAT_DISCLAIMER });
});

router.delete("/documents/:id/ai-chat/sessions/:sessionId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const sessionId = Number(req.params.sessionId);
  if (!Number.isFinite(sessionId)) { res.status(400).json({ error: "invalid_session_id" }); return; }
  const session = await getChatSession(req.tenantDb!, sessionId, req.session.userId!);
  if (!session || session.document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }
  await deleteChatSession(req.tenantDb!, sessionId, req.session.userId!);
  res.json({ ok: true });
});

router.post("/documents/:id/ai-chat/sessions/:sessionId/messages", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const sessionId = Number(req.params.sessionId);
  if (!Number.isFinite(sessionId)) { res.status(400).json({ error: "invalid_session_id" }); return; }
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!message || message.length > MAX_MESSAGE_LENGTH) {
    res.status(400).json({ error: "invalid_message" }); return;
  }
  const existing = await getChatSession(req.tenantDb!, sessionId, req.session.userId!);
  if (!existing || existing.document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }

  try {
    const result = await chatAboutDocument(rawDb, req.tenantId!, sessionId, message, req.session.userId!);
    res.json(result);
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: "AI features require API key configuration." });
      return;
    }
    throw err;
  }
});

export default router;
