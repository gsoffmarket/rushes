-- Control plane: the single authority for which worker may act for a
-- production, which tasks exist, and which results are canonical. Workers and
-- Box hold copies; only rows committed here count.

CREATE TABLE installations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('owner', 'demo')),
  owner_issuer text CHECK (char_length(owner_issuer) <= 512),
  owner_subject text CHECK (char_length(owner_subject) <= 512),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((mode = 'owner') = (owner_issuer IS NOT NULL AND owner_subject IS NOT NULL)),
  UNIQUE (owner_issuer, owner_subject)
);

CREATE TABLE productions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  installation_id uuid NOT NULL REFERENCES installations (id),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 64),
  source_root_item_id text NOT NULL CHECK (char_length(source_root_item_id) <= 64),
  output_root_item_id text NOT NULL CHECK (char_length(output_root_item_id) <= 64),
  language text NOT NULL DEFAULT 'en' CHECK (char_length(language) <= 16),
  -- The generation of the only worker allowed to commit. Fencing increments it.
  worker_generation integer NOT NULL DEFAULT 0 CHECK (worker_generation >= 0),
  revision integer NOT NULL DEFAULT 1,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_root_item_id <> output_root_item_id),
  UNIQUE (installation_id, slug),
  UNIQUE (id, installation_id)
);

CREATE TABLE workers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  generation integer NOT NULL CHECK (generation > 0),
  sprite_name text NOT NULL CHECK (char_length(sprite_name) <= 128),
  state text NOT NULL CHECK (state IN ('provisioning', 'active', 'fenced', 'retired')),
  bundle_digest text NOT NULL CHECK (bundle_digest ~ '^[0-9a-f]{64}$'),
  bootstrap_nonce_hash text CHECK (bootstrap_nonce_hash ~ '^[0-9a-f]{64}$'),
  fault_kind text CHECK (fault_kind IN ('induced', 'stale_lease', 'provision_failed')),
  last_heartbeat_at timestamptz,
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  UNIQUE (production_id, generation),
  UNIQUE (sprite_name)
);
CREATE INDEX workers_active_lease ON workers (lease_expires_at) WHERE state = 'active';

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  installation_id uuid NOT NULL,
  production_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PREPARE', 'WATCH_SCAN', 'REPLAN', 'DELIVER', 'RETRY')),
  state text NOT NULL CHECK (state IN (
    'queued', 'provisioning', 'running', 'waiting_provider', 'recovering', 'pausing', 'paused',
    'blocked', 'delivering', 'cancelling', 'completed', 'partial', 'failed', 'cancelled')),
  predecessor_job_id uuid REFERENCES jobs (id),
  budget_limit_usd numeric(18, 6) NOT NULL CHECK (budget_limit_usd >= 0),
  error_code text CHECK (char_length(error_code) <= 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  FOREIGN KEY (production_id, installation_id) REFERENCES productions (id, installation_id),
  UNIQUE (id, production_id)
);
-- One heavy job at a time per installation.
CREATE UNIQUE INDEX jobs_one_active_per_installation ON jobs (installation_id)
  WHERE state NOT IN ('completed', 'partial', 'failed', 'cancelled');

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  job_id uuid NOT NULL,
  production_id uuid NOT NULL,
  operation_type text NOT NULL CHECK (operation_type ~ '^[A-Z_]{2,32}$'),
  operation_key text NOT NULL CHECK (operation_key ~ '^[0-9a-f]{64}$'),
  input jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN (
    'pending', 'leased', 'waiting_provider', 'retry_scheduled', 'blocked',
    'succeeded', 'failed', 'skipped', 'cancelled')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts integer NOT NULL DEFAULT 6 CHECK (max_attempts BETWEEN 1 AND 20),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token_hash text CHECK (lease_token_hash ~ '^[0-9a-f]{64}$'),
  lease_generation integer,
  lease_expires_at timestamptz,
  operation_id uuid,
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, production_id) REFERENCES jobs (id, production_id),
  UNIQUE (job_id, operation_key),
  UNIQUE (id, job_id),
  CHECK ((state IN ('leased', 'waiting_provider')) = (lease_token_hash IS NOT NULL))
);
CREATE INDEX tasks_ready ON tasks (job_id, next_attempt_at)
  WHERE state IN ('pending', 'retry_scheduled', 'leased', 'waiting_provider');

CREATE TABLE task_dependencies (
  job_id uuid NOT NULL,
  task_id uuid NOT NULL,
  depends_on_id uuid NOT NULL,
  PRIMARY KEY (task_id, depends_on_id),
  FOREIGN KEY (task_id, job_id) REFERENCES tasks (id, job_id),
  FOREIGN KEY (depends_on_id, job_id) REFERENCES tasks (id, job_id),
  CHECK (task_id <> depends_on_id)
);
CREATE INDEX task_dependencies_reverse ON task_dependencies (depends_on_id);

-- A canonical result. At most one per production and operation key, so a
-- retried or duplicated attempt can never produce a second visible result.
CREATE TABLE operations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  operation_key text NOT NULL CHECK (operation_key ~ '^[0-9a-f]{64}$'),
  operation_type text NOT NULL,
  output jsonb NOT NULL,
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  receipt_box_item_id text CHECK (char_length(receipt_box_item_id) <= 64),
  receipt_sha256 text CHECK (receipt_sha256 ~ '^[0-9a-f]{64}$'),
  worker_id uuid NOT NULL REFERENCES workers (id),
  generation integer NOT NULL,
  invalidated_at timestamptz,
  invalidated_reason text,
  committed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (production_id, operation_key)
);
ALTER TABLE tasks ADD FOREIGN KEY (operation_id) REFERENCES operations (id);

-- Every paid external call is recorded before and after it is sent, so a
-- replacement worker can look up an acknowledged request instead of paying
-- for it twice.
CREATE TABLE provider_requests (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  task_id uuid NOT NULL REFERENCES tasks (id),
  attempt integer NOT NULL,
  provider text NOT NULL CHECK (provider IN ('assemblyai', 'model', 'box')),
  operation text NOT NULL CHECK (char_length(operation) <= 64),
  external_id text CHECK (char_length(external_id) <= 256),
  status text NOT NULL CHECK (status IN ('sending', 'acknowledged', 'completed', 'failed', 'ambiguous')),
  estimated_usd numeric(18, 6) NOT NULL DEFAULT 0 CHECK (estimated_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, attempt, operation)
);
CREATE INDEX provider_requests_open ON provider_requests (task_id) WHERE status IN ('sending', 'acknowledged', 'ambiguous');

CREATE TABLE supervisor_leases (
  lease_key text PRIMARY KEY,
  holder_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  fencing_counter bigint NOT NULL DEFAULT 1
);

CREATE TABLE events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  production_id uuid NOT NULL REFERENCES productions (id),
  job_id uuid REFERENCES jobs (id),
  task_id uuid REFERENCES tasks (id),
  worker_generation integer,
  type text NOT NULL CHECK (type ~ '^[a-z_]+\.[a-z_]+$'),
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_by_production ON events (production_id, seq);
