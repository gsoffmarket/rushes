-- A barrier edge lets the waiting task run once its prerequisite ends, even
-- if it failed: one unreadable source must not stop scene matching.
ALTER TABLE task_dependencies ADD COLUMN tolerates_failure boolean NOT NULL DEFAULT false;

-- Editorial data: what the footage is, what was said, which passages serve
-- which scene, and what was delivered. Version rows are immutable; a change
-- adds a revision and moves a pointer.

CREATE TABLE consents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  providers text[] NOT NULL CHECK (cardinality(providers) > 0),
  statement text NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 1000),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX consents_one_active ON consents (production_id) WHERE revoked_at IS NULL;

CREATE TABLE brief_revisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  revision_number integer NOT NULL CHECK (revision_number > 0),
  raw_text text NOT NULL CHECK (char_length(raw_text) BETWEEN 1 AND 65536),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (production_id, revision_number),
  UNIQUE (id, production_id)
);
ALTER TABLE productions ADD COLUMN active_brief_revision_id uuid REFERENCES brief_revisions (id);

CREATE TABLE scenes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  brief_revision_id uuid NOT NULL REFERENCES brief_revisions (id),
  -- Stable across brief revisions, so a reworded scene keeps its approvals
  -- until its objective changes.
  stable_scene_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  objective text NOT NULL CHECK (char_length(objective) BETWEEN 1 AND 600),
  target_duration_us bigint NOT NULL CHECK (target_duration_us > 0),
  excluded_topics text[] NOT NULL DEFAULT '{}',
  UNIQUE (brief_revision_id, stable_scene_id),
  UNIQUE (brief_revision_id, ordinal)
);

CREATE TABLE sources (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  box_item_id text NOT NULL CHECK (char_length(box_item_id) <= 64),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 255),
  current_version_id uuid,
  excluded_at timestamptz,
  missing_since timestamptz,
  UNIQUE (production_id, box_item_id),
  UNIQUE (id, production_id)
);

CREATE TABLE source_versions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id uuid NOT NULL REFERENCES sources (id),
  box_version_id text NOT NULL CHECK (char_length(box_version_id) <= 64),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  probe jsonb,
  duration_us bigint CHECK (duration_us > 0),
  state text NOT NULL DEFAULT 'discovered' CHECK (state IN ('discovered', 'probed', 'transcribed', 'no_speech', 'unsupported', 'failed')),
  failure text CHECK (char_length(failure) <= 500),
  discovered_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, box_version_id)
);
CREATE INDEX source_versions_by_hash ON source_versions (sha256);
ALTER TABLE sources ADD FOREIGN KEY (current_version_id) REFERENCES source_versions (id);

CREATE TABLE transcript_revisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  source_version_id uuid NOT NULL REFERENCES source_versions (id),
  revision_number integer NOT NULL CHECK (revision_number > 0),
  origin text NOT NULL CHECK (origin IN ('provider', 'manual')),
  language text CHECK (char_length(language) <= 16),
  speech_model text NOT NULL CHECK (char_length(speech_model) <= 64),
  uncertain_boundaries_us bigint[] NOT NULL DEFAULT '{}',
  operation_id uuid REFERENCES operations (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_version_id, revision_number)
);

CREATE TABLE transcript_words (
  transcript_revision_id uuid NOT NULL REFERENCES transcript_revisions (id),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  chunk_ordinal integer NOT NULL CHECK (chunk_ordinal >= 0),
  raw_text text NOT NULL CHECK (char_length(raw_text) BETWEEN 1 AND 200),
  start_us bigint NOT NULL CHECK (start_us >= 0),
  end_us bigint NOT NULL,
  speaker text CHECK (char_length(speaker) <= 64),
  confidence real CHECK (confidence BETWEEN 0 AND 1),
  PRIMARY KEY (transcript_revision_id, ordinal),
  CHECK (end_us >= start_us)
);
CREATE INDEX transcript_words_search ON transcript_words USING gin (to_tsvector('simple', raw_text));

