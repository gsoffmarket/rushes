// Owner commands on a production: create it, revise its brief, record
// consent, and start preparing footage. These are the only paths that create
// paid work, and each checks the preconditions that make that work allowed.

import { createJob } from "@rushes/control/control";
import { preparePlan } from "@rushes/pipeline/operations";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

const boxId = z.string().regex(/^\d{1,32}$/, "Box IDs are numeric");

export const NewProduction = z.object({
  title: z.string().trim().min(1).max(200),
  sourceRootId: boxId,
  outputRootId: boxId,
  language: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
    .default("en"),
});

export class CommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function createProduction(
  pool: Pool,
  installationId: string,
  request: z.infer<typeof NewProduction>,
): Promise<string> {
  if (request.sourceRootId === request.outputRootId) {
    throw new CommandError("FOLDER_OVERLAP", "Choose a delivery folder outside the source folder.");
  }
  const base = slugify(request.title);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO productions (installation_id, title, slug, source_root_item_id, output_root_item_id, language)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (installation_id, slug) DO NOTHING RETURNING id`,
      [
        installationId,
        request.title,
        slug,
        request.sourceRootId,
        request.outputRootId,
        request.language,
      ],
    );
    if (rows[0]) return rows[0].id;
  }
  throw new CommandError("SLUG_TAKEN", "Too many productions share this title; choose another.");
}

export function slugify(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return slug || "production";
}

export const BriefScene = z.object({
  stableSceneId: z.uuid().optional(),
  title: z.string().trim().min(1).max(120),
  objective: z.string().trim().min(1).max(600),
  targetDurationSeconds: z.number().int().min(5).max(1800),
  excludedTopics: z.array(z.string().trim().min(1).max(80)).max(10),
});

export const BriefRevision = z.object({
  rawText: z.string().min(1).max(65536),
  scenes: z.array(BriefScene).min(1).max(50),
});

// saveBrief writes an immutable brief revision and its ordered scenes and
// makes it active. A scene keeps its stable ID across revisions so existing
// selections stay attached to it.
export async function saveBrief(
  pool: Pool,
  productionId: string,
  request: z.infer<typeof BriefRevision>,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO brief_revisions (production_id, revision_number, raw_text)
       SELECT $1, COALESCE(max(revision_number), 0) + 1, $2 FROM brief_revisions WHERE production_id = $1
       RETURNING id`,
      [productionId, request.rawText],
    );
    const revisionId = rows[0]?.id;
    for (const [index, scene] of request.scenes.entries()) {
      await client.query(
        `INSERT INTO scenes (brief_revision_id, stable_scene_id, ordinal, title, objective, target_duration_us, excluded_topics)
         VALUES ($1, COALESCE($2, uuidv7()), $3, $4, $5, $6, $7)`,
        [
          revisionId,
          scene.stableSceneId ?? null,
          index + 1,
          scene.title,
          scene.objective,
          scene.targetDurationSeconds * 1_000_000,
          scene.excludedTopics,
        ],
      );
    }
    await client.query(
      "UPDATE productions SET active_brief_revision_id = $2, revision = revision + 1 WHERE id = $1",
      [productionId, revisionId],
    );
    await client.query("COMMIT");
    if (!revisionId) throw new Error("brief revision insert returned no row");
    return revisionId;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const CONSENT_STATEMENT =
  "I have permission to process these recordings and send them to the configured transcription and model providers.";

export async function grantConsent(pool: Pool, productionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO consents (production_id, providers, statement)
     SELECT $1, ARRAY['box', 'assemblyai', 'anthropic'], $2
     WHERE NOT EXISTS (SELECT 1 FROM consents WHERE production_id = $1 AND revoked_at IS NULL)`,
    [productionId, CONSENT_STATEMENT],
  );
}

export const StartPreparation = z.object({
  budgetLimitUsd: z.string().regex(/^\d{1,4}(\.\d{1,2})?$/),
  mode: z.enum(["draft", "approved"]).default("draft"),
});

// startPreparation queues a PREPARE job with its delivery. It refuses without
// active consent, a brief, or within the installation's spend cap; and the
// database refuses a second active job for the installation.
export async function startPreparation(
  pool: Pool,
  productionId: string,
  request: z.infer<typeof StartPreparation>,
  maxJobUsd: string,
): Promise<string> {
  if (Number(request.budgetLimitUsd) > Number(maxJobUsd)) {
    throw new CommandError(
      "BUDGET_ABOVE_CAP",
      `This installation allows at most $${maxJobUsd} per job.`,
    );
  }
  const { rows } = await pool.query<{
    source_root_item_id: string;
    output_root_item_id: string;
    active_brief_revision_id: string | null;
    consented: boolean;
  }>(
    `SELECT source_root_item_id, output_root_item_id, active_brief_revision_id,
            EXISTS (SELECT 1 FROM consents c WHERE c.production_id = p.id AND c.revoked_at IS NULL) AS consented
     FROM productions p WHERE id = $1 AND archived_at IS NULL`,
    [productionId],
  );
  const production = rows[0];
  if (!production) throw new CommandError("NOT_FOUND", "Production not found.");
  if (!production.consented)
    throw new CommandError(
      "CONSENT_REQUIRED",
      "Confirm you have permission to process these recordings first.",
    );
  const briefRevisionId = production.active_brief_revision_id;
  if (!briefRevisionId)
    throw new CommandError("BRIEF_REQUIRED", "Add the scenes you want to cover first.");
  try {
    return await createJob(pool, {
      productionId,
      kind: "PREPARE",
      budgetLimitUsd: request.budgetLimitUsd,
      tasks: [],
      prepare: async (client: PoolClient, jobId: string) => {
        const { rows: delivery } = await client.query<{ id: string }>(
          `INSERT INTO deliveries (production_id, job_id, version_number, mode)
           SELECT $1, $2, COALESCE(max(version_number), 0) + 1, $3 FROM deliveries WHERE production_id = $1
           RETURNING id`,
          [productionId, jobId, request.mode],
        );
        const { rows: scenes } = await client.query<{ id: string; stable_scene_id: string }>(
          "SELECT id, stable_scene_id FROM scenes WHERE brief_revision_id = $1 ORDER BY ordinal",
          [briefRevisionId],
        );
        const { rows: excluded } = await client.query<{ box_item_id: string }>(
          "SELECT box_item_id FROM sources WHERE production_id = $1 AND excluded_at IS NOT NULL",
          [productionId],
        );
        return preparePlan({
          productionId,
          jobId,
          deliveryId: delivery[0]?.id ?? "",
          sourceRootId: production.source_root_item_id,
          outputRootId: production.output_root_item_id,
          briefRevisionId,
          scenes: scenes.map((scene) => ({
            sceneId: scene.id,
            stableSceneId: scene.stable_scene_id,
          })),
          excludedItemIds: excluded.map((row) => row.box_item_id),
        });
      },
    });
  } catch (error) {
    if ((error as { constraint?: string }).constraint === "jobs_one_active_per_installation") {
      throw new CommandError(
        "JOB_ACTIVE",
        "Another production is being prepared. Wait for it to finish or stop it.",
      );
    }
    throw error;
  }
}
