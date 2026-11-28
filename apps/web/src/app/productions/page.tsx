import Link from "next/link";
import { redirect } from "next/navigation";
import { Shell } from "@/components";
import { copy } from "@/copy";
import { viewer } from "@/server/auth";
import { productionsFor } from "@/server/views";
import { createProductionAction } from "../actions";
import { NewProductionForm } from "../forms";

export const dynamic = "force-dynamic";

export default async function Productions() {
  const who = await viewer();
  if (!who) redirect("/sign-in");
  const productions = await productionsFor(who.installationId);
  return (
    <Shell current="/productions" title={copy.productions} isDemo={who.mode === "demo"}>
      {productions.length === 0 ? (
        <p className="muted">{copy.emptyProductions}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Production</th>
              <th>Latest run</th>
              <th>Delivery</th>
              <th>Watch</th>
            </tr>
          </thead>
          <tbody>
            {productions.map((production) => (
              <tr key={production.id}>
                <td>
                  <Link href={`/productions/${production.id}`}>{production.title}</Link>
                </td>
                <td>{production.job_state ?? "not started"}</td>
                <td>{production.delivery_version ? `v${production.delivery_version}` : "none"}</td>
                <td>{production.watching ? "watching" : "off"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>{copy.newProduction}</h2>
      <NewProductionForm action={createProductionAction} fixedFolders={who.mode === "demo"} />
    </Shell>
  );
}
