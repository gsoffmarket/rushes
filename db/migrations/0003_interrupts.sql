-- A deliberate worker interruption requested from the app (the demo's
-- recovery scenario). The web app records the request; only the supervisor,
-- which holds the Sprites credential, acts on it. Each request is handled
-- once and is labelled induced in every event it causes.
CREATE TABLE worker_interrupts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  handled_at timestamptz,
  outcome text CHECK (char_length(outcome) <= 300)
);
CREATE UNIQUE INDEX worker_interrupts_one_pending ON worker_interrupts (production_id) WHERE handled_at IS NULL;
