// Projections turn a committed operation output into editorial rows and
// decide what work it unlocks. They run inside the commit transaction (see
// control.commitTask), so the two always agree.
//
// The control plane is the authority here, not the worker: chunk plans are
// recomputed from the probed duration, and every model citation is checked
// against the stored transcript and its quote rebuilt from stored words.
// Each projection is idempotent because adopted results run it again in a
// later job.

import type { NewTask, Projection } from "@rushes/control/control";
import { planChunks } from "@rushes/media/speech";
import {
  ingestTask,
  inputSchemas,
  type OperationType,
  renderTasks,
  transcriptionTasks,
} from "@rushes/pipeline/operations";
import { outputSchemas, type UploadedArtifact } from "@rushes/pipeline/outputs";
import type { PoolClient } from "pg";
import type { z } from "zod";

const SELECT_US_MIN = 1_000_000;
const SELECT_US_MAX = 180_000_000;

type Output<T extends OperationType> = z.infer<(typeof outputSchemas)[T]>;

interface Context {
  readonly client: PoolClient;
  readonly productionId: string;
  readonly jobId: string;
  readonly operationId: string;
  readonly input: Record<string, unknown>;
}

// projectionFor parses the output for the operation type the worker claims
// to have run, and returns the projection to run inside the commit. The
// projection reads the task's input and type from the locked task row, not
// from the request, and refuses a mismatch.
export function projectionFor(
  productionId: string,
  operationType: OperationType,
  rawOutput: unknown,
): { output: unknown; project: Projection } {
  const output = outputSchemas[operationType].parse(rawOutput);
  const project: Projection = async (client, commit) => {
    if (commit.operationType !== operationType) {
      throw new Error(`task is ${commit.operationType}, but the output is for ${operationType}`);
    }
    const input = inputSchemas[operationType].parse(commit.input) as Record<string, unknown>;
    const context: Context = {
      client,
      productionId,
      jobId: commit.jobId,
      operationId: commit.operationId,
      input,
    };
    switch (operationType) {
      case "SCAN":
        return projectScan(context, output as Output<"SCAN">);
      case "INGEST":
        return projectIngest(context, output as Output<"INGEST">);
      case "MERGE_TRANSCRIPT":
        return projectTranscript(context, output as Output<"MERGE_TRANSCRIPT">);
      case "MATCH_SCENE":
        return projectMatch(context, output as Output<"MATCH_SCENE">);
      case "RENDER_SELECT":
        return projectRender(context, output as Output<"RENDER_SELECT">);
      case "BUILD_DELIVERY":
        return projectDelivery(context, output as Output<"BUILD_DELIVERY">);
      case "TRANSCRIBE_CHUNK":
      case "TRANSCRIPTS_READY":
        return [];
    }
  };
  return { output, project };
}

async function emit(
  context: Context,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await context.client.query(
    "INSERT INTO events (production_id, job_id, type, payload) VALUES ($1, $2, $3, $4)",
    [context.productionId, context.jobId, type, payload],
  );
}

async function requireConsent(context: Context): Promise<void> {
  const { rows } = await context.client.query(
    "SELECT 1 FROM consents WHERE production_id = $1 AND revoked_at IS NULL",
    [context.productionId],
  );
  if (rows.length === 0)
    throw new Error("processing consent was revoked; no new provider work may start");
}

async function projectScan(context: Context, output: Output<"SCAN">): Promise<NewTask[]> {
  await requireConsent(context);
  const { client, productionId } = context;
  const seen: string[] = [];
  const tasks: NewTask[] = [];
  for (const file of output.files) {
    seen.push(file.boxItemId);
    const { rows: source } = await client.query<{
      id: string;
      excluded_at: Date | null;
      current_version_id: string | null;
    }>(
      `INSERT INTO sources (production_id, box_item_id, display_name) VALUES ($1, $2, $3)
       ON CONFLICT (production_id, box_item_id) DO UPDATE SET display_name = EXCLUDED.display_name, missing_since = NULL
       RETURNING id, excluded_at, current_version_id`,
      [productionId, file.boxItemId, file.name],
    );
    const sourceRow = source[0];
    if (!sourceRow) throw new Error(`upsert source ${file.boxItemId} returned no row`);
    const { rows: version } = await client.query<{ id: string }>(
      `INSERT INTO source_versions (source_id, box_version_id, size_bytes) VALUES ($1, $2, $3)
       ON CONFLICT (source_id, box_version_id) DO UPDATE SET size_bytes = EXCLUDED.size_bytes
       RETURNING id`,
      [sourceRow.id, file.boxVersionId, file.sizeBytes],
    );
    const versionId = version[0]?.id ?? null;
    if (sourceRow.current_version_id !== versionId) {
      await client.query("UPDATE sources SET current_version_id = $2 WHERE id = $1", [
        sourceRow.id,
        versionId,
      ]);
      const type = sourceRow.current_version_id === null ? "source.discovered" : "source.changed";
      await emit(context, type, { name: file.name });
    }
    if (sourceRow.excluded_at) continue;
    tasks.push(
      ingestTask(productionId, context.jobId, {
        sourceId: sourceRow.id,
        boxItemId: file.boxItemId,
        boxVersionId: file.boxVersionId,
        sizeBytes: file.sizeBytes,
        name: file.name,
      }),
    );
  }
  const { rowCount: missing } = await client.query(
    `UPDATE sources SET missing_since = now()
     WHERE production_id = $1 AND missing_since IS NULL AND NOT (box_item_id = ANY($2))`,
    [productionId, seen],
  );
  await emit(context, "watch.scanned", {
    files: output.files.length,
    skipped: output.skipped.length,
    missing: missing ?? 0,
    truncated: output.truncated,
  });
  return tasks;
}

