// Read models for the owner's pages. Every query is scoped to the viewer's
// installation, so another installation's production reads as not found.

import { db } from "./db";

export async function productionsFor(installationId: string) {
  const { rows } = await db().query<{
    id: string;
    title: string;
    job_state: string | null;
    delivery_version: number | null;
    watching: boolean;
  }>(
    `SELECT p.id, p.title,
            (SELECT state FROM jobs j WHERE j.production_id = p.id ORDER BY created_at DESC LIMIT 1) AS job_state,
            (SELECT version_number FROM deliveries d WHERE d.production_id = p.id AND d.status IN ('committed', 'superseded') ORDER BY version_number DESC LIMIT 1) AS delivery_version,
            COALESCE((SELECT enabled AND expires_at > now() FROM watch_configs w WHERE w.production_id = p.id), false) AS watching
     FROM productions p WHERE p.installation_id = $1 AND p.archived_at IS NULL ORDER BY p.created_at DESC LIMIT 100`,
    [installationId],
  );
  return rows;
}

export async function production(installationId: string, productionId: string) {
  const { rows } = await db().query<{
    id: string;
    title: string;
    source_root_item_id: string;
    output_root_item_id: string;
    language: string;
    consented: boolean;
    brief_text: string | null;
    brief_revision_id: string | null;
    watch_enabled: boolean;
    watch_expires_at: Date | null;
  }>(
    `SELECT p.id, p.title, p.source_root_item_id, p.output_root_item_id, p.language,
            EXISTS (SELECT 1 FROM consents c WHERE c.production_id = p.id AND c.revoked_at IS NULL) AS consented,
            b.raw_text AS brief_text, b.id AS brief_revision_id,
            COALESCE(w.enabled AND w.expires_at > now(), false) AS watch_enabled, w.expires_at AS watch_expires_at
     FROM productions p
     LEFT JOIN brief_revisions b ON b.id = p.active_brief_revision_id
     LEFT JOIN watch_configs w ON w.production_id = p.id
     WHERE p.id = $1 AND p.installation_id = $2`,
    [productionId, installationId],
  );
  return rows[0] ?? null;
}

export async function scenes(briefRevisionId: string) {
  const { rows } = await db().query<{
    id: string;
    stable_scene_id: string;
    ordinal: number;
    title: string;
    objective: string;
    target_duration_us: number;
    excluded_topics: string[];
  }>(
    "SELECT id, stable_scene_id, ordinal, title, objective, target_duration_us, excluded_topics FROM scenes WHERE brief_revision_id = $1 ORDER BY ordinal",
    [briefRevisionId],
  );
  return rows;
}

export async function desk(productionId: string) {
  const { rows: jobs } = await db().query<{
    id: string;
    state: string;
    error_code: string | null;
    created_at: Date;
    finished_at: Date | null;
  }>(
    "SELECT id, state, error_code, created_at, finished_at FROM jobs WHERE production_id = $1 ORDER BY created_at DESC LIMIT 1",
    [productionId],
  );
  const job = jobs[0] ?? null;
  const { rows: counts } = await db().query<{
    total: number;
    confirmed: number;
    failed: number;
    waiting: number;
  }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE state = 'succeeded')::int AS confirmed,
            count(*) FILTER (WHERE state IN ('failed', 'skipped', 'blocked'))::int AS failed,
            count(*) FILTER (WHERE state = 'waiting_provider')::int AS waiting
     FROM tasks WHERE job_id = $1`,
    [job?.id ?? null],
  );
  const { rows: workers } = await db().query<{
    sprite_name: string;
    generation: number;
    state: string;
    fault_kind: string | null;
    last_heartbeat_at: Date | null;
  }>(
    "SELECT sprite_name, generation, state, fault_kind, last_heartbeat_at FROM workers WHERE production_id = $1 ORDER BY generation DESC LIMIT 5",
    [productionId],
  );
  const { rows: sources } = await db().query<{
    name: string;
    state: string;
    duration_us: number | null;
    missing: boolean;
  }>(
    `SELECT s.display_name AS name, v.state, v.duration_us, s.missing_since IS NOT NULL AS missing
     FROM sources s LEFT JOIN source_versions v ON v.id = s.current_version_id
     WHERE s.production_id = $1 ORDER BY s.display_name LIMIT 200`,
    [productionId],
  );
  return {
    job,
    counts: counts[0] ?? { total: 0, confirmed: 0, failed: 0, waiting: 0 },
    workers,
    sources,
  };
}

export async function recentEvents(productionId: string, limit = 60) {
  const { rows } = await db().query<{
    seq: string;
    type: string;
    payload: Record<string, unknown>;
    worker_generation: number | null;
    created_at: Date;
  }>(
    "SELECT seq::text, type, payload, worker_generation, created_at FROM events WHERE production_id = $1 ORDER BY seq DESC LIMIT $2",
    [productionId, limit],
  );
  return rows;
}

export async function selectsByScene(productionId: string, briefRevisionId: string) {
  const { rows } = await db().query<{
    stable_scene_id: string;
    selection_id: string;
    revision_id: string;
    in_us: number;
    out_us: number;
    quote: string | null;
    rationale: string;
    relevance: string | null;
    context_warning: string | null;
    review_status: "proposed" | "approved" | "rejected";
    source_name: string;
    ordinal: number;
  }>(
    `SELECT s.stable_scene_id, s.id AS selection_id, r.id AS revision_id, r.in_us, r.out_us, r.quote_snapshot AS quote,
            r.rationale, r.relevance, r.context_warning, r.review_status, src.display_name AS source_name, r.ordinal
     FROM selections s
     JOIN selection_revisions r ON r.id = s.current_revision_id
     JOIN source_versions v ON v.id = r.source_version_id
     JOIN sources src ON src.id = v.source_id
     JOIN scenes sc ON sc.stable_scene_id = s.stable_scene_id AND sc.brief_revision_id = $2
     WHERE s.production_id = $1
     ORDER BY sc.ordinal, r.ordinal`,
    [productionId, briefRevisionId],
  );
  const { rows: gaps } = await db().query<{ stable_scene_id: string; reason: string }>(
    `SELECT DISTINCT ON (g.stable_scene_id) g.stable_scene_id, g.reason FROM gaps g JOIN jobs j ON j.id = g.job_id
     WHERE j.production_id = $1 ORDER BY g.stable_scene_id, j.created_at DESC`,
    [productionId],
  );
  return { selects: rows, gaps };
}

export async function deliveries(productionId: string) {
  const { rows } = await db().query<{
    id: string;
    version_number: number;
    mode: string;
    status: string;
    partial: boolean;
    box_folder_id: string | null;
    committed_at: Date | null;
    artifacts:
      | {
          kind: string;
          relative_path: string;
          box_item_id: string;
          size_bytes: number;
          sha256: string;
        }[]
      | null;
  }>(
    `SELECT d.id, d.version_number, d.mode, d.status, d.partial, d.box_folder_id, d.committed_at,
            (SELECT json_agg(json_build_object('kind', a.kind, 'relative_path', a.relative_path, 'box_item_id', a.box_item_id,
                    'size_bytes', a.size_bytes, 'sha256', a.sha256) ORDER BY a.relative_path) FROM artifacts a WHERE a.delivery_id = d.id) AS artifacts
     FROM deliveries d WHERE d.production_id = $1 ORDER BY d.version_number DESC LIMIT 20`,
    [productionId],
  );
  return rows;
}
