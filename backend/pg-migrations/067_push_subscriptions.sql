-- ---------------------------------------------------------------------------
-- 067 — Web Push subscriptions (Roadmap #17, Mobile PWA)
--
-- One row per (user, browser/device). A person who installs the PWA on their
-- phone AND allows notifications in their desktop browser has two rows, and
-- both must be pushed to — which is why the key is (tenant_id, endpoint) and
-- not (tenant_id, user_id).
--
-- The shape is dictated by the Web Push API: a browser's PushSubscription
-- serialises to { endpoint, keys: { p256dh, auth } }, and all three are needed
-- to encrypt a message for that subscription (RFC 8291). They are stored as
-- given rather than reshaped, so the row can be handed straight to web-push.
--
-- These are NOT secrets of ours. `p256dh` is the browser's PUBLIC key and
-- `auth` is a per-subscription salt the browser generated; both are useless
-- without the push service also accepting a VAPID signature made with OUR
-- private key, which lives in the environment (VAPID_PRIVATE_KEY) and never in
-- this table. So they are stored in the clear, unlike the webhook secret in
-- migration 066 — an encrypted-at-rest column here would be ceremony, not
-- security.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    text    NOT NULL,
  keys_p256dh text    NOT NULL,
  keys_auth   text    NOT NULL,
  -- Useful when a delivery starts failing and an admin asks "which device is
  -- that?". Nullable: the browser is not obliged to send one.
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  -- Re-subscribing from the same browser produces the same endpoint. That is an
  -- update of the keys (they rotate when a subscription is renewed), never a
  -- second row that would double every notification.
  UNIQUE (tenant_id, endpoint)
);

-- Every push read is "the subscriptions belonging to these users".
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(tenant_id, user_id);
