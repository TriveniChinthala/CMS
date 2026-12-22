-- Shared session store: express-session was falling back to its built-in
-- MemoryStore (no `store` option was ever configured), which only lives in
-- one Node process's RAM. Behind a load balancer with more than one backend
-- instance, a request landing on an instance that didn't create the session
-- sees no session at all. This table lets every instance read and write the
-- same session state via connect-pg-simple, using the schema its own docs
-- specify verbatim (table/column names are not configurable without also
-- overriding them in the connect-pg-simple options, so keep them as-is).
CREATE TABLE IF NOT EXISTS "session" (
  "sid" varchar NOT NULL COLLATE "default",
  "sess" json NOT NULL,
  "expire" timestamp(6) NOT NULL
);

ALTER TABLE "session" DROP CONSTRAINT IF EXISTS "session_pkey";
ALTER TABLE "session" ADD CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE;

CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