async function projectIngest(context: Context, output: Output<"INGEST">): Promise<NewTask[]> {
  const input = context.input as {
    sourceId: string;
    boxItemId: string;
    boxVersionId: string;
    sizeBytes: number;
    name: string;
  };
  const hasSpeechTrack = output.audioStreamIndex !== null;
  await context.client.query(
    `UPDATE source_versions SET sha256 = $3, probe = $4, duration_us = $5, state = $6
     WHERE source_id = $1 AND box_version_id = $2 AND state IN ('discovered', 'probed', 'no_speech')`,
    [
      input.sourceId,
      input.boxVersionId,
      output.sha256,
      output.probe,
      output.durationUs,
      hasSpeechTrack ? "probed" : "no_speech",
    ],
  );
  if (output.audioStreamIndex === null) return [];
  const { rows } = await context.client.query<{ language: string }>(
    "SELECT language FROM productions WHERE id = $1",
    [context.productionId],
  );
  return transcriptionTasks({
    productionId: context.productionId,
    jobId: context.jobId,
    sourceId: input.sourceId,
    boxItemId: input.boxItemId,
    boxVersionId: input.boxVersionId,
    sizeBytes: input.sizeBytes,
    sourceName: input.name,
    audioStreamIndex: output.audioStreamIndex,
    chunks: planChunks(output.durationUs),
    languageCode: rows[0]?.language ?? null,
    speakerLabels: true,
  });
}

async function projectTranscript(
  context: Context,
  output: Output<"MERGE_TRANSCRIPT">,
): Promise<NewTask[]> {
  const input = context.input as { sourceId: string; boxVersionId: string };
  const { client } = context;
  const { rows: version } = await client.query<{ id: string; duration_us: number | null }>(
    "SELECT id, duration_us FROM source_versions WHERE source_id = $1 AND box_version_id = $2",
    [input.sourceId, input.boxVersionId],
  );
  const sourceVersion = version[0];
  if (!sourceVersion) throw new Error(`source version ${input.boxVersionId} is unknown`);
  const existing = await client.query(
    "SELECT 1 FROM transcript_revisions WHERE operation_id = $1",
    [context.operationId],
  );
  if (existing.rows.length > 0) return [];
  for (const [index, word] of output.words.entries()) {
    if (word.ordinal !== index)
      throw new Error(`transcript word ${index} has ordinal ${word.ordinal}`);
    if (
      word.endUs < word.startUs ||
      (sourceVersion.duration_us !== null && word.startUs > sourceVersion.duration_us)
    ) {
      throw new Error(`transcript word ${index} is outside the source`);
    }
  }
  const { rows: revision } = await client.query<{ id: string }>(
    `INSERT INTO transcript_revisions (source_version_id, revision_number, origin, language, speech_model, uncertain_boundaries_us, operation_id)
     SELECT $1, COALESCE(max(revision_number), 0) + 1, 'provider', $2, $3, $4, $5 FROM transcript_revisions WHERE source_version_id = $1
     RETURNING id`,
    [
      sourceVersion.id,
      output.languageCode,
      output.speechModel,
      output.uncertainBoundariesUs,
      context.operationId,
    ],
  );
  const revisionId = revision[0]?.id;
  if (output.words.length > 0) {
    await client.query(
      `INSERT INTO transcript_words (transcript_revision_id, ordinal, chunk_ordinal, raw_text, start_us, end_us, speaker, confidence)
       SELECT $1, * FROM unnest($2::int[], $3::int[], $4::text[], $5::bigint[], $6::bigint[], $7::text[], $8::real[])`,
      [
        revisionId,
        output.words.map((w) => w.ordinal),
        output.words.map((w) => w.chunkOrdinal),
        output.words.map((w) => w.text),
        output.words.map((w) => w.startUs),
        output.words.map((w) => w.endUs),
        output.words.map((w) => w.speaker),
        output.words.map((w) => w.confidence),
      ],
    );
  }
  await client.query("UPDATE source_versions SET state = $2 WHERE id = $1", [
    sourceVersion.id,
    output.words.length > 0 ? "transcribed" : "no_speech",
  ]);
  return [];
}

