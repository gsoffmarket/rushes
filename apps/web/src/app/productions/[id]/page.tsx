import { notFound, redirect } from "next/navigation";
import { Shell } from "@/components";
import { copy, eventCopy } from "@/copy";
import { viewer } from "@/server/auth";
import { env } from "@/server/env";
import { desk, production, recentEvents } from "@/server/views";
import { consentAction, interruptAction, prepareAction, watchAction } from "../../actions";
import { PrepareForm } from "../../forms";
import { LiveRefresh } from "../../live";

export const dynamic = "force-dynamic";

const ACTIVE = new Set([
  "queued",
  "provisioning",
  "running",
  "waiting_provider",
  "recovering",
  "delivering",
  "blocked",
  "paused",
]);

export default async function Desk({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const who = await viewer();
  if (!who) redirect("/sign-in");
  const current = await production(who.installationId, id);
  if (!current) notFound();
  const [state, events] = await Promise.all([desk(id), recentEvents(id)]);
  const isActive = state.job ? ACTIVE.has(state.job.state) : false;
  const worker = state.workers[0];
  return (
    <Shell
      productionId={id}
      current={`/productions/${id}`}
      title={current.title}
      isDemo={who.mode === "demo"}
    >
      <LiveRefresh productionId={id} />
      <div className="grid">
        <section className="panel" aria-label="Run">
          <div className="muted">Run</div>
          <div className="stat">{state.job?.state ?? "not started"}</div>
          {state.job?.error_code ? <p className="error">{state.job.error_code}</p> : null}
          {isActive ? <p>{copy.working(state.counts.confirmed, state.counts.total)}</p> : null}
        </section>
        <section className="panel" aria-label="Sources">
          <div className="muted">Sources</div>
          <div className="stat">{state.sources.length}</div>
          <p className="muted">
            {state.sources.filter((s) => s.state === "transcribed").length} transcribed
          </p>
        </section>
        <section className="panel" aria-label="Worker">
          <div className="muted">Worker Sprite</div>
          <div className="stat mono">{worker ? `g${worker.generation}` : "none"}</div>
          <p className="muted mono">{worker ? `${worker.sprite_name} · ${worker.state}` : ""}</p>
        </section>
      </div>

      {!current.brief_revision_id ? <p className="warning">{copy.emptyBrief}</p> : null}
      {!current.consented ? (
        <form action={consentAction.bind(null, id)} className="panel">
          <p>{copy.rights}</p>
          <p className="muted">{copy.privacy}</p>
          <button type="submit">{copy.confirmRights}</button>
        </form>
      ) : null}
      {current.consented && current.brief_revision_id && !isActive ? (
        <section className="panel">
          <PrepareForm action={prepareAction.bind(null, id)} maxUsd={env().MAX_JOB_USD} />
        </section>
      ) : null}
      <div className="row">
        {isActive && worker?.state === "active" ? (
          <form action={interruptAction.bind(null, id)}>
            <button type="submit" className="danger">
              {copy.interrupt}
            </button>
            <p className="muted">{copy.interruptNote}</p>
          </form>
        ) : null}
        {current.consented && current.brief_revision_id ? (
          <form action={watchAction.bind(null, id, !current.watch_enabled)}>
            <button type="submit" className="secondary">
              {current.watch_enabled ? copy.stopWatch : copy.startWatch}
            </button>
            {!current.watch_enabled ? <p className="muted">{copy.watch}</p> : null}
          </form>
        ) : null}
      </div>

      <h2>{copy.activity}</h2>
      {events.length === 0 ? (
        <p className="muted">{copy.emptyActivity}</p>
      ) : (
        <ol className="events" reversed>
          {events.map((event) => (
            <li key={event.seq}>
              <time className="muted mono" dateTime={event.created_at.toISOString()}>
                {event.created_at.toISOString().slice(11, 19)}Z
              </time>{" "}
              {(eventCopy[event.type] ?? (() => event.type))(event.payload)}
              {event.worker_generation ? (
                <span className="muted mono"> · g{event.worker_generation}</span>
              ) : null}
            </li>
          ))}
        </ol>
      )}

      <h2>Sources</h2>
      <table>
        <thead>
          <tr>
            <th>Recording</th>
            <th>State</th>
          </tr>
        </thead>
        <tbody>
          {state.sources.map((source) => (
            <tr key={source.name}>
              <td>{source.name}</td>
              <td>{source.missing ? "missing from Box" : (source.state ?? "found")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Shell>
  );
}
