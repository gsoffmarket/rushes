import { notFound, redirect } from "next/navigation";
import { Shell } from "@/components";
import { copy } from "@/copy";
import { viewer } from "@/server/auth";
import { deliveries, production } from "@/server/views";
import { LiveRefresh } from "../../../live";

export const dynamic = "force-dynamic";

function size(bytes: number): string {
  return bytes >= 1024 ** 2
    ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
    : `${Math.ceil(bytes / 1024)} KiB`;
}

export default async function Deliveries({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const who = await viewer();
  if (!who) redirect("/sign-in");
  const current = await production(who.installationId, id);
  if (!current) notFound();
  const list = await deliveries(id);
  return (
    <Shell
      productionId={id}
      current={`/productions/${id}/deliveries`}
      title={copy.deliveries}
      isDemo={who.mode === "demo"}
    >
      <LiveRefresh productionId={id} />
      {list.length === 0 ? <p className="muted">{copy.emptyDeliveries}</p> : null}
      {list.map((delivery) => (
        <section
          key={delivery.id}
          className="panel"
          aria-label={`Delivery v${delivery.version_number}`}
        >
          <div className="row">
            <strong>v{delivery.version_number}</strong>
            <span className="badge">{delivery.mode}</span>
            <span className="badge">{delivery.status}</span>
            {delivery.committed_at ? (
              <time className="muted" dateTime={delivery.committed_at.toISOString()}>
                {delivery.committed_at.toISOString().slice(0, 16).replace("T", " ")} UTC
              </time>
            ) : null}
          </div>
          {delivery.status === "committed" ? (
            <p>{copy.deliveryReady(delivery.artifacts?.length ?? 0)}</p>
          ) : null}
          {delivery.partial ? <p className="warning">{copy.partialDelivery}</p> : null}
          {delivery.box_folder_id ? (
            <p>
              <a
                href={`https://app.box.com/folder/${delivery.box_folder_id}`}
                rel="noreferrer"
                target="_blank"
              >
                {copy.openInBox}
              </a>
            </p>
          ) : null}
          {delivery.artifacts && delivery.artifacts.length > 0 ? (
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Kind</th>
                  <th>Size</th>
                  <th>SHA-256</th>
                </tr>
              </thead>
              <tbody>
                {delivery.artifacts.map((artifact) => (
                  <tr key={artifact.relative_path}>
                    <td>
                      <a
                        href={`https://app.box.com/file/${artifact.box_item_id}`}
                        rel="noreferrer"
                        target="_blank"
                      >
                        {artifact.relative_path}
                      </a>
                    </td>
                    <td>{artifact.kind}</td>
                    <td>{size(artifact.size_bytes)}</td>
                    <td className="mono">{artifact.sha256.slice(0, 12)}…</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </section>
      ))}
    </Shell>
  );
}
