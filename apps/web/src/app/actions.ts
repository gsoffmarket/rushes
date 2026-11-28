"use server";

// Owner actions. Next.js server actions are POST-only and check the Origin
// header, which covers CSRF; each action re-checks that the production
// belongs to the viewer's installation before doing anything.

import {
  BriefRevision,
  CommandError,
  createProduction,
  grantConsent,
  NewProduction,
  StartPreparation,
  saveBrief,
  startPreparation,
} from "@rushes/productions/productions";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { viewer } from "@/server/auth";
import { db } from "@/server/db";
import { env } from "@/server/env";

export interface ActionState {
  readonly error: string | null;
}

async function owned(
  productionId: string,
): Promise<{ installationId: string; mode: "owner" | "demo" }> {
  const who = await viewer();
  if (!who) redirect("/sign-in");
  const { rows } = await db().query(
    "SELECT 1 FROM productions WHERE id = $1 AND installation_id = $2",
    [productionId, who.installationId],
  );
  if (rows.length === 0) throw new Error("not found");
  return who;
}

function failure(error: unknown): ActionState {
  if (error instanceof CommandError) return { error: error.message };
  if (error instanceof z.ZodError)
    return { error: error.issues.map((issue) => issue.message).join(" ") };
  console.error(
    JSON.stringify({ level: "error", at: "action", message: (error as Error).message }),
  );
  return { error: "We couldn't complete this step. Retry or open activity for details." };
}

export async function createProductionAction(
  _state: ActionState,
  form: FormData,
): Promise<ActionState> {
  const who = await viewer();
  if (!who) redirect("/sign-in");
  let id: string;
  try {
    const fields = Object.fromEntries(form);
    if (who.mode === "demo") {
      const { DEMO_SOURCE_ROOT_ID, DEMO_OUTPUT_ROOT_ID } = env();
      if (!DEMO_SOURCE_ROOT_ID || !DEMO_OUTPUT_ROOT_ID) {
        return { error: "The live example has no demo folders configured yet." };
      }
      fields.sourceRootId = DEMO_SOURCE_ROOT_ID;
      fields.outputRootId = DEMO_OUTPUT_ROOT_ID;
    }
    id = await createProduction(db(), who.installationId, NewProduction.parse(fields));
  } catch (error) {
    return failure(error);
  }
  redirect(`/productions/${id}/brief`);
}

const sceneFields = z.object({
  title: z.array(z.string()),
  objective: z.array(z.string()),
  duration: z.array(z.string()),
  excluded: z.array(z.string()),
});

export async function saveBriefAction(
  productionId: string,
  _state: ActionState,
  form: FormData,
): Promise<ActionState> {
  await owned(productionId);
  try {
    const fields = sceneFields.parse({
      title: form.getAll("sceneTitle"),
      objective: form.getAll("sceneObjective"),
      duration: form.getAll("sceneDuration"),
      excluded: form.getAll("sceneExcluded"),
    });
    const stableIds = form.getAll("sceneStableId").map(String);
    const scenes = fields.title
      .map((title, index) => ({
        ...(stableIds[index] ? { stableSceneId: stableIds[index] } : {}),
        title,
        objective: fields.objective[index] ?? "",
        targetDurationSeconds: Number(fields.duration[index] ?? 30),
        excludedTopics: (fields.excluded[index] ?? "")
          .split(",")
          .map((topic) => topic.trim())
          .filter(Boolean),
      }))
      .filter((scene) => scene.title.trim() || scene.objective.trim());
    await saveBrief(
      db(),
      productionId,
      BriefRevision.parse({ rawText: String(form.get("rawText") ?? ""), scenes }),
    );
  } catch (error) {
    return failure(error);
  }
  redirect(`/productions/${productionId}`);
}

export async function consentAction(productionId: string): Promise<void> {
  await owned(productionId);
  await grantConsent(db(), productionId);
  revalidatePath(`/productions/${productionId}`);
}

export async function prepareAction(
  productionId: string,
  _state: ActionState,
  form: FormData,
): Promise<ActionState> {
  await owned(productionId);
  try {
    await startPreparation(
      db(),
      productionId,
      StartPreparation.parse({ budgetLimitUsd: form.get("budget"), mode: "draft" }),
      env().MAX_JOB_USD,
    );
  } catch (error) {
    return failure(error);
  }
  revalidatePath(`/productions/${productionId}`);
  return { error: null };
}

export async function interruptAction(productionId: string): Promise<void> {
  await owned(productionId);
  await db().query(
    "INSERT INTO worker_interrupts (production_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [productionId],
  );
  revalidatePath(`/productions/${productionId}`);
}

export async function watchAction(productionId: string, enable: boolean): Promise<void> {
  await owned(productionId);
  await db().query(
    `INSERT INTO watch_configs (production_id, enabled, expires_at, next_scan_at) VALUES ($1, $2, now() + interval '7 days', now() + interval '5 minutes')
     ON CONFLICT (production_id) DO UPDATE SET enabled = EXCLUDED.enabled, expires_at = EXCLUDED.expires_at,
       next_scan_at = EXCLUDED.next_scan_at, revision = watch_configs.revision + 1`,
    [productionId, enable],
  );
  revalidatePath(`/productions/${productionId}`);
}

const ReviewStatus = z.enum(["proposed", "approved", "rejected"]);

// reviewAction writes a new selection revision rather than editing the
// current one, so the approval is tied to exactly the range it approved.
export async function reviewAction(
  productionId: string,
  revisionId: string,
  status: string,
): Promise<void> {
  await owned(productionId);
  const reviewStatus = ReviewStatus.parse(status);
  await db().query(
    `WITH current AS (
       SELECT r.* FROM selection_revisions r JOIN selections s ON s.id = r.selection_id
       WHERE r.id = $1 AND s.production_id = $2 AND s.current_revision_id = r.id),
     inserted AS (
       INSERT INTO selection_revisions (selection_id, parent_revision_id, brief_revision_id, source_version_id, evidence_type,
         transcript_revision_id, first_word, last_word, in_us, out_us, handle_in_us, handle_out_us, quote_snapshot, visual_note,
         rationale, relevance, context_warning, ordinal, review_status, origin)
       SELECT selection_id, id, brief_revision_id, source_version_id, evidence_type, transcript_revision_id, first_word, last_word,
         in_us, out_us, handle_in_us, handle_out_us, quote_snapshot, visual_note, rationale, relevance, context_warning, ordinal, $3, 'editor'
       FROM current RETURNING id, selection_id)
     UPDATE selections SET current_revision_id = inserted.id FROM inserted WHERE selections.id = inserted.selection_id`,
    [revisionId, productionId, reviewStatus],
  );
  revalidatePath(`/productions/${productionId}/selects`);
}
