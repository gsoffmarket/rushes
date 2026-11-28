// Read-only views a worker needs to run an operation. Each is scoped to the
// worker's own production by the authenticated identity, never by an ID the
// worker supplies alone.

import type { Pool } from "pg";

export async function productionContext(pool: Pool, productionId: string) {
  const { rows } = await pool.query<{
    id: string;
    title: string;
    slug: string;
    language: string;
    source_root_item_id: string;
    output_root_item_id: string;
  }>(
    "SELECT id, title, slug, language, source_root_item_id, output_root_item_id FROM productions WHERE id = $1",
    [productionId],
  );
  const production = rows[0];
  if (!production) throw new Error(`production ${productionId} not found`);
  return {
    productionId: production.id,
    title: production.title,
    slug: production.slug,
    language: production.language,
    sourceRootId: production.source_root_item_id,
    outputRootId: production.output_root_item_id,
  };
}

// matchContext returns one scene and the current transcript of every
// eligible source, so the matcher considers all footage, not only keyword
// hits.
export async function matchContext(pool: Pool, productionId: string, sceneId: string) {
  const { rows: scenes } = await pool.query<{
    id: string;
    stable_scene_id: string;
    title: string;
    objective: string;
    target_duration_us: number;
    excluded_topics: string[];
  }>(
    `SELECT s.id, s.stable_scene_id, s.title, s.objective, s.target_duration_us, s.excluded_topics
     FROM scenes s JOIN brief_revisions b ON b.id = s.brief_revision_id
     WHERE s.id = $1 AND b.production_id = $2`,
    [sceneId, productionId],
  );
  const scene = scenes[0];
  if (!scene) throw new Error(`scene ${sceneId} not found in this production`);
  const { rows: transcripts } = await pool.query<{
    source_version_id: string;
    transcript_revision_id: string;
    name: string;
    words: { o: number; t: string; s: number; e: number }[];
  }>(
    `SELECT v.id AS source_version_id, t.id AS transcript_revision_id, src.display_name AS name,
            (SELECT json_agg(json_build_object('o', w.ordinal, 't', w.raw_text, 's', w.start_us, 'e', w.end_us) ORDER BY w.ordinal)
             FROM transcript_words w WHERE w.transcript_revision_id = t.id) AS words
     FROM sources src
     JOIN source_versions v ON v.id = src.current_version_id
     JOIN LATERAL (SELECT id FROM transcript_revisions WHERE source_version_id = v.id ORDER BY revision_number DESC LIMIT 1) t ON true
     WHERE src.production_id = $1 AND src.excluded_at IS NULL AND src.missing_since IS NULL AND v.state = 'transcribed'
     ORDER BY src.display_name`,
    [productionId],
  );
  return {
    scene: {
      sceneId: scene.id,
      stableSceneId: scene.stable_scene_id,
      title: scene.title,
      objective: scene.objective,
      targetDurationUs: scene.target_duration_us,
      excludedTopics: scene.excluded_topics,
    },
    transcripts: transcripts.map((row) => ({
      sourceVersionId: row.source_version_id,
      transcriptRevisionId: row.transcript_revision_id,
      name: row.name,
      words: (row.words ?? []).map((w) => ({ ordinal: w.o, text: w.t, startUs: w.s, endUs: w.e })),
    })),
  };
}

const SELECT_SOURCE_COLUMNS = `
  r.id AS revision_id, r.selection_id, r.in_us, r.out_us, r.handle_in_us, r.handle_out_us, r.quote_snapshot, r.visual_note,
  r.rationale, r.review_status, r.context_warning, r.evidence_type, r.ordinal, r.transcript_revision_id,
  v.id AS source_version_id, v.box_version_id, v.size_bytes, v.sha256, v.duration_us, v.probe,
  src.box_item_id, src.display_name AS source_name`;

