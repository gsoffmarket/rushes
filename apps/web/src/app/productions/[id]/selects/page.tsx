import { notFound, redirect } from "next/navigation";
import { Shell, Timecode } from "@/components";
import { copy } from "@/copy";
import { viewer } from "@/server/auth";
import { production, scenes, selectsByScene } from "@/server/views";
import { reviewAction } from "../../../actions";
import { LiveRefresh } from "../../../live";

export const dynamic = "force-dynamic";

export default async function Selects({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const who = await viewer();
  if (!who) redirect("/sign-in");
  const current = await production(who.installationId, id);
  if (!current) notFound();
  if (!current.brief_revision_id) {
    return (
      <Shell
        productionId={id}
        current={`/productions/${id}/selects`}
        title={copy.selects}
        isDemo={who.mode === "demo"}
      >
        <p>{copy.emptyBrief}</p>
      </Shell>
    );
  }
  const [sceneList, { selects, gaps }] = await Promise.all([
    scenes(current.brief_revision_id),
    selectsByScene(id, current.brief_revision_id),
  ]);
  return (
    <Shell
      productionId={id}
      current={`/productions/${id}/selects`}
      title={copy.selects}
      isDemo={who.mode === "demo"}
    >
      <LiveRefresh productionId={id} />
      {sceneList.map((scene) => {
        const sceneSelects = selects.filter(
          (select) => select.stable_scene_id === scene.stable_scene_id,
        );
        const gap = gaps.find((entry) => entry.stable_scene_id === scene.stable_scene_id);
        return (
          <section key={scene.id} aria-labelledby={`scene-${scene.ordinal}`}>
            <h2 id={`scene-${scene.ordinal}`}>
              {scene.ordinal}. {scene.title}
            </h2>
            <p className="muted">{scene.objective}</p>
            {sceneSelects.length === 0 ? (
              <p className={gap ? "warning" : "muted"}>
                {gap ? `${copy.gap} (${gap.reason})` : copy.emptySelects}
              </p>
            ) : null}
            {sceneSelects.map((select) => (
              <article key={select.revision_id} className="panel">
                <div className="row">
                  <span className={`badge ${select.review_status}`}>{select.review_status}</span>
                  {select.relevance ? <span className="badge">{select.relevance}</span> : null}
                  <span>{select.source_name}</span>
                  <span>
                    <Timecode us={select.in_us} />–<Timecode us={select.out_us} />
                  </span>
                  <span className="muted">
                    {((select.out_us - select.in_us) / 1_000_000).toFixed(1)} s
                  </span>
                </div>
                <blockquote>{select.quote}</blockquote>
                <p className="muted">{select.rationale}</p>
                {select.context_warning ? (
                  <p className="warning">
                    {copy.checkContext}: {select.context_warning}
                  </p>
                ) : null}
                <div className="row">
                  {select.review_status !== "approved" ? (
                    <form action={reviewAction.bind(null, id, select.revision_id, "approved")}>
                      <button type="submit">{copy.approve}</button>
                    </form>
                  ) : null}
                  {select.review_status !== "rejected" ? (
                    <form action={reviewAction.bind(null, id, select.revision_id, "rejected")}>
                      <button type="submit" className="danger">
                        {copy.reject}
                      </button>
                    </form>
                  ) : null}
                  {select.review_status !== "proposed" ? (
                    <form action={reviewAction.bind(null, id, select.revision_id, "proposed")}>
                      <button type="submit" className="secondary">
                        {copy.undo}
                      </button>
                    </form>
                  ) : null}
                </div>
              </article>
            ))}
          </section>
        );
      })}
    </Shell>
  );
}
