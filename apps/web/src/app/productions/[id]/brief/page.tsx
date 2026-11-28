import { notFound, redirect } from "next/navigation";
import { Shell } from "@/components";
import { copy } from "@/copy";
import { viewer } from "@/server/auth";
import { production, scenes } from "@/server/views";
import { saveBriefAction } from "../../../actions";
import { BriefForm } from "../../../forms";

export const dynamic = "force-dynamic";

export default async function Brief({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const who = await viewer();
  if (!who) redirect("/sign-in");
  const current = await production(who.installationId, id);
  if (!current) notFound();
  const existing = current.brief_revision_id ? await scenes(current.brief_revision_id) : [];
  return (
    <Shell
      productionId={id}
      current={`/productions/${id}/brief`}
      title={copy.brief}
      isDemo={who.mode === "demo"}
    >
      <BriefForm
        action={saveBriefAction.bind(null, id)}
        rawText={current.brief_text ?? ""}
        scenes={existing.map((scene) => ({
          stableSceneId: scene.stable_scene_id,
          title: scene.title,
          objective: scene.objective,
          durationSeconds: Math.round(scene.target_duration_us / 1_000_000),
          excluded: scene.excluded_topics.join(", "),
        }))}
      />
    </Shell>
  );
}