interface SelectRow {
  revision_id: string;
  selection_id: string;
  in_us: number;
  out_us: number;
  handle_in_us: number;
  handle_out_us: number;
  quote_snapshot: string | null;
  visual_note: string | null;
  rationale: string;
  review_status: "proposed" | "approved" | "rejected";
  context_warning: string | null;
  evidence_type: "speech" | "visual";
  ordinal: number;
  transcript_revision_id: string | null;
  source_version_id: string;
  box_version_id: string;
  size_bytes: number;
  sha256: string;
  duration_us: number;
  probe: {
    video: { frameRate: { num: number; den: number } | null; isVariableFrameRate: boolean } | null;
    embeddedTimecode: string | null;
  };
  box_item_id: string;
  source_name: string;
}

function toSelect(row: SelectRow) {
  return {
    selectionRevisionId: row.revision_id,
    selectionId: row.selection_id,
    inUs: row.in_us,
    outUs: row.out_us,
    handleInUs: row.handle_in_us,
    handleOutUs: row.handle_out_us,
    quote: row.quote_snapshot,
    visualNote: row.visual_note,
    rationale: row.rationale,
    reviewStatus: row.review_status,
    contextWarning: row.context_warning,
    evidenceType: row.evidence_type,
    ordinal: row.ordinal,
    transcriptRevisionId: row.transcript_revision_id,
    source: {
      sourceVersionId: row.source_version_id,
      boxItemId: row.box_item_id,
      boxVersionId: row.box_version_id,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      durationUs: row.duration_us,
      name: row.source_name,
      frameRate: row.probe.video?.isVariableFrameRate ? null : (row.probe.video?.frameRate ?? null),
      embeddedTimecode: row.probe.embeddedTimecode,
    },
  };
}

async function deliveryRow(pool: Pool, productionId: string, deliveryId: string) {
  const { rows } = await pool.query<{
    id: string;
    version_number: number;
    mode: "draft" | "approved";
    job_id: string;
  }>(
    "SELECT id, version_number, mode, job_id FROM deliveries WHERE id = $1 AND production_id = $2",
    [deliveryId, productionId],
  );
  const delivery = rows[0];
  if (!delivery) throw new Error(`delivery ${deliveryId} not found in this production`);
  return delivery;
}

export async function renderContext(
  pool: Pool,
  productionId: string,
  selectionRevisionId: string,
  deliveryId: string,
) {
  const delivery = await deliveryRow(pool, productionId, deliveryId);
  const { rows } = await pool.query<SelectRow & { scene_ordinal: number }>(
    `SELECT ${SELECT_SOURCE_COLUMNS},
       (SELECT sc.ordinal FROM scenes sc JOIN productions p ON p.active_brief_revision_id = sc.brief_revision_id
        WHERE p.id = $2 AND sc.stable_scene_id = sel.stable_scene_id) AS scene_ordinal
     FROM selection_revisions r
     JOIN selections sel ON sel.id = r.selection_id AND sel.production_id = $2
     JOIN source_versions v ON v.id = r.source_version_id
     JOIN sources src ON src.id = v.source_id
     WHERE r.id = $1`,
    [selectionRevisionId, productionId],
  );
  const row = rows[0];
  if (!row)
    throw new Error(`selection revision ${selectionRevisionId} not found in this production`);
  return {
    deliveryVersion: delivery.version_number,
    sceneOrdinal: row.scene_ordinal,
    select: toSelect(row),
  };
}

