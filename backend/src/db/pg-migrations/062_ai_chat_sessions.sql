-- ---------------------------------------------------------------------------
-- 062 — AI Document Q&A chat sessions (AI Feature 4).
--
-- One row per conversation, with the whole exchange in `messages` as a JSONB
-- array of { role, content, created_at }. The alternative — a messages table —
-- buys nothing here: a conversation is always read and written whole (the
-- prompt needs the recent history on every turn), is never queried across
-- sessions, and is trimmed to the last N exchanges anyway.
--
-- Token counters are cumulative per session so a tenant admin can see what the
-- feature actually costs, the same reason ai_precheck_runs records them.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_chat_sessions (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id         integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id             integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title               text,
  messages            jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_input_tokens  integer NOT NULL DEFAULT 0,
  total_output_tokens integer NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- A user opens their own sessions for one document; that is the only access
-- path, so it is the only index worth carrying.
CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_doc_user
  ON ai_chat_sessions(tenant_id, document_id, user_id, id DESC);
