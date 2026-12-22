-- MLR Review — Postgres schema.
-- Mirrors the CREATE TABLE statements run by the application's init_db().
-- Apply manually if you provision the database before first start.

-- Mutable live job state.
CREATE TABLE IF NOT EXISTS review_job (
    review_id      TEXT PRIMARY KEY,
    material_type  TEXT NOT NULL,
    document_name  TEXT NOT NULL,
    status         TEXT NOT NULL,
    progress_done  INTEGER NOT NULL DEFAULT 0,
    progress_total INTEGER NOT NULL DEFAULT 0,
    report         JSONB,
    error          TEXT,
    created_at     TEXT NOT NULL,
    completed_at   TEXT
);

-- Immutable, append-only audit log (tamper-evident via prev_hash/row_hash).
CREATE TABLE IF NOT EXISTS audit_log (
    id          BIGSERIAL PRIMARY KEY,
    review_id   TEXT NOT NULL,
    event_type  TEXT NOT NULL,
    payload     JSONB NOT NULL,
    created_at  TEXT NOT NULL,
    prev_hash   TEXT NOT NULL,
    row_hash    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_review_idx ON audit_log (review_id);