// deliveryContext is the immutable snapshot a delivery is built from: scenes
// in brief order, the selects rendered for this delivery, their clips, gaps
// and the transcripts needed for captions.
export async function deliveryContext(pool: Pool, productionId: string, deliveryId: string) {
  const delivery = await deliveryRow(pool, productionId, deliveryId);
  const { rows: scenes } = await pool.query<{
    stable_scene_id: string;
    ordinal: number;
    title: string;
  }>(
    `SELECT sc.stable_scene_id, sc.ordinal, sc.title FROM scenes sc
     JOIN productions p ON p.active_brief_revision_id = sc.brief_revision_id WHERE p.id = $1 ORDER BY sc.ordinal`,
    [productionId],
  );
  const { rows: clips } = await pool.query<
    SelectRow & { stable_scene_id: string; relative_path: string; clip_box_item_id: string }
  >(
    `SELECT ${SELECT_SOURCE_COLUMNS}, sel.stable_scene_id, a.relative_path, a.box_item_id AS clip_box_item_id
     FROM artifacts a
     JOIN selection_revisions r ON r.id = a.selection_revision_id
     JOIN selections sel ON sel.id = r.selection_id
     JOIN source_versions v ON v.id = r.source_version_id
     JOIN sources src ON src.id = v.source_id
     WHERE a.delivery_id = $1 AND a.kind = 'clip'
     ORDER BY r.ordinal`,
    [deliveryId],
  );
  const { rows: gaps } = await pool.query<{
    stable_scene_id: string;
    reason: string;
    searched_source_count: number;
  }>("SELECT stable_scene_id, reason, searched_source_count FROM gaps WHERE job_id = $1", [
    delivery.job_id,
  ]);
  const transcriptIds = [
    ...new Set(
      clips.map((clip) => clip.transcript_revision_id).filter((id): id is string => id !== null),
    ),
  ];
  const { rows: words } = await pool.query<{
    transcript_revision_id: string;
    ordinal: number;
    chunk_ordinal: number;
    raw_text: string;
    start_us: number;
    end_us: number;
    speaker: string | null;
    confidence: number | null;
  }>(
    `SELECT transcript_revision_id, ordinal, chunk_ordinal, raw_text, start_us, end_us, speaker, confidence
     FROM transcript_words WHERE transcript_revision_id = ANY($1) ORDER BY transcript_revision_id, ordinal`,
    [transcriptIds],
  );
  const { rows: sources } = await pool.query<{
    name: string;
    box_item_id: string;
    box_version_id: string;
    sha256: string | null;
    size_bytes: number;
    duration_us: number | null;
    state: string;
    probe: unknown;
  }>(
    `SELECT src.display_name AS name, src.box_item_id, v.box_version_id, v.sha256, v.size_bytes, v.duration_us, v.state, v.probe
     FROM sources src JOIN source_versions v ON v.id = src.current_version_id
     WHERE src.production_id = $1 AND src.excluded_at IS NULL ORDER BY src.display_name`,
    [productionId],
  );
  return {
    ...(await productionContext(pool, productionId)),
    deliveryId,
    deliveryVersion: delivery.version_number,
    mode: delivery.mode,
    scenes: scenes.map((scene) => ({
      stableSceneId: scene.stable_scene_id,
      ordinal: scene.ordinal,
      title: scene.title,
    })),
    selects: clips.map((clip) => ({
      ...toSelect(clip),
      stableSceneId: clip.stable_scene_id,
      clipRelativePath: clip.relative_path,
      clipBoxItemId: clip.clip_box_item_id,
    })),
    gaps: gaps.map((gap) => ({
      stableSceneId: gap.stable_scene_id,
      reason: gap.reason,
      searchedSourceCount: gap.searched_source_count,
    })),
    words: words.map((w) => ({
      transcriptRevisionId: w.transcript_revision_id,
      ordinal: w.ordinal,
      chunkOrdinal: w.chunk_ordinal,
      text: w.raw_text,
      startUs: w.start_us,
      endUs: w.end_us,
      speaker: w.speaker,
      confidence: w.confidence,
    })),
    sources: sources.map((source) => ({
      name: source.name,
      boxItemId: source.box_item_id,
      boxVersionId: source.box_version_id,
      sha256: source.sha256,
      sizeBytes: source.size_bytes,
      durationUs: source.duration_us,
      state: source.state,
      probe: source.probe,
    })),
  };
}