async function projectMatch(context: Context, output: Output<"MATCH_SCENE">): Promise<NewTask[]> {
  const input = context.input as {
    briefRevisionId: string;
    sceneId: string;
    stableSceneId: string;
  };
  const { client, productionId } = context;
  const accepted: string[] = [];
  let rejected = 0;
  for (const candidate of output.candidates) {
    const span = await citedSpan(client, productionId, candidate);
    if (!span) {
      rejected += 1;
      continue;
    }
    // The same passage proposed again in a later job keeps its existing
    // selection, and with it any review decision the editor made.
    const { rows: existing } = await client.query<{ revision_id: string; review_status: string }>(
      `SELECT r.id AS revision_id, r.review_status FROM selections s JOIN selection_revisions r ON r.id = s.current_revision_id
       WHERE s.production_id = $1 AND s.stable_scene_id = $2 AND r.source_version_id = $3
         AND r.transcript_revision_id = $4 AND r.first_word = $5 AND r.last_word = $6`,
      [
        productionId,
        input.stableSceneId,
        candidate.sourceVersionId,
        candidate.transcriptRevisionId,
        candidate.firstWord,
        candidate.lastWord,
      ],
    );
    if (existing[0]) continue;
    const { rows: selection } = await client.query<{ id: string }>(
      "INSERT INTO selections (production_id, stable_scene_id) VALUES ($1, $2) RETURNING id",
      [productionId, input.stableSceneId],
    );
    const { rows: revision } = await client.query<{ id: string }>(
      `INSERT INTO selection_revisions (selection_id, brief_revision_id, source_version_id, evidence_type, transcript_revision_id,
         first_word, last_word, in_us, out_us, quote_snapshot, rationale, relevance, context_warning, ordinal, origin, operation_id)
       VALUES ($1, $2, $3, 'speech', $4, $5, $6, $7, $8, $9, $10, $11, $12,
         (SELECT count(*) + 1 FROM selections WHERE production_id = $13 AND stable_scene_id = $14), 'agent', $15)
       RETURNING id`,
      [
        selection[0]?.id,
        input.briefRevisionId,
        candidate.sourceVersionId,
        candidate.transcriptRevisionId,
        candidate.firstWord,
        candidate.lastWord,
        span.inUs,
        span.outUs,
        span.quote,
        candidate.rationale,
        candidate.relevance,
        candidate.contextWarning,
        productionId,
        input.stableSceneId,
        context.operationId,
      ],
    );
    await client.query("UPDATE selections SET current_revision_id = $2 WHERE id = $1", [
      selection[0]?.id,
      revision[0]?.id,
    ]);
    accepted.push(revision[0]?.id ?? "");
  }
  const included = await deliveredRevisionIds(client, productionId, input.stableSceneId);
  if (included.length === 0) {
    const reason =
      output.gapReason ??
      (rejected > 0
        ? "Suggested passages did not match the transcript and were discarded"
        : "No suitable passage found");
    await client.query(
      `INSERT INTO gaps (job_id, brief_revision_id, stable_scene_id, reason, searched_source_count)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (job_id, stable_scene_id) DO NOTHING`,
      [
        context.jobId,
        input.briefRevisionId,
        input.stableSceneId,
        reason,
        output.searchedSourceCount,
      ],
    );
    await emit(context, "scene.gap", { sceneId: input.sceneId, reason });
  } else {
    await emit(context, "select.proposed", {
      sceneId: input.sceneId,
      proposed: accepted.length,
      discarded: rejected,
    });
  }
  const { rows: delivery } = await client.query<{ id: string }>(
    "SELECT id FROM deliveries WHERE job_id = $1",
    [context.jobId],
  );
  const deliveryId = delivery[0]?.id;
  if (!deliveryId) throw new Error(`job ${context.jobId} has no delivery`);
  return renderTasks(productionId, deliveryId, included);
}

interface Citation {
  readonly sourceVersionId: string;
  readonly transcriptRevisionId: string;
  readonly firstWord: number;
  readonly lastWord: number;
}

