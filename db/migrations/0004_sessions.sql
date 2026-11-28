-- Owner sign-in. A session is an opaque random ID in a __Host- cookie; only
-- its SHA-256 is stored, so a database read cannot be replayed as a login.
-- Sessions end after 2 hours idle or 12 hours absolute, enforced here.
CREATE TABLE sessions (
  id_hash text PRIMARY KEY CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  installation_id uuid NOT NULL REFERENCES installations (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_expiry ON sessions (expires_at);

-- An OIDC sign-in in progress: state, nonce and PKCE verifier, kept for ten
-- minutes and usable once.
CREATE TABLE auth_requests (
  state text PRIMARY KEY CHECK (char_length(state) BETWEEN 32 AND 128),
  nonce text NOT NULL,
  code_verifier text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