CREATE TABLE selections (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  stable_scene_id uuid NOT NULL,
  current_revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX selections_by_scene ON selections (production_id, stable_scene_id);

CREATE TABLE selection_revisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  selection_id uuid NOT NULL REFERENCES selections (id),
  parent_revision_id uuid REFERENCES selection_revisions (id),
  brief_revision_id uuid NOT NULL REFERENCES brief_revisions (id),
  source_version_id uuid NOT NULL REFERENCES source_versions (id),
  evidence_type text NOT NULL CHECK (evidence_type IN ('speech', 'visual')),
  transcript_revision_id uuid REFERENCES transcript_revisions (id),
  first_word integer,
  last_word integer,
  in_us bigint NOT NULL CHECK (in_us >= 0),
  out_us bigint NOT NULL,
  handle_in_us bigint NOT NULL DEFAULT 2000000 CHECK (handle_in_us >= 0),
  handle_out_us bigint NOT NULL DEFAULT 2000000 CHECK (handle_out_us >= 0),
  quote_snapshot text CHECK (char_length(quote_snapshot) <= 20000),
  visual_note text CHECK (char_length(visual_note) <= 600),
  rationale text NOT NULL CHECK (char_length(rationale) <= 600),
  relevance text CHECK (relevance IN ('strong', 'possible', 'weak')),
  context_warning text CHECK (char_length(context_warning) <= 300),
  ordinal integer NOT NULL CHECK (ordinal > 0),
  review_status text NOT NULL DEFAULT 'proposed' CHECK (review_status IN ('proposed', 'approved', 'rejected')),
  review_note text CHECK (char_length(review_note) <= 1000),
  origin text NOT NULL CHECK (origin IN ('agent', 'editor')),
  operation_id uuid REFERENCES operations (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (out_us > in_us),
  -- A speech select is cited by words of one transcript; a visual select has
  -- a note and no quote.
  CHECK (
    (evidence_type = 'speech' AND transcript_revision_id IS NOT NULL AND first_word IS NOT NULL
       AND last_word >= first_word AND quote_snapshot IS NOT NULL)
    OR (evidence_type = 'visual' AND quote_snapshot IS NULL AND visual_note IS NOT NULL))
);
ALTER TABLE selections ADD FOREIGN KEY (current_revision_id) REFERENCES selection_revisions (id);

CREATE TABLE gaps (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  job_id uuid NOT NULL REFERENCES jobs (id),
  brief_revision_id uuid NOT NULL REFERENCES brief_revisions (id),
  stable_scene_id uuid NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) <= 300),
  searched_source_count integer NOT NULL CHECK (searched_source_count >= 0),
  UNIQUE (job_id, stable_scene_id)
);

CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  production_id uuid NOT NULL REFERENCES productions (id),
  job_id uuid NOT NULL REFERENCES jobs (id),
  version_number integer NOT NULL CHECK (version_number > 0),
  mode text NOT NULL CHECK (mode IN ('draft', 'approved')),
  status text NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'committed', 'superseded', 'failed')),
  partial boolean NOT NULL DEFAULT false,
  box_folder_id text CHECK (char_length(box_folder_id) <= 64),
  manifest jsonb,
  committed_at timestamptz,
  UNIQUE (production_id, version_number),
  UNIQUE (job_id)
);

CREATE TABLE artifacts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  delivery_id uuid NOT NULL REFERENCES deliveries (id),
  kind text NOT NULL CHECK (kind IN (
    'selects_csv', 'paper_edit', 'transcript_json', 'transcript_srt', 'stringout_srt', 'clip',
    'stringout', 'timeline_otio', 'source_log', 'gaps', 'manifest', 'readme')),
  relative_path text NOT NULL CHECK (char_length(relative_path) <= 512 AND relative_path !~ '(^/|\.\.)'),
  box_item_id text NOT NULL CHECK (char_length(box_item_id) <= 64),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  mime_type text NOT NULL CHECK (char_length(mime_type) <= 100),
  operation_id uuid REFERENCES operations (id),
  selection_revision_id uuid REFERENCES selection_revisions (id),
  UNIQUE (delivery_id, relative_path),
  CHECK ((kind = 'clip') = (selection_revision_id IS NOT NULL))
);

CREATE TABLE watch_configs (
  production_id uuid PRIMARY KEY REFERENCES productions (id),
  enabled boolean NOT NULL DEFAULT false,
  interval_s integer NOT NULL DEFAULT 300 CHECK (interval_s BETWEEN 60 AND 3600),
  expires_at timestamptz NOT NULL,
  next_scan_at timestamptz NOT NULL DEFAULT now(),
  last_scan_at timestamptz,
  revision integer NOT NULL DEFAULT 1
);
CREATE INDEX watch_configs_due ON watch_configs (next_scan_at) WHERE enabled;