// citedSpan proves a citation names a real, current, contiguous run of words
// in this production and returns its range and quote rebuilt from storage.
// Anything else is discarded, never repaired.
async function citedSpan(
  client: PoolClient,
  productionId: string,
  citation: Citation,
): Promise<{ inUs: number; outUs: number; quote: string } | null> {
  if (citation.lastWord < citation.firstWord || citation.lastWord - citation.firstWord > 5000)
    return null;
  const { rows } = await client.query<{ in_us: number; out_us: number; quote: string; n: number }>(
    `SELECT min(w.start_us) AS in_us, max(w.end_us) AS out_us,
            string_agg(w.raw_text, ' ' ORDER BY w.ordinal) AS quote, count(*)::int AS n
     FROM transcript_words w
     JOIN transcript_revisions t ON t.id = w.transcript_revision_id
     JOIN source_versions v ON v.id = t.source_version_id
     JOIN sources s ON s.id = v.source_id AND s.current_version_id = v.id
     WHERE s.production_id = $1 AND v.id = $2 AND t.id = $3 AND w.ordinal BETWEEN $4 AND $5`,
    [
      productionId,
      citation.sourceVersionId,
      citation.transcriptRevisionId,
      citation.firstWord,
      citation.lastWord,
    ],
  );
  const span = rows[0];
  if (!span || span.n !== citation.lastWord - citation.firstWord + 1) return null;
  const durationUs = span.out_us - span.in_us;
  if (durationUs < SELECT_US_MIN || durationUs > SELECT_US_MAX) return null;
  return { inUs: span.in_us, outUs: span.out_us, quote: span.quote };
}

// deliveredRevisionIds lists the selections a draft delivery carries for a
// scene: every current revision the editor has not rejected, whose source
// is still current.
async function deliveredRevisionIds(
  client: PoolClient,
  productionId: string,
  stableSceneId: string,
): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT r.id FROM selections s
     JOIN selection_revisions r ON r.id = s.current_revision_id
     JOIN source_versions v ON v.id = r.source_version_id
     JOIN sources src ON src.id = v.source_id AND src.current_version_id = v.id AND src.missing_since IS NULL
     WHERE s.production_id = $1 AND s.stable_scene_id = $2 AND r.review_status <> 'rejected'
     ORDER BY r.ordinal, r.created_at`,
    [productionId, stableSceneId],
  );
  return rows.map((row) => row.id);
}

async function projectRender(
  context: Context,
  output: Output<"RENDER_SELECT">,
): Promise<NewTask[]> {
  const input = context.input as { deliveryId: string; selectionRevisionId: string };
  if (output.artifacts.some((artifact) => artifact.kind !== "clip")) {
    throw new Error("render produced something other than clips");
  }
  await insertArtifacts(context, input.deliveryId, output.artifacts, input.selectionRevisionId);
  return [];
}

async function projectDelivery(
  context: Context,
  output: Output<"BUILD_DELIVERY">,
): Promise<NewTask[]> {
  const input = context.input as { deliveryId: string };
  await insertArtifacts(context, input.deliveryId, output.artifacts);
  const { rowCount } = await context.client.query(
    `UPDATE deliveries SET status = 'committed', partial = $2, box_folder_id = $3, manifest = $4, committed_at = now()
     WHERE id = $1 AND status = 'building'`,
    [input.deliveryId, output.partial, output.boxFolderId, output.manifest],
  );
  if (rowCount === 1) {
    await context.client.query(
      "UPDATE deliveries SET status = 'superseded' WHERE production_id = $1 AND status = 'committed' AND id <> $2",
      [context.productionId, input.deliveryId],
    );
    await emit(context, "delivery.committed", {
      deliveryId: input.deliveryId,
      artifacts: output.artifacts.length,
      partial: output.partial,
    });
  }
  return [];
}

async function insertArtifacts(
  context: Context,
  deliveryId: string,
  artifacts: readonly UploadedArtifact[],
  selectionRevisionId: string | null = null,
): Promise<void> {
  for (const artifact of artifacts) {
    await context.client.query(
      `INSERT INTO artifacts (delivery_id, kind, relative_path, box_item_id, sha256, size_bytes, mime_type, operation_id, selection_revision_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (delivery_id, relative_path) DO NOTHING`,
      [
        deliveryId,
        artifact.kind,
        artifact.relativePath,
        artifact.boxItemId,
        artifact.sha256,
        artifact.sizeBytes,
        artifact.mimeType,
        context.operationId,
        selectionRevisionId,
      ],
    );
  }
}
